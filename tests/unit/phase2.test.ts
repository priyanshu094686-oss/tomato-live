import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { DbClient } from '../../src/db/pool.js';
import { signActorToken } from '../../src/modules/auth/jwt.js';
import { OrderRow } from '../../src/modules/orders/types.js';

interface MenuItemRecord {
  id: string;
  restaurant_id: string;
  name: string;
  price: number;
  available: boolean;
}

function createInMemoryOrderDb(initialMenu: MenuItemRecord[]): {
  db: DbClient;
  orders: Map<string, OrderRow>;
} {
  const menu = new Map(initialMenu.map((m) => [m.id, m]));
  const orders = new Map<string, OrderRow>();
  const idempotencyIndex = new Map<string, string>();

  const db: DbClient = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM menu_items')) {
        const ids = params[0] as string[];
        const restaurantId = params[1] as string;
        const rows = ids
          .map((id) => menu.get(id))
          .filter(
            (m): m is MenuItemRecord =>
              Boolean(m && m.restaurant_id === restaurantId && m.available),
          );
        return { rows, rowCount: rows.length } as never;
      }

      if (sql.includes('INSERT INTO orders')) {
        // Yield a microtask so concurrent Promise.all requests interleave before committing
        await Promise.resolve();
        const [
          customerId,
          restaurantId,
          idempotencyKey,
          totalAmount,
          pickupLat,
          pickupLng,
          dropoffLat,
          dropoffLng,
          itemsJson,
        ] = params as [
          string,
          string,
          string,
          number,
          number,
          number,
          number,
          number,
          string,
        ];

        const compositeKey = `${customerId}:${idempotencyKey}`;
        if (idempotencyIndex.has(compositeKey)) {
          return { rows: [], rowCount: 0 } as never;
        }

        const now = new Date();
        const row: OrderRow = {
          id: crypto.randomUUID(),
          customer_id: customerId,
          restaurant_id: restaurantId,
          rider_id: null,
          idempotency_key: idempotencyKey,
          status: 'PLACED',
          payment_status: 'PENDING',
          total_amount: totalAmount,
          pickup_lat: pickupLat,
          pickup_lng: pickupLng,
          dropoff_lat: dropoffLat,
          dropoff_lng: dropoffLng,
          items: JSON.parse(itemsJson),
          created_at: now,
          updated_at: now,
        };
        idempotencyIndex.set(compositeKey, row.id);
        orders.set(row.id, row);
        return { rows: [row], rowCount: 1 } as never;
      }

      if (sql.includes('FROM orders') && sql.includes('idempotency_key')) {
        const [customerId, idempotencyKey] = params as [string, string];
        const orderId = idempotencyIndex.get(`${customerId}:${idempotencyKey}`);
        const row = orderId ? orders.get(orderId) : undefined;
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as never;
      }

      if (sql.includes('SELECT * FROM orders WHERE id = $1')) {
        const [orderId] = params as [string];
        const row = orders.get(orderId);
        const snapshot = row ? { ...row } : undefined;
        // Yield a macrotask after reading so concurrent HTTP requests read the same initial row
        await new Promise((r) => setTimeout(r, 10));
        return { rows: snapshot ? [snapshot] : [], rowCount: snapshot ? 1 : 0 } as never;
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
        orders.set(orderId, row);
        return { rows: [{ ...row }], rowCount: 1 } as never;
      }

      if (sql.includes('UPDATE dispatch_offers') || sql.includes('INSERT INTO order_status_history')) {
        return { rows: [], rowCount: 0 } as never;
      }

      throw new Error(`Unhandled SQL in test mock: ${sql}`);
    },
  };

  return { db, orders };
}

describe('Phase 2: Orders, Idempotency, Server Pricing, State Machine & Access Control', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'phase2-test-secret-1234',
    ENABLE_EVAL: 'false',
  });

  const customerA = '11111111-1111-4111-8111-111111111111';
  const customerB = '22222222-2222-4222-8222-222222222222';
  const restaurantA = '33333333-3333-4333-8333-333333333333';
  const restaurantB = '44444444-4444-4444-8444-444444444444';
  const riderA = '55555555-5555-4555-8555-555555555555';
  const riderB = '66666666-6666-4666-8666-666666666666';
  const adminId = '77777777-7777-4777-8777-777777777777';

  const burgerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const friesId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const unavailableId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  const menu: MenuItemRecord[] = [
    { id: burgerId, restaurant_id: restaurantA, name: 'Burger', price: 250, available: true },
    { id: friesId, restaurant_id: restaurantA, name: 'Fries', price: 120, available: true },
    { id: unavailableId, restaurant_id: restaurantA, name: 'SoldOut', price: 999, available: false },
  ];

  const token = (id: string, role: 'customer' | 'restaurant' | 'rider' | 'admin') =>
    signActorToken({ id, role, name: role }, env.JWT_SECRET);

  const validPayload = {
    restaurantId: restaurantA,
    items: [
      { menuItemId: burgerId, quantity: 2 },
      { menuItemId: friesId, quantity: 1 },
    ],
    pickupLat: 12.9716,
    pickupLng: 77.5946,
    dropoffLat: 12.9352,
    dropoffLng: 77.6245,
  };

  it('calculates totalAmount from server menu_items prices (ignores any client price)', async () => {
    const { db } = createInMemoryOrderDb(menu);
    const app = await buildApp({ db, env });

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${token(customerA, 'customer')}`,
        'idempotency-key': 'key-server-price',
      },
      payload: {
        ...validPayload,
        totalAmount: 1, // should be stripped/ignored by Zod & server
        items: [
          { menuItemId: burgerId, quantity: 2, price: 1 },
          { menuItemId: friesId, quantity: 1, price: 1 },
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.order.totalAmount).toBe(250 * 2 + 120 * 1);
    expect(body.order.items).toEqual([
      { menuItemId: burgerId, name: 'Burger', unitPrice: 250, quantity: 2 },
      { menuItemId: friesId, name: 'Fries', unitPrice: 120, quantity: 1 },
    ]);
    await app.close();
  });

  it('rejects missing Idempotency-Key and unavailable menu items', async () => {
    const { db } = createInMemoryOrderDb(menu);
    const app = await buildApp({ db, env });

    const missingKey = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${token(customerA, 'customer')}` },
      payload: validPayload,
    });
    expect(missingKey.statusCode).toBe(400);
    expect(missingKey.json().error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    const badItem = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${token(customerA, 'customer')}`,
        'idempotency-key': 'key-bad-item',
      },
      payload: {
        ...validPayload,
        items: [{ menuItemId: unavailableId, quantity: 1 }],
      },
    });
    expect(badItem.statusCode).toBe(400);
    expect(badItem.json().error.code).toBe('INVALID_MENU_ITEM');

    await app.close();
  });

  it('handles duplicate and parallel order creation safely with Idempotency-Key', async () => {
    const { db, orders } = createInMemoryOrderDb(menu);
    const app = await buildApp({ db, env });

    // Parallel requests with identical Idempotency-Key from same customer
    const [res1, res2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${token(customerA, 'customer')}`,
          'idempotency-key': 'parallel-key-1',
        },
        payload: validPayload,
      }),
      app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${token(customerA, 'customer')}`,
          'idempotency-key': 'parallel-key-1',
        },
        payload: validPayload,
      }),
    ]);

    expect([res1.statusCode, res2.statusCode].sort()).toEqual([200, 201]);
    expect(res1.json().order.id).toBe(res2.json().order.id);
    expect(orders.size).toBe(1);

    // Same key for a different customer creates a distinct order
    const resOtherCustomer = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${token(customerB, 'customer')}`,
        'idempotency-key': 'parallel-key-1',
      },
      payload: validPayload,
    });
    expect(resOtherCustomer.statusCode).toBe(201);
    expect(resOtherCustomer.json().order.id).not.toBe(res1.json().order.id);
    expect(orders.size).toBe(2);

    await app.close();
  });

  it('prevents users from accessing or mutating other users orders', async () => {
    const { db, orders } = createInMemoryOrderDb(menu);
    const app = await buildApp({ db, env });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${token(customerA, 'customer')}`,
        'idempotency-key': 'owner-check-1',
      },
      payload: validPayload,
    });
    const orderId = createRes.json().order.id as string;
    orders.get(orderId)!.rider_id = riderA;
    orders.get(orderId)!.payment_status = 'PAID';

    // Customer B cannot view or cancel Customer A's order
    const getByCustomerB = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${token(customerB, 'customer')}` },
    });
    expect(getByCustomerB.statusCode).toBe(403);

    const cancelByCustomerB = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token(customerB, 'customer')}` },
      payload: { status: 'CANCELLED' },
    });
    expect(cancelByCustomerB.statusCode).toBe(403);

    // Restaurant B cannot view or accept Restaurant A's order
    const getByRestB = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${token(restaurantB, 'restaurant')}` },
    });
    expect(getByRestB.statusCode).toBe(403);

    // Unassigned Rider B cannot view
    const getByRiderB = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${token(riderB, 'rider')}` },
    });
    expect(getByRiderB.statusCode).toBe(403);

    // Assigned Rider A and Admin can view
    const getByRiderA = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${token(riderA, 'rider')}` },
    });
    expect(getByRiderA.statusCode).toBe(200);

    const getByAdmin = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${token(adminId, 'admin')}` },
    });
    expect(getByAdmin.statusCode).toBe(200);

    await app.close();
  });

  it('enforces valid state machine transitions and blocks illegal transitions', async () => {
    const { db, orders } = createInMemoryOrderDb(menu);
    const app = await buildApp({ db, env });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${token(customerA, 'customer')}`,
        'idempotency-key': 'sm-key-1',
      },
      payload: validPayload,
    });
    const orderId = createRes.json().order.id as string;
    orders.get(orderId)!.rider_id = riderA;
    orders.get(orderId)!.payment_status = 'PAID';

    // Illegal jump PLACED -> READY
    const jumpRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token(restaurantA, 'restaurant')}` },
      payload: { status: 'READY' },
    });
    expect(jumpRes.statusCode).toBe(409);
    expect(jumpRes.json().error.code).toBe('INVALID_STATE_TRANSITION');

    // Customer cannot accept own order
    const custAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token(customerA, 'customer')}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(custAccept.statusCode).toBe(403);

    // Valid full lifecycle: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
    const step1 = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token(restaurantA, 'restaurant')}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(step1.statusCode).toBe(200);
    expect(step1.json().order.status).toBe('ACCEPTED');

    const step2 = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token(restaurantA, 'restaurant')}` },
      payload: { status: 'READY' },
    });
    expect(step2.statusCode).toBe(200);
    expect(step2.json().order.status).toBe('READY');

    const step3 = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token(riderA, 'rider')}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(step3.statusCode).toBe(200);
    expect(step3.json().order.status).toBe('PICKED_UP');

    const step4 = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token(riderA, 'rider')}` },
      payload: { status: 'DELIVERED' },
    });
    expect(step4.statusCode).toBe(200);
    expect(step4.json().order.status).toBe('DELIVERED');

    // Cannot cancel after DELIVERED
    const cancelAfterDelivered = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token(adminId, 'admin')}` },
      payload: { status: 'CANCELLED' },
    });
    expect(cancelAfterDelivered.statusCode).toBe(409);

    await app.close();
  });

  it('prevents two concurrent status changes from both moving the order', async () => {
    const { db, orders } = createInMemoryOrderDb(menu);
    const app = await buildApp({ db, env });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${token(customerA, 'customer')}`,
        'idempotency-key': 'race-status-1',
      },
      payload: validPayload,
    });
    const orderId = createRes.json().order.id as string;
    orders.get(orderId)!.payment_status = 'PAID';

    const [acceptRes, cancelRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${token(restaurantA, 'restaurant')}` },
        payload: { status: 'ACCEPTED' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${token(customerA, 'customer')}` },
        payload: { status: 'CANCELLED' },
      }),
    ]);

    const codes = [acceptRes.statusCode, cancelRes.statusCode].sort();
    expect(codes).toEqual([200, 409]);
    const winner = acceptRes.statusCode === 200 ? 'ACCEPTED' : 'CANCELLED';
    expect(orders.get(orderId)!.status).toBe(winner);

    await app.close();
  });
});
