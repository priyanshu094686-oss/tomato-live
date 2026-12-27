import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { DbClient } from '../../src/db/pool.js';
import { signActorToken } from '../../src/modules/auth/jwt.js';
import { OrderRow } from '../../src/modules/orders/types.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

interface PaymentEventRecord {
  event_id: string;
  order_id: string;
  amount: number;
  raw_payload: Record<string, unknown>;
}

function createInMemoryPaymentDb(initialOrders: OrderRow[]) {
  const orders = new Map(initialOrders.map((o) => [o.id, { ...o }]));
  const paymentEvents = new Map<string, PaymentEventRecord>();
  let lockChain = Promise.resolve();

  const runSerialized = async <T>(fn: (tx: DbClient) => Promise<T>): Promise<T> => {
    const prev = lockChain;
    let release!: () => void;
    lockChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn(db);
    } finally {
      release();
    }
  };

  const db: DbClient = {
    transaction: runSerialized,
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
        const [orderId] = params as [string];
        const row = orders.get(orderId);
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 } as never;
      }

      if (sql.includes('SELECT * FROM orders WHERE id = $1')) {
        const [orderId] = params as [string];
        const row = orders.get(orderId);
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 } as never;
      }

      if (sql.includes('INSERT INTO payment_events')) {
        const [eventId, orderId, amount, rawJson] = params as [string, string, number, string];
        if (paymentEvents.has(eventId)) {
          return { rows: [], rowCount: 0 } as never;
        }
        paymentEvents.set(eventId, {
          event_id: eventId,
          order_id: orderId,
          amount,
          raw_payload: JSON.parse(rawJson),
        });
        return { rows: [{ event_id: eventId }], rowCount: 1 } as never;
      }

      if (sql.includes("SET payment_status = 'PAID'")) {
        const [orderId] = params as [string];
        const row = orders.get(orderId);
        if (!row || row.payment_status !== 'PENDING') {
          return { rows: [], rowCount: 0 } as never;
        }
        row.payment_status = 'PAID';
        row.updated_at = new Date();
        return { rows: [{ ...row }], rowCount: 1 } as never;
      }

      if (sql.includes('UPDATE orders') && sql.includes('WHERE id = $2 AND status = $3')) {
        const [toStatus, orderId, expectedStatus] = params as [
          OrderRow['status'],
          string,
          OrderRow['status'],
        ];
        const row = orders.get(orderId);
        if (!row || row.status !== expectedStatus) {
          return { rows: [], rowCount: 0 } as never;
        }
        row.status = toStatus;
        row.updated_at = new Date();
        return { rows: [{ ...row }], rowCount: 1 } as never;
      }

      if (sql.includes('INSERT INTO order_status_history')) {
        return { rows: [], rowCount: 0 } as never;
      }

      throw new Error(`Unhandled SQL in payment test mock: ${sql}`);
    },
  };

  return { db, orders, paymentEvents };
}

describe('Phase 3: Payments Webhook & Unpaid Accept Guard', () => {
  const secret = 'whsec_test_secret_12345';
  const env = loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'phase3-test-secret-1234',
    PAYMENT_WEBHOOK_SECRET: secret,
    ENABLE_EVAL: 'false',
  });

  const customerId = '11111111-1111-4111-8111-111111111111';
  const restaurantId = '22222222-2222-4222-8222-222222222222';
  const orderId = '33333333-3333-4333-8333-333333333333';
  const cancelledOrderId = '44444444-4444-4444-8444-444444444444';

  const makeOrder = (id: string, status: OrderRow['status'] = 'PLACED'): OrderRow => ({
    id,
    customer_id: customerId,
    restaurant_id: restaurantId,
    rider_id: null,
    idempotency_key: `idem-${id}`,
    status,
    payment_status: 'PENDING',
    total_amount: 620,
    pickup_lat: 12.97,
    pickup_lng: 77.59,
    dropoff_lat: 12.93,
    dropoff_lng: 77.62,
    items: [],
    created_at: new Date(),
    updated_at: new Date(),
  });

  const restaurantToken = signActorToken(
    { id: restaurantId, role: 'restaurant', name: 'Resto' },
    env.JWT_SECRET,
  );

  it('blocks restaurant from accepting an unpaid order, then allows after valid signed webhook (using raw bytes)', async () => {
    const { db, orders } = createInMemoryPaymentDb([makeOrder(orderId)]);
    const app = await buildApp({ db, env });

    const unpaidAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // Non-compact whitespace JSON proves raw request bytes are signed & verified, not re-serialized JSON
    const rawBody = `{\n  "eventId" : "evt_valid_1",\n  "orderId" : "${orderId}",\n  "amount" : 620\n}`;
    const sig = signWebhookPayload(rawBody, secret);

    const webhookRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': sig,
      },
      payload: rawBody,
    });

    expect(webhookRes.statusCode).toBe(200);
    expect(webhookRes.json()).toEqual({
      received: true,
      duplicate: false,
      ignored: false,
    });
    expect(orders.get(orderId)!.payment_status).toBe('PAID');

    const paidAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(paidAccept.statusCode).toBe(200);
    expect(paidAccept.json().order.status).toBe('ACCEPTED');

    await app.close();
  });

  it('rejects missing, malformed, forged, tampered-body, and old-timestamp signatures', async () => {
    const { db } = createInMemoryPaymentDb([makeOrder(orderId)]);
    const app = await buildApp({ db, env });

    const rawBody = JSON.stringify({ eventId: 'evt_bad', orderId, amount: 620 });

    // Missing
    const missing = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json' },
      payload: rawBody,
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error.code).toBe('MISSING_SIGNATURE');

    // Malformed
    const malformed = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': 'garbage' },
      payload: rawBody,
    });
    expect(malformed.statusCode).toBe(401);
    expect(malformed.json().error.code).toBe('MALFORMED_SIGNATURE');

    // Forged (wrong secret)
    const forgedSig = signWebhookPayload(rawBody, 'wrong-secret');
    const forged = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': forgedSig },
      payload: rawBody,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe('INVALID_SIGNATURE');

    // Tampered body
    const validSigForOriginal = signWebhookPayload(rawBody, secret);
    const tamperedBody = JSON.stringify({ eventId: 'evt_bad', orderId, amount: 1 });
    const tampered = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': validSigForOriginal },
      payload: tamperedBody,
    });
    expect(tampered.statusCode).toBe(401);
    expect(tampered.json().error.code).toBe('INVALID_SIGNATURE');

    // Old timestamp (> 5 minutes ago)
    const sixMinutesAgo = Math.floor(Date.now() / 1000) - 360;
    const oldSig = signWebhookPayload(rawBody, secret, sixMinutesAgo);
    const expired = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': oldSig },
      payload: rawBody,
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error.code).toBe('EXPIRED_SIGNATURE');

    await app.close();
  });

  it('rejects wrong amount and missing order', async () => {
    const { db } = createInMemoryPaymentDb([makeOrder(orderId)]);
    const app = await buildApp({ db, env });

    const wrongAmountBody = JSON.stringify({ eventId: 'evt_amt', orderId, amount: 500 });
    const wrongAmtRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(wrongAmountBody, secret),
      },
      payload: wrongAmountBody,
    });
    expect(wrongAmtRes.statusCode).toBe(400);
    expect(wrongAmtRes.json().error.code).toBe('AMOUNT_MISMATCH');

    const missingOrderBody = JSON.stringify({
      eventId: 'evt_missing',
      orderId: crypto.randomUUID(),
      amount: 620,
    });
    const missingOrderRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(missingOrderBody, secret),
      },
      payload: missingOrderBody,
    });
    expect(missingOrderRes.statusCode).toBe(404);
    expect(missingOrderRes.json().error.code).toBe('ORDER_NOT_FOUND');

    await app.close();
  });

  it('ignores sequential and parallel replayed event IDs safely in a transaction', async () => {
    const { db, orders, paymentEvents } = createInMemoryPaymentDb([makeOrder(orderId)]);
    const app = await buildApp({ db, env });

    const rawBody = JSON.stringify({ eventId: 'evt_replay_1', orderId, amount: 620 });
    const sig = signWebhookPayload(rawBody, secret);

    // Parallel deliveries
    const [p1, p2] = await Promise.all([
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

    expect(p1.statusCode).toBe(200);
    expect(p2.statusCode).toBe(200);
    const dupFlags = [p1.json().duplicate, p2.json().duplicate].sort();
    expect(dupFlags).toEqual([false, true]);
    expect(paymentEvents.size).toBe(1);
    expect(orders.get(orderId)!.payment_status).toBe('PAID');

    // Sequential replay
    const seq = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': sig },
      payload: rawBody,
    });
    expect(seq.statusCode).toBe(200);
    expect(seq.json()).toEqual({ received: true, duplicate: true, ignored: false });
    expect(paymentEvents.size).toBe(1);

    await app.close();
  });

  it('records payment event for a cancelled order without un-cancelling it', async () => {
    const { db, orders, paymentEvents } = createInMemoryPaymentDb([
      makeOrder(cancelledOrderId, 'CANCELLED'),
    ]);
    const app = await buildApp({ db, env });

    const rawBody = JSON.stringify({
      eventId: 'evt_cancelled_1',
      orderId: cancelledOrderId,
      amount: 620,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(rawBody, secret),
      },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      duplicate: false,
      ignored: true,
      reason: 'ORDER_CANCELLED',
    });
    expect(orders.get(cancelledOrderId)!.status).toBe('CANCELLED');
    expect(paymentEvents.has('evt_cancelled_1')).toBe(true);

    await app.close();
  });
});
