import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { DbClient } from '../../src/db/pool.js';
import { signActorToken } from '../../src/modules/auth/jwt.js';
import {
  findNearestRiders,
  pruneOfflineRiders,
  RedisGeoClient,
  RedisPipeline,
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_KEY,
} from '../../src/modules/riders/service.js';

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function createInMemoryRedisGeo(): RedisGeoClient & {
  geo: Map<string, { lng: number; lat: number }>;
  lastSeen: Map<string, number>;
  pipelineCalls: number;
  geoaddCalls: Array<{ key: string; lng: number; lat: number; member: string }>;
} {
  const geo = new Map<string, { lng: number; lat: number }>();
  const lastSeen = new Map<string, number>();
  const geoaddCalls: Array<{ key: string; lng: number; lat: number; member: string }> = [];
  let pipelineCalls = 0;

  const client: RedisGeoClient & {
    geo: Map<string, { lng: number; lat: number }>;
    lastSeen: Map<string, number>;
    pipelineCalls: number;
    geoaddCalls: Array<{ key: string; lng: number; lat: number; member: string }>;
  } = {
    geo,
    lastSeen,
    get pipelineCalls() {
      return pipelineCalls;
    },
    geoaddCalls,
    pipeline(): RedisPipeline {
      pipelineCalls++;
      const ops: Array<() => unknown> = [];
      const pipe: RedisPipeline = {
        geoadd(key, longitude, latitude, member) {
          ops.push(() => {
            geoaddCalls.push({ key, lng: longitude, lat: latitude, member });
            if (key === RIDERS_GEO_KEY) {
              geo.set(member, { lng: longitude, lat: latitude });
            }
            return 1;
          });
          return pipe;
        },
        zadd(key, score, member) {
          ops.push(() => {
            if (key === RIDERS_LAST_SEEN_KEY) {
              lastSeen.set(member, score);
            }
            return 1;
          });
          return pipe;
        },
        zscore(key, member) {
          ops.push(() => {
            if (key !== RIDERS_LAST_SEEN_KEY) return null;
            const val = lastSeen.get(member);
            return val !== undefined ? String(val) : null;
          });
          return pipe;
        },
        zrem(key, ...members) {
          ops.push(() => {
            let removed = 0;
            for (const m of members) {
              if (key === RIDERS_LAST_SEEN_KEY && lastSeen.delete(m)) removed++;
              if (key === RIDERS_GEO_KEY && geo.delete(m)) removed++;
            }
            return removed;
          });
          return pipe;
        },
        async exec() {
          return ops.map((fn) => [null, fn()] as [null, unknown]);
        },
      };
      return pipe;
    },
    async geosearch(key, _from, lng, lat, _by, radiusKm) {
      if (key !== RIDERS_GEO_KEY) return [];
      const matches: Array<[string, string, [string, string], number]> = [];
      for (const [member, coords] of geo.entries()) {
        const dist = haversineKm(lat, lng, coords.lat, coords.lng);
        if (dist <= radiusKm) {
          matches.push([
            member,
            dist.toFixed(4),
            [String(coords.lng), String(coords.lat)],
            dist,
          ]);
        }
      }
      matches.sort((a, b) => a[3] - b[3]);
      return matches.map(([m, d, c]) => [m, d, c]);
    },
    async zrangebyscore(key, _min, max) {
      if (key !== RIDERS_LAST_SEEN_KEY) return [];
      const maxNum = Number(max);
      const out: string[] = [];
      for (const [member, score] of lastSeen.entries()) {
        if (score <= maxNum) out.push(member);
      }
      return out;
    },
  };

  return client;
}

describe('Phase 4: Rider Location, Redis GEO & 60s Offline Cutoff', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'phase4-test-secret-1234',
    ENABLE_EVAL: 'false',
  });

  const rider1 = '11111111-1111-4111-8111-111111111111';
  const rider2 = '22222222-2222-4222-8222-222222222222';
  const rider3 = '33333333-3333-4333-8333-333333333333';
  const customerId = '44444444-4444-4444-8444-444444444444';

  const token = (id: string, role: 'rider' | 'customer') =>
    signActorToken({ id, role, name: role }, env.JWT_SECRET);

  it('writes GEO (lng first) and last-seen ZSET in one pipeline with zero Postgres writes', async () => {
    const db: DbClient = { query: vi.fn() as DbClient['query'] };
    const redis = createInMemoryRedisGeo();
    let fakeNow = 1_700_000_000_000;

    const app = await buildApp({ db, redis, env, now: () => fakeNow });

    const res = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1}/location`,
      headers: { authorization: `Bearer ${token(rider1, 'rider')}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      riderId: rider1,
      updatedAt: new Date(fakeNow).toISOString(),
    });
    expect(redis.pipelineCalls).toBe(1);
    expect(redis.geoaddCalls[0]).toEqual({
      key: RIDERS_GEO_KEY,
      lng: 77.5946,
      lat: 12.9716,
      member: rider1,
    });
    expect(redis.lastSeen.get(rider1)).toBe(fakeNow);
    expect(db.query).not.toHaveBeenCalled();

    await app.close();
  });

  it('blocks posting to another riders id and non-rider roles', async () => {
    const db: DbClient = { query: vi.fn() as DbClient['query'] };
    const redis = createInMemoryRedisGeo();
    const app = await buildApp({ db, redis, env });

    const otherRiderRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1}/location`,
      headers: { authorization: `Bearer ${token(rider2, 'rider')}` },
      payload: { lat: 12.97, lng: 77.59 },
    });
    expect(otherRiderRes.statusCode).toBe(403);
    expect(otherRiderRes.json().error.code).toBe('FORBIDDEN');

    const customerRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1}/location`,
      headers: { authorization: `Bearer ${token(customerId, 'customer')}` },
      payload: { lat: 12.97, lng: 77.59 },
    });
    expect(customerRes.statusCode).toBe(403);

    await app.close();
  });

  it('rejects out-of-range lat/lng coordinates', async () => {
    const db: DbClient = { query: vi.fn() as DbClient['query'] };
    const redis = createInMemoryRedisGeo();
    const app = await buildApp({ db, redis, env });

    const badLat = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1}/location`,
      headers: { authorization: `Bearer ${token(rider1, 'rider')}` },
      payload: { lat: 91, lng: 77.59 },
    });
    expect(badLat.statusCode).toBe(400);
    expect(badLat.json().error.code).toBe('VALIDATION_ERROR');

    const badLng = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1}/location`,
      headers: { authorization: `Bearer ${token(rider1, 'rider')}` },
      payload: { lat: 12.97, lng: -181 },
    });
    expect(badLng.statusCode).toBe(400);
    expect(badLng.json().error.code).toBe('VALIDATION_ERROR');

    await app.close();
  });

  it('returns nearest online riders first, respects radiusKm, and enforces 60s cutoff with fake clock', async () => {
    const db: DbClient = { query: vi.fn() as DbClient['query'] };
    const redis = createInMemoryRedisGeo();
    let fakeNow = 1_700_000_000_000;
    const app = await buildApp({ db, redis, env, now: () => fakeNow });

    // Restaurant origin: (12.9716, 77.5946)
    // rider1: ~1.1 km away, pinged at t=0
    // rider2: ~0.4 km away, pinged at t=0
    // rider3: ~12 km away (outside 5 km radius), pinged at t=0
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1}/location`,
      headers: { authorization: `Bearer ${token(rider1, 'rider')}` },
      payload: { lat: 12.9816, lng: 77.5946 },
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider2}/location`,
      headers: { authorization: `Bearer ${token(rider2, 'rider')}` },
      payload: { lat: 12.975, lng: 77.5946 },
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider3}/location`,
      headers: { authorization: `Bearer ${token(rider3, 'rider')}` },
      payload: { lat: 13.08, lng: 77.5946 },
    });

    // At t = +59,999ms: rider2 and rider1 are both online and within 5 km (rider2 is closer)
    const at59s = await findNearestRiders(redis, 12.9716, 77.5946, 5, fakeNow + 59_999);
    expect(at59s.map((r) => r.riderId)).toEqual([rider2, rider1]);
    expect(at59s[0].distanceKm).toBeLessThan(at59s[1].distanceKm);

    // rider1 pings at t = +30,000ms; rider2 does NOT ping again
    fakeNow += 30_000;
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1}/location`,
      headers: { authorization: `Bearer ${token(rider1, 'rider')}` },
      payload: { lat: 12.9816, lng: 77.5946 },
    });

    // At t = +60,000ms (60s after rider2's last ping, 30s after rider1's):
    // rider2 MUST NOT be returned even before pruneOfflineRiders runs!
    const at60s = await findNearestRiders(redis, 12.9716, 77.5946, 5, 1_700_000_060_000);
    expect(at60s.map((r) => r.riderId)).toEqual([rider1]);

    // Cleanup job removes rider2 & rider3 (silent >= 60s), keeps rider1
    const pruned = await pruneOfflineRiders(redis, 1_700_000_060_000);
    expect(pruned).toBe(2);
    expect(redis.geo.has(rider2)).toBe(false);
    expect(redis.geo.has(rider3)).toBe(false);
    expect(redis.geo.has(rider1)).toBe(true);

    await app.close();
  });
});
