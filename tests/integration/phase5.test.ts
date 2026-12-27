import crypto from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { signActorToken } from '../../src/modules/auth/jwt.js';
import {
  createBullMqDispatchQueues,
  DISPATCH_ORDER_QUEUE,
  DispatchQueues,
  OFFER_EXPIRY_QUEUE,
} from '../../src/modules/dispatch/queues.js';
import {
  acceptOffer,
  expireOffer,
  offerNextRider,
  recoverDispatch,
} from '../../src/modules/dispatch/service.js';
import { RedisGeoClient, updateRiderLocation } from '../../src/modules/riders/service.js';
import { createRedisClient } from '../../src/redis/client.js';
import { Queue } from 'bullmq';

const env = loadEnv({
  NODE_ENV: 'test',
  ENABLE_EVAL: 'true',
  JWT_SECRET: 'phase5-integration-secret-123',
});

describe('Phase 5: Real Postgres & Redis Dispatch Integration & Race Tests', () => {
  let pool: Pool;
  let redis: ReturnType<typeof createRedisClient>;
  let queues: DispatchQueues;
  let dispatchQueue: Queue;
  let expiryQueue: Queue;

  beforeAll(async () => {
    pool = new Pool({ connectionString: env.DATABASE_URL });
    await runMigrations(pool);

    redis = createRedisClient(env.REDIS_URL);
    await redis.connect();

    queues = createBullMqDispatchQueues(env.REDIS_URL);
    dispatchQueue = new Queue(DISPATCH_ORDER_QUEUE, { connection: { url: env.REDIS_URL } });
    expiryQueue = new Queue(OFFER_EXPIRY_QUEUE, { connection: { url: env.REDIS_URL } });
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE TABLE dispatch_offers, payment_events, support_logs, orders, menu_items, riders, actors RESTART IDENTITY CASCADE',
    );
    await redis.flushdb();
    await dispatchQueue.obliterate({ force: true });
    await expiryQueue.obliterate({ force: true });
  });

  afterAll(async () => {
    await dispatchQueue.close();
    await expiryQueue.close();
    await queues.close();
    await redis.quit();
    await pool.end();
  });

  async function seedActor(role: 'customer' | 'restaurant' | 'rider' | 'admin', capacity = 1) {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO actors (id, role, name) VALUES ($1, $2, $3)`,
      [id, role, `${role}-${id.slice(0, 6)}`],
    );
    if (role === 'rider') {
      await pool.query(
        `INSERT INTO riders (id, capacity, load) VALUES ($1, $2, 0)`,
        [id, capacity],
      );
    }
    return {
      id,
      token: signActorToken({ id, role, name: role }, env.JWT_SECRET),
    };
  }

  async function seedReadyOrder(customerId: string, restaurantId: string) {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, idempotency_key,
         status, payment_status, total_amount,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, items
       )
       VALUES ($1, $2, $3, $4, 'READY', 'PAID', 500, 12.9716, 77.5946, 12.9352, 77.6245, '[]'::jsonb)`,
      [id, customerId, restaurantId, `idem-${id}`],
    );
    return id;
  }

  it('runs two workers on one order 20 times without duplicate offers or double capacity', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;
    const app = await buildApp({ db: pool, redis: geoRedis, queues, env });

    for (let i = 0; i < 20; i++) {
      await pool.query('TRUNCATE TABLE dispatch_offers, orders, riders, actors CASCADE');
      await redis.flushdb();

      const customer = await seedActor('customer');
      const restaurant = await seedActor('restaurant');
      const rider = await seedActor('rider', 1);
      await updateRiderLocation(geoRedis, rider.id, 12.972, 77.595);
      const orderId = await seedReadyOrder(customer.id, restaurant.id);

      const [r1, r2] = await Promise.all([
        offerNextRider(pool, geoRedis, queues, orderId),
        offerNextRider(pool, geoRedis, queues, orderId),
      ]);

      const statuses = [r1.status, r2.status].sort();
      expect(['ALREADY_PENDING', 'OFFERED']).toEqual(statuses);

      const offersRes = await pool.query(
        `SELECT id, order_id, rider_id, status FROM dispatch_offers WHERE order_id = $1`,
        [orderId],
      );
      expect(offersRes.rowCount).toBe(1);

      const riderRes = await pool.query<{ load: number }>(
        `SELECT load FROM riders WHERE id = $1`,
        [rider.id],
      );
      expect(riderRes.rows[0].load).toBe(1);

      if (i === 0) {
        const apiOffers = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(apiOffers.statusCode).toBe(200);
        expect(apiOffers.json()).toEqual({
          offers: [
            {
              offer_id: offersRes.rows[0].id,
              order_id: orderId,
            },
          ],
        });
      }
    }

    await app.close();
  }, 60_000);

  it('races many orders for one rider (capacity=1) 20 times without exceeding capacity', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;

    for (let i = 0; i < 20; i++) {
      await pool.query('TRUNCATE TABLE dispatch_offers, orders, riders, actors CASCADE');
      await redis.flushdb();

      const customer = await seedActor('customer');
      const restaurant = await seedActor('restaurant');
      const rider = await seedActor('rider', 1);
      await updateRiderLocation(geoRedis, rider.id, 12.972, 77.595);

      const orderIds = await Promise.all(
        Array.from({ length: 5 }, () => seedReadyOrder(customer.id, restaurant.id)),
      );

      const results = await Promise.all(
        orderIds.map((oid) => offerNextRider(pool, geoRedis, queues, oid)),
      );

      const offeredCount = results.filter((r) => r.status === 'OFFERED').length;
      const noRiderCount = results.filter((r) => r.status === 'NO_RIDER').length;
      expect(offeredCount).toBe(1);
      expect(noRiderCount).toBe(4);

      const riderRes = await pool.query<{ load: number }>(
        `SELECT load FROM riders WHERE id = $1`,
        [rider.id],
      );
      expect(riderRes.rows[0].load).toBe(1);
    }
  }, 60_000);

  it('races accept vs expiry 20 times so only one ever wins', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;

    for (let i = 0; i < 20; i++) {
      await pool.query('TRUNCATE TABLE dispatch_offers, orders, riders, actors CASCADE');
      await redis.flushdb();

      const customer = await seedActor('customer');
      const restaurant = await seedActor('restaurant');
      const rider = await seedActor('rider', 1);
      await updateRiderLocation(geoRedis, rider.id, 12.972, 77.595);
      const orderId = await seedReadyOrder(customer.id, restaurant.id);

      const offered = await offerNextRider(pool, geoRedis, queues, orderId, {
        offerTtlMs: 60,
      });
      expect(offered.status).toBe('OFFERED');
      if (offered.status !== 'OFFERED') throw new Error('Expected offer');

      await new Promise((r) => setTimeout(r, 65));

      const [acceptOutcome, expireOutcome] = await Promise.allSettled([
        acceptOffer(pool, rider.id, offered.offerId),
        expireOffer(pool, queues, offered.offerId, orderId),
      ]);

      const offerRow = (
        await pool.query<{ status: string; capacity_released: boolean }>(
          `SELECT status, capacity_released FROM dispatch_offers WHERE id = $1`,
          [offered.offerId],
        )
      ).rows[0];
      const orderRow = (
        await pool.query<{ rider_id: string | null }>(
          `SELECT rider_id FROM orders WHERE id = $1`,
          [orderId],
        )
      ).rows[0];
      const riderRow = (
        await pool.query<{ load: number }>(`SELECT load FROM riders WHERE id = $1`, [rider.id])
      ).rows[0];

      if (acceptOutcome.status === 'fulfilled') {
        expect(expireOutcome.status === 'fulfilled' && expireOutcome.value === 'NOOP').toBe(true);
        expect(offerRow.status).toBe('ACCEPTED');
        expect(offerRow.capacity_released).toBe(false);
        expect(orderRow.rider_id).toBe(rider.id);
        expect(riderRow.load).toBe(1);
      } else {
        expect(expireOutcome.status === 'fulfilled' && expireOutcome.value === 'EXPIRED').toBe(true);
        expect(offerRow.status).toBe('EXPIRED');
        expect(offerRow.capacity_released).toBe(true);
        expect(orderRow.rider_id).toBeNull();
        expect(riderRow.load).toBe(0);
      }
    }
  }, 60_000);

  it('handles parallel accepts 20 times so only one succeeds and second gets 409', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;
    const app = await buildApp({ db: pool, redis: geoRedis, queues, env });

    for (let i = 0; i < 20; i++) {
      await pool.query('TRUNCATE TABLE dispatch_offers, orders, riders, actors CASCADE');
      await redis.flushdb();

      const customer = await seedActor('customer');
      const restaurant = await seedActor('restaurant');
      const rider = await seedActor('rider', 1);
      await updateRiderLocation(geoRedis, rider.id, 12.972, 77.595);
      const orderId = await seedReadyOrder(customer.id, restaurant.id);

      const offered = await offerNextRider(pool, geoRedis, queues, orderId);
      if (offered.status !== 'OFFERED') throw new Error('Expected offer');

      const [a1, a2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offered.offerId}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offered.offerId}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
      ]);

      expect([a1.statusCode, a2.statusCode].sort()).toEqual([200, 409]);
    }

    await app.close();
  }, 60_000);

  it('releases capacity exactly once when order is cancelled during a pending offer', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;
    const app = await buildApp({ db: pool, redis: geoRedis, queues, env });

    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 1);
    await updateRiderLocation(geoRedis, rider.id, 12.972, 77.595);
    const orderId = await seedReadyOrder(customer.id, restaurant.id);

    const offered = await offerNextRider(pool, geoRedis, queues, orderId, { offerTtlMs: 30 });
    if (offered.status !== 'OFFERED') throw new Error('Expected offer');

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().order.status).toBe('CANCELLED');

    const riderAfterCancel = await pool.query<{ load: number }>(
      `SELECT load FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(riderAfterCancel.rows[0].load).toBe(0);

    // Late expiry must NOT double-decrement load
    await new Promise((r) => setTimeout(r, 40));
    const exp = await expireOffer(pool, queues, offered.offerId, orderId);
    expect(exp).toBe('NOOP');

    const riderAfterExpiry = await pool.query<{ load: number }>(
      `SELECT load FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(riderAfterExpiry.rows[0].load).toBe(0);

    await app.close();
  });

  it('retries when no riders are available and starts a new round when a single rider lets an offer expire', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 1);
    const orderId = await seedReadyOrder(customer.id, restaurant.id);

    // 1. No riders online -> NO_RIDER + retry job enqueued
    const noRiderRes = await offerNextRider(pool, geoRedis, queues, orderId, {
      noRiderRetryDelayMs: 50,
    });
    expect(noRiderRes.status).toBe('NO_RIDER');
    const delayedCount = await dispatchQueue.getDelayedCount();
    expect(delayedCount).toBe(1);

    // 2. Single rider comes online, receives first offer, lets it expire
    await updateRiderLocation(geoRedis, rider.id, 12.972, 77.595);
    const firstOffer = await offerNextRider(pool, geoRedis, queues, orderId, { offerTtlMs: 30 });
    expect(firstOffer.status).toBe('OFFERED');
    if (firstOffer.status !== 'OFFERED') throw new Error('Expected offer');

    await new Promise((r) => setTimeout(r, 40));
    const expired = await expireOffer(pool, queues, firstOffer.offerId, orderId);
    expect(expired).toBe('EXPIRED');

    // 3. New round offers to the same single rider again (not stuck in READY!)
    const secondOffer = await offerNextRider(pool, geoRedis, queues, orderId, { offerTtlMs: 30 });
    expect(secondOffer.status).toBe('OFFERED');
    if (secondOffer.status !== 'OFFERED') throw new Error('Expected second offer');
    expect(secondOffer.riderId).toBe(rider.id);
    expect(secondOffer.offerId).not.toBe(firstOffer.offerId);
  });

  it('allows only assigned rider to set PICKED_UP and DELIVERED, and frees capacity on DELIVERED', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;
    const app = await buildApp({ db: pool, redis: geoRedis, queues, env });

    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider1 = await seedActor('rider', 1);
    const rider2 = await seedActor('rider', 1);
    await updateRiderLocation(geoRedis, rider1.id, 12.972, 77.595);
    const orderId = await seedReadyOrder(customer.id, restaurant.id);

    const offered = await offerNextRider(pool, geoRedis, queues, orderId);
    if (offered.status !== 'OFFERED') throw new Error('Expected offer');

    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/offers/${offered.offerId}/accept`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(acceptRes.statusCode).toBe(200);

    // Other rider cannot mark PICKED_UP
    const wrongRiderRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider2.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(wrongRiderRes.statusCode).toBe(403);

    // Assigned rider marks PICKED_UP then DELIVERED
    const pickedUp = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(pickedUp.statusCode).toBe(200);

    const delivered = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().order.status).toBe('DELIVERED');

    const riderAfterDelivery = await pool.query<{ load: number }>(
      `SELECT load FROM riders WHERE id = $1`,
      [rider1.id],
    );
    expect(riderAfterDelivery.rows[0].load).toBe(0);

    await app.close();
  });

  it('reschedules early expiry jobs and recovers READY orders in sweeper', async () => {
    const geoRedis = redis as unknown as RedisGeoClient;
    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 1);
    await updateRiderLocation(geoRedis, rider.id, 12.972, 77.595);
    const orderId = await seedReadyOrder(customer.id, restaurant.id);

    const offered = await offerNextRider(pool, geoRedis, queues, orderId, { offerTtlMs: 5_000 });
    if (offered.status !== 'OFFERED') throw new Error('Expected offer');

    // Calling expireOffer immediately (early) must reschedule rather than drop
    const earlyResult = await expireOffer(pool, queues, offered.offerId, orderId);
    expect(earlyResult).toBe('RESCHEDULED');

    // Create a READY order that lost its dispatch job and run sweeper
    const orphanedOrderId = await seedReadyOrder(customer.id, restaurant.id);
    const rec = await recoverDispatch(pool, queues);
    expect(rec.recoveredOrdersCount).toBe(1);
    const waiting = await dispatchQueue.getWaitingCount();
    expect(waiting).toBeGreaterThanOrEqual(1);
    expect(orphanedOrderId).toBeDefined();
  });
});
