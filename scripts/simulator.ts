import crypto from 'node:crypto';
import { Pool } from 'pg';
import { loadEnv } from '../src/config/env.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';

const env = loadEnv({ NODE_ENV: 'test' });
const BASE_URL = process.env.BASE_URL ?? `http://localhost:${env.PORT}`;
const SIM_ORDERS = Number(process.env.SIM_ORDERS ?? 300);
const SIM_RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const SIM_RAMP_MS = Number(process.env.SIM_RAMP_MS ?? 40_000);
const SIM_WAIT_MS = Number(process.env.SIM_WAIT_MS ?? 60_000);

interface ActorInfo {
  id: string;
  token: string;
}

let unexpectedErrorCount = 0;
let expectedLate409Count = 0;

async function apiJson<T>(
  path: string,
  options: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const headers: Record<string, string> = {
    ...(rawBody !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers ?? {}),
  };

  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: rawBody,
  });

  const text = await res.text();
  let data = {} as T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    // ignore
  }
  return { status: res.status, data };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]);
}

async function runSimulator() {
  const startedAt = Date.now();
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  let running = true;
  let maxRidersOverCapacityDuringRun = 0;

  // Sample rider capacity every 1s during the run
  const sampler = setInterval(async () => {
    try {
      const res = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM riders WHERE load > capacity`,
      );
      const cnt = res.rows[0]?.cnt ?? 0;
      if (cnt > maxRidersOverCapacityDuringRun) {
        maxRidersOverCapacityDuringRun = cnt;
      }
    } catch {
      // ignore transient sampling error
    }
  }, 1000);

  try {
    console.log(`Starting Tomato Live simulator: ${SIM_ORDERS} orders, ${SIM_RIDERS} riders -> ${BASE_URL}`);

    // 1. Create actors via public eval API
    const custRes = await apiJson<{ actor: { id: string }; token: string }>('/api/eval/actors', {
      method: 'POST',
      body: { role: 'customer', name: 'SimCustomer' },
    });
    const restRes = await apiJson<{ actor: { id: string }; token: string }>('/api/eval/actors', {
      method: 'POST',
      body: { role: 'restaurant', name: 'SimRestaurant' },
    });
    if (custRes.status !== 201 || restRes.status !== 201) {
      throw new Error('Failed to create customer/restaurant actors. Is ENABLE_EVAL=true?');
    }
    const customer: ActorInfo = { id: custRes.data.actor.id, token: custRes.data.token };
    const restaurant: ActorInfo = { id: restRes.data.actor.id, token: restRes.data.token };

    const menuRes = await apiJson<{ menuItem: { id: string } }>('/api/eval/menu-items', {
      method: 'POST',
      body: { restaurantId: restaurant.id, name: 'SimMeal', price: 300 },
    });
    const menuItemId = menuRes.data.menuItem.id;

    // Create 100 riders (capacity=2 so 100 riders can comfortably absorb 300 orders with ignored/late offers)
    const riders: ActorInfo[] = await Promise.all(
      Array.from({ length: SIM_RIDERS }, async (_, idx) => {
        const r = await apiJson<{ actor: { id: string }; token: string }>('/api/eval/actors', {
          method: 'POST',
          body: { role: 'rider', name: `SimRider-${idx}`, capacity: 2 },
        });
        if (r.status !== 201) throw new Error(`Failed to create rider ${idx}`);
        return { id: r.data.actor.id, token: r.data.token };
      }),
    );

    // 2. Start rider location pings (every 5s) and offer polling
    const ignoredOfferIds = new Set<string>();
    const lateOfferIds = new Set<string>();

    const riderLoops = riders.map((rider, idx) => {
      let lat = 12.9716 + ((idx % 10) - 5) * 0.002;
      let lng = 77.5946 + (Math.floor(idx / 10) - 5) * 0.002;

      const pingLoop = (async () => {
        while (running) {
          lat += (Math.random() - 0.5) * 0.0005;
          lng += (Math.random() - 0.5) * 0.0005;
          const pingRes = await apiJson(`/api/riders/${rider.id}/location`, {
            method: 'POST',
            token: rider.token,
            body: { lat, lng },
          });
          if (pingRes.status !== 200) unexpectedErrorCount++;
          await new Promise((r) => setTimeout(r, 5000));
        }
      })();

      const offerLoop = (async () => {
        // Stagger initial poll
        await new Promise((r) => setTimeout(r, (idx % 10) * 100));
        while (running) {
          const offersRes = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
            `/api/riders/${rider.id}/offers`,
            { token: rider.token },
          );
          if (offersRes.status !== 200) {
            unexpectedErrorCount++;
            await new Promise((r) => setTimeout(r, 1000));
            continue;
          }

          for (const offer of offersRes.data.offers ?? []) {
            if (ignoredOfferIds.has(offer.offer_id) || lateOfferIds.has(offer.offer_id)) {
              continue;
            }
            const roll = Math.random();
            if (roll < 0.08) {
              // Ignore offer (let it expire)
              ignoredOfferIds.add(offer.offer_id);
              continue;
            }
            if (roll < 0.12) {
              // Intentionally attempt late accept after 31s
              lateOfferIds.add(offer.offer_id);
              setTimeout(async () => {
                if (!running) return;
                const late = await apiJson(
                  `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
                  { method: 'POST', token: rider.token },
                );
                if (late.status === 409) {
                  expectedLate409Count++;
                } else if (late.status !== 200) {
                  unexpectedErrorCount++;
                }
              }, 31_000);
              continue;
            }

            const acceptRes = await apiJson(
              `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              { method: 'POST', token: rider.token },
            );
            if (acceptRes.status === 409) {
              expectedLate409Count++;
              continue;
            }
            if (acceptRes.status !== 200) {
              unexpectedErrorCount++;
              continue;
            }

            // Pick up and deliver
            const pickRes = await apiJson(`/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              token: rider.token,
              body: { status: 'PICKED_UP' },
            });
            if (pickRes.status !== 200) {
              unexpectedErrorCount++;
              continue;
            }

            await new Promise((r) => setTimeout(r, 300));
            const delivRes = await apiJson(`/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              token: rider.token,
              body: { status: 'DELIVERED' },
            });
            if (delivRes.status !== 200) unexpectedErrorCount++;
          }

          await new Promise((r) => setTimeout(r, 1000));
        }
      })();

      return Promise.all([pingLoop, offerLoop]);
    });

    // Give riders 1.5s to register initial locations in Redis GEO
    await new Promise((r) => setTimeout(r, 1500));

    // 3. Create, pay, accept, and mark READY for SIM_ORDERS spread over SIM_RAMP_MS
    const createdOrderIds: string[] = [];
    const batchSize = 10;
    const batches = Math.ceil(SIM_ORDERS / batchSize);
    const delayPerBatch = Math.floor(SIM_RAMP_MS / Math.max(1, batches));

    for (let b = 0; b < batches; b++) {
      const count = Math.min(batchSize, SIM_ORDERS - b * batchSize);
      await Promise.all(
        Array.from({ length: count }, async () => {
          const idemKey = `sim-${crypto.randomUUID()}`;
          const createRes = await apiJson<{ order: { id: string; totalAmount: number } }>(
            '/api/orders',
            {
              method: 'POST',
              token: customer.token,
              headers: { 'idempotency-key': idemKey },
              body: {
                restaurantId: restaurant.id,
                items: [{ menuItemId, quantity: 1 }],
                pickupLat: 12.9716,
                pickupLng: 77.5946,
                dropoffLat: 12.9352,
                dropoffLng: 77.6245,
              },
            },
          );
          if (createRes.status !== 201 && createRes.status !== 200) {
            unexpectedErrorCount++;
            return;
          }
          const order = createRes.data.order;
          createdOrderIds.push(order.id);

          const webhookBody = {
            eventId: `evt_${crypto.randomUUID()}`,
            orderId: order.id,
            amount: order.totalAmount,
          };
          const sig = signWebhookPayload(JSON.stringify(webhookBody), env.PAYMENT_WEBHOOK_SECRET);
          const payRes = await apiJson('/api/payments/webhook', {
            method: 'POST',
            headers: { 'x-signature': sig },
            body: webhookBody,
          });
          if (payRes.status !== 200) {
            unexpectedErrorCount++;
            return;
          }

          const accRes = await apiJson(`/api/orders/${order.id}/status`, {
            method: 'POST',
            token: restaurant.token,
            body: { status: 'ACCEPTED' },
          });
          if (accRes.status !== 200) {
            unexpectedErrorCount++;
            return;
          }

          const readyRes = await apiJson(`/api/orders/${order.id}/status`, {
            method: 'POST',
            token: restaurant.token,
            body: { status: 'READY' },
          });
          if (readyRes.status !== 200) unexpectedErrorCount++;
        }),
      );

      if (b < batches - 1 && delayPerBatch > 0) {
        await new Promise((r) => setTimeout(r, delayPerBatch));
      }
    }

    // 4. Wait up to SIM_WAIT_MS (60s) after load until no order is READY (and deliveries finish)
    const waitDeadline = Date.now() + SIM_WAIT_MS;
    while (Date.now() < waitDeadline) {
      const rem = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM orders WHERE id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')`,
        [createdOrderIds],
      );
      if ((rem.rows[0]?.cnt ?? 0) === 0) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    running = false;
    await Promise.allSettled(riderLoops);

    // 5. Generate final verification report
    const twoRidersRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM (
         SELECT order_id FROM dispatch_offers
         WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
         GROUP BY order_id HAVING COUNT(*) > 1
       ) t`,
      [createdOrderIds],
    );

    const overCapEndRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM riders WHERE load > capacity`,
    );

    const stuckReadyRowsRes = await pool.query<{ id: string }>(
      `SELECT id FROM orders WHERE id = ANY($1::uuid[]) AND status = 'READY'`,
      [createdOrderIds],
    );
    const stuckReadyIds = stuckReadyRowsRes.rows.map((r) => r.id);

    const stuckOrderHistory =
      stuckReadyIds.length > 0
        ? (
            await pool.query(
              `SELECT order_id, id AS offer_id, rider_id, status, capacity_released, expires_at, created_at, updated_at
               FROM dispatch_offers
               WHERE order_id = ANY($1::uuid[])
               ORDER BY created_at ASC`,
              [stuckReadyIds],
            )
          ).rows
        : [];

    const deliveredRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM orders WHERE id = ANY($1::uuid[]) AND status = 'DELIVERED'`,
      [createdOrderIds],
    );

    const latencyRes = await pool.query<{ ms: number }>(
      `SELECT EXTRACT(EPOCH FROM (d.first_offer - h.ready_at)) * 1000 AS ms
       FROM (
         SELECT order_id, MIN(created_at) AS first_offer
         FROM dispatch_offers
         WHERE order_id = ANY($1::uuid[])
         GROUP BY order_id
       ) d
       JOIN (
         SELECT order_id, MIN(changed_at) AS ready_at
         FROM order_status_history
         WHERE order_id = ANY($1::uuid[]) AND status = 'READY'
         GROUP BY order_id
       ) h ON h.order_id = d.order_id`,
      [createdOrderIds],
    );
    const latencies = latencyRes.rows
      .map((r) => Math.max(0, Number(r.ms)))
      .sort((a, b) => a - b);

    const report = {
      durationSec: Math.round(((Date.now() - startedAt) / 1000) * 10) / 10,
      ordersCreated: createdOrderIds.length,
      deliveredOrders: deliveredRes.rows[0]?.cnt ?? 0,
      ordersWithTwoRiders: twoRidersRes.rows[0]?.cnt ?? 0,
      maxRidersOverCapacityDuringRun,
      ridersOverCapacityAtEnd: overCapEndRes.rows[0]?.cnt ?? 0,
      ordersStuckInReady: stuckReadyIds.length,
      ...(stuckReadyIds.length > 0 ? { stuckOrderHistory } : {}),
      unexpectedErrorCount,
      expectedLateAccept409s: expectedLate409Count,
      readyToOfferMs: {
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
      },
    };

    console.log('\n=== Simulator Report ===');
    console.log(JSON.stringify(report, null, 2));

    if (
      report.ordersWithTwoRiders > 0 ||
      report.maxRidersOverCapacityDuringRun > 0 ||
      report.ridersOverCapacityAtEnd > 0
    ) {
      process.exitCode = 1;
    }
  } finally {
    running = false;
    clearInterval(sampler);
    await pool.end();
  }
}

void runSimulator();
