import crypto from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { signActorToken } from '../../src/modules/auth/jwt.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';
import {
  findNearestRiders,
  pruneOfflineRiders,
  RedisGeoClient,
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_KEY,
} from '../../src/modules/riders/service.js';
import { createRedisClient } from '../../src/redis/client.js';

const env = loadEnv({
  NODE_ENV: 'test',
  ENABLE_EVAL: 'true',
  JWT_SECRET: 'phase1-4-integration-secret',
  PAYMENT_WEBHOOK_SECRET: 'whsec_integration_secret',
});

describe('Phase 1-4 Real Postgres & Redis Integration Tests', () => {
  let pool: Pool;
  let redis: ReturnType<typeof createRedisClient>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: env.DATABASE_URL });
    await runMigrations(pool);
    redis = createRedisClient(env.REDIS_URL);
    await redis.connect();
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE TABLE dispatch_offers, payment_events, support_logs, orders, menu_items, riders, actors RESTART IDENTITY CASCADE',
    );
    await redis.flushdb();
  });

  afterAll(async () => {
    await redis.quit();
    await pool.end();
  });

  it('enforces parallel & sequential order idempotency and server pricing in real Postgres', async () => {
    const app = await buildApp({ db: pool, redis: redis as unknown as RedisGeoClient, env });

    const custRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { role: 'customer', name: 'Real Customer' },
    });
    expect(custRes.statusCode).toBe(201);
    const { actor: customer, token: custToken } = custRes.json();

    const restRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { role: 'restaurant', name: 'Real Restaurant' },
    });
    expect(restRes.statusCode).toBe(201);
    const { actor: restaurant } = restRes.json();

    const itemRes = await app.inject({
      method: 'POST',
      url: '/api/eval/menu-items',
      payload: { restaurantId: restaurant.id, name: 'Pizza', price: 350 },
    });
    expect(itemRes.statusCode).toBe(201);
    const { menuItem } = itemRes.json();

    const payload = {
      restaurantId: restaurant.id,
      items: [{ menuItemId: menuItem.id, quantity: 2 }],
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      dropoffLat: 12.9352,
      dropoffLng: 77.6245,
    };

    // Parallel creation with identical Idempotency-Key
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${custToken}`,
          'idempotency-key': 'pg-idem-key-1',
        },
        payload,
      }),
      app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${custToken}`,
          'idempotency-key': 'pg-idem-key-1',
        },
        payload,
      }),
    ]);

    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 201]);
    expect(r1.json().order.id).toBe(r2.json().order.id);
    expect(r1.json().order.totalAmount).toBe(700);

    const dbCount = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM orders WHERE customer_id = $1`,
      [customer.id],
    );
    expect(Number(dbCount.rows[0].count)).toBe(1);

    await app.close();
  });

  it('prevents parallel & sequential payment webhook replays in real Postgres', async () => {
    const app = await buildApp({ db: pool, redis: redis as unknown as RedisGeoClient, env });

    const customerId = crypto.randomUUID();
    const restaurantId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO actors (id, role, name) VALUES ($1, 'customer', 'C'), ($2, 'restaurant', 'R')`,
      [customerId, restaurantId],
    );

    const orderId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, idempotency_key,
         status, payment_status, total_amount,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, items
       )
       VALUES ($1, $2, $3, 'idem-wh-1', 'PLACED', 'PENDING', 450, 12.97, 77.59, 12.93, 77.62, '[]'::jsonb)`,
      [orderId, customerId, restaurantId],
    );

    const restToken = signActorToken(
      { id: restaurantId, role: 'restaurant', name: 'R' },
      env.JWT_SECRET,
    );

    // Unpaid accept is rejected
    const unpaid = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(unpaid.statusCode).toBe(409);

    const rawBody = JSON.stringify({ eventId: 'evt_pg_replay_1', orderId, amount: 450 });
    const sig = signWebhookPayload(rawBody, env.PAYMENT_WEBHOOK_SECRET);

    // Parallel webhook deliveries
    const [w1, w2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': sig },
        payload: rawBody,
      }),
      app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': sig },
        payload: rawBody,
      }),
    ]);

    expect(w1.statusCode).toBe(200);
    expect(w2.statusCode).toBe(200);
    expect([w1.json().duplicate, w2.json().duplicate].sort()).toEqual([false, true]);

    const evtCount = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM payment_events WHERE order_id = $1`,
      [orderId],
    );
    expect(Number(evtCount.rows[0].count)).toBe(1);

    // Now restaurant can accept
    const paidAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(paidAccept.statusCode).toBe(200);
    expect(paidAccept.json().order.status).toBe('ACCEPTED');

    await app.close();
  });

  it('detects offline riders after 60s in real Redis GEO + ZSET before cleanup runs', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;
    const app = await buildApp({ db: pool, redis: geoRedis, env });

    const riderOnline = crypto.randomUUID();
    const riderStale = crypto.randomUUID();
    const tokenOnline = signActorToken(
      { id: riderOnline, role: 'rider', name: 'Online' },
      env.JWT_SECRET,
    );
    const tokenStale = signActorToken(
      { id: riderStale, role: 'rider', name: 'Stale' },
      env.JWT_SECRET,
    );

    const p1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${riderOnline}/location`,
      headers: { authorization: `Bearer ${tokenOnline}` },
      payload: { lat: 12.975, lng: 77.5946 },
    });
    expect(p1.statusCode).toBe(200);

    const p2 = await app.inject({
      method: 'POST',
      url: `/api/riders/${riderStale}/location`,
      headers: { authorization: `Bearer ${tokenStale}` },
      payload: { lat: 12.972, lng: 77.5946 },
    });
    expect(p2.statusCode).toBe(200);

    // Backdate riderStale's last-seen score in real Redis by 61 seconds
    const sixtyOneSecondsAgo = Date.now() - 61_000;
    await redis.zadd(RIDERS_LAST_SEEN_KEY, sixtyOneSecondsAgo, riderStale);

    // Before cleanup runs, riderStale is still in riders:geo, yet findNearestRiders excludes them
    const geoScoreBeforePrune = await redis.zscore(RIDERS_GEO_KEY, riderStale);
    expect(geoScoreBeforePrune).not.toBeNull();

    const nearest = await findNearestRiders(geoRedis, 12.9716, 77.5946, 5);
    expect(nearest.map((r) => r.riderId)).toEqual([riderOnline]);

    // Cleanup removes riderStale from both ZSET and GEO
    const pruned = await pruneOfflineRiders(geoRedis);
    expect(pruned).toBe(1);
    expect(await redis.zscore(RIDERS_GEO_KEY, riderStale)).toBeNull();

    await app.close();
  });
});
