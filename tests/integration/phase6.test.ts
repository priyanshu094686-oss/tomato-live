import crypto from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { signActorToken } from '../../src/modules/auth/jwt.js';
import { offerNextRider } from '../../src/modules/dispatch/service.js';
import { DispatchQueues } from '../../src/modules/dispatch/queues.js';
import { RedisGeoClient, updateRiderLocation } from '../../src/modules/riders/service.js';
import { createRedisTrackingPubSub, TrackingEventPayload } from '../../src/modules/tracking/service.js';
import { createRedisClient } from '../../src/redis/client.js';

const env = loadEnv({
  NODE_ENV: 'test',
  ENABLE_EVAL: 'true',
  JWT_SECRET: 'phase6-integration-secret',
});

const noopQueues: DispatchQueues = {
  async enqueueDispatchOrder() {},
  async enqueueOfferExpiry() {},
  async close() {},
};

async function readSseChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const decoder = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + timeoutMs;

  while (!predicate(buf)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for SSE data. Buffer so far:\n${buf}`);
    }
    const readPromise = reader.read();
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('SSE read timeout')), remaining),
    );
    const { value, done } = await Promise.race([readPromise, timeoutPromise]);
    if (done) break;
    if (value) buf += decoder.decode(value, { stream: true });
  }
  return buf;
}

function parseSseEvents(raw: string): TrackingEventPayload[] {
  const events: TrackingEventPayload[] = [];
  for (const block of raw.split('\n\n')) {
    const dataLine = block
      .split('\n')
      .find((line) => line.startsWith('data: '));
    if (dataLine) {
      events.push(JSON.parse(dataLine.slice('data: '.length)) as TrackingEventPayload);
    }
  }
  return events;
}

describe('Phase 6: Live SSE Order Tracking Integration Tests', () => {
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

  async function seedActor(role: 'customer' | 'restaurant' | 'rider' | 'admin', capacity = 2) {
    const id = crypto.randomUUID();
    await pool.query(`INSERT INTO actors (id, role, name) VALUES ($1, $2, $3)`, [
      id,
      role,
      role,
    ]);
    if (role === 'rider') {
      await pool.query(`INSERT INTO riders (id, capacity, load) VALUES ($1, $2, 0)`, [
        id,
        capacity,
      ]);
    }
    return {
      id,
      token: signActorToken({ id, role, name: role }, env.JWT_SECRET),
    };
  }

  async function seedOrder(
    customerId: string,
    restaurantId: string,
    status: 'READY' | 'ACCEPTED' = 'READY',
    coords = { pLat: 12.9716, pLng: 77.5946, dLat: 12.9352, dLng: 77.6245 },
  ) {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, idempotency_key,
         status, payment_status, total_amount,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, items
       )
       VALUES ($1, $2, $3, $4, $5, 'PAID', 500, $6, $7, $8, $9, '[]'::jsonb)`,
      [id, customerId, restaurantId, `idem-${id}`, status, coords.pLat, coords.pLng, coords.dLat, coords.dLng],
    );
    return id;
  }

  it('requires auth and allows only the order customer or admin', async () => {
    const pubsub = createRedisTrackingPubSub(redis);
    const app = await buildApp({
      db: pool,
      redis: redis as unknown as RedisGeoClient,
      pubsub,
      queues: noopQueues,
      env,
    });

    const customerA = await seedActor('customer');
    const customerB = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const orderId = await seedOrder(customerA.id, restaurant.id);

    const noAuth = await app.inject({ method: 'GET', url: `/api/orders/${orderId}/track` });
    expect(noAuth.statusCode).toBe(401);

    const wrongCustomer = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}/track`,
      headers: { authorization: `Bearer ${customerB.token}` },
    });
    expect(wrongCustomer.statusCode).toBe(403);

    const restSub = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}/track`,
      headers: { authorization: `Bearer ${restaurant.token}` },
    });
    expect(restSub.statusCode).toBe(403);

    await app.close();
  });

  it('streams initial state, rider assignment, location pings, ETA changes, heartbeat, and auto-closes on DELIVERED', async () => {
    const pubsub = createRedisTrackingPubSub(redis);
    const geoRedis = redis as unknown as RedisGeoClient;
    const app = await buildApp({
      db: pool,
      redis: geoRedis,
      pubsub,
      queues: noopQueues,
      env,
      trackingHeartbeatMs: 60,
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });

    const customer = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 1);
    const orderId = await seedOrder(customer.id, restaurant.id, 'READY');

    // Rider is online at (12.98, 77.5946)
    await updateRiderLocation(geoRedis, rider.id, 12.98, 77.5946);

    const res = await fetch(`${address}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${customer.token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();

    // 1. Initial snapshot (no rider assigned yet -> etaMinutes: null) + heartbeat
    const initialBuf = await readSseChunks(
      reader,
      (b) => parseSseEvents(b).length >= 1 && b.includes(': heartbeat'),
    );
    const initialEvents = parseSseEvents(initialBuf);
    expect(initialEvents[0].status).toBe('READY');
    expect(initialEvents[0].riderLocation).toBeNull();
    expect(initialEvents[0].etaMinutes).toBeNull();

    // 2. Offer & accept -> triggers rider assignment event with ETA
    const offered = await offerNextRider(pool, geoRedis, noopQueues, orderId);
    if (offered.status !== 'OFFERED') throw new Error('Expected offer');

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offered.offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    const assignBuf = await readSseChunks(
      reader,
      (b) => parseSseEvents(b).some((e) => e.riderId === rider.id),
    );
    const assignEvent = parseSseEvents(assignBuf).find((e) => e.riderId === rider.id)!;
    expect(assignEvent.riderLocation!.lat).toBeCloseTo(12.98, 4);
    expect(assignEvent.riderLocation!.lng).toBeCloseTo(77.5946, 4);
    expect(typeof assignEvent.etaMinutes).toBe('number');
    expect(assignEvent.etaMinutes!).toBeGreaterThan(0);

    // 3. Rider moves closer -> location ping updates riderLocation & ETA
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.972, lng: 77.5946 },
    });

    const pingBuf = await readSseChunks(
      reader,
      (b) => parseSseEvents(b).some((e) => e.riderLocation?.lat === 12.972),
    );
    const pingEvent = parseSseEvents(pingBuf).find((e) => e.riderLocation?.lat === 12.972)!;
    expect(pingEvent.etaMinutes!).toBeLessThan(assignEvent.etaMinutes!);

    // 4. Rider marks PICKED_UP -> ETA now only rider->customer
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'PICKED_UP' },
    });

    const pickedBuf = await readSseChunks(
      reader,
      (b) => parseSseEvents(b).some((e) => e.status === 'PICKED_UP'),
    );
    const pickedEvent = parseSseEvents(pickedBuf).find((e) => e.status === 'PICKED_UP')!;
    expect(pickedEvent.etaMinutes).toBeGreaterThan(0);

    // 5. Rider marks DELIVERED -> SSE receives DELIVERED (etaMinutes: null) and stream closes
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'DELIVERED' },
    });

    const deliveredBuf = await readSseChunks(
      reader,
      (b) => parseSseEvents(b).some((e) => e.status === 'DELIVERED'),
    );
    const deliveredEvent = parseSseEvents(deliveredBuf).find((e) => e.status === 'DELIVERED')!;
    expect(deliveredEvent.etaMinutes).toBeNull();

    // Stream should end cleanly after DELIVERED
    const endResult = await reader.read();
    expect(endResult.done).toBe(true);

    await app.close();
  });

  it('isolates tracking streams when 2 orders are assigned to the same rider', async () => {
    const pubsub = createRedisTrackingPubSub(redis);
    const geoRedis = redis as unknown as RedisGeoClient;
    const app = await buildApp({
      db: pool,
      redis: geoRedis,
      pubsub,
      queues: noopQueues,
      env,
    });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });

    const custA = await seedActor('customer');
    const custB = await seedActor('customer');
    const restaurant = await seedActor('restaurant');
    const rider = await seedActor('rider', 2);

    const orderA = await seedOrder(custA.id, restaurant.id, 'READY', {
      pLat: 12.9716,
      pLng: 77.5946,
      dLat: 12.96,
      dLng: 77.6,
    });
    const orderB = await seedOrder(custB.id, restaurant.id, 'READY', {
      pLat: 12.9716,
      pLng: 77.5946,
      dLat: 12.91,
      dLng: 77.65,
    });

    await updateRiderLocation(geoRedis, rider.id, 12.975, 77.5946);

    const offA = await offerNextRider(pool, geoRedis, noopQueues, orderA);
    const offB = await offerNextRider(pool, geoRedis, noopQueues, orderB);
    if (offA.status !== 'OFFERED' || offB.status !== 'OFFERED') throw new Error('Expected offers');

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offA.offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offB.offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    const resA = await fetch(`${address}/api/orders/${orderA}/track`, {
      headers: { authorization: `Bearer ${custA.token}` },
    });
    const resB = await fetch(`${address}/api/orders/${orderB}/track`, {
      headers: { authorization: `Bearer ${custB.token}` },
    });

    const readerA = resA.body!.getReader();
    const readerB = resB.body!.getReader();

    await readSseChunks(readerA, (b) => parseSseEvents(b).length >= 1);
    await readSseChunks(readerB, (b) => parseSseEvents(b).length >= 1);

    // Rider pings new location
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.973, lng: 77.5946 },
    });

    const bufA = await readSseChunks(
      readerA,
      (b) => parseSseEvents(b).some((e) => e.riderLocation?.lat === 12.973),
    );
    const bufB = await readSseChunks(
      readerB,
      (b) => parseSseEvents(b).some((e) => e.riderLocation?.lat === 12.973),
    );

    const eventsA = parseSseEvents(bufA);
    const eventsB = parseSseEvents(bufB);

    expect(eventsA.every((e) => e.orderId === orderA)).toBe(true);
    expect(eventsB.every((e) => e.orderId === orderB)).toBe(true);

    const pingA = eventsA.find((e) => e.riderLocation?.lat === 12.973)!;
    const pingB = eventsB.find((e) => e.riderLocation?.lat === 12.973)!;
    expect(pingA.etaMinutes).not.toBe(pingB.etaMinutes);

    await readerA.cancel();
    await readerB.cancel();
    await app.close();
  });
});
