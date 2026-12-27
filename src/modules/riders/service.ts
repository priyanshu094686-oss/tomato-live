export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_LAST_SEEN_KEY = 'riders:last_seen';
export const RIDER_OFFLINE_THRESHOLD_MS = 60_000;

export interface RedisPipeline {
  geoadd(key: string, longitude: number, latitude: number, member: string): this;
  zadd(key: string, score: number, member: string): this;
  zscore(key: string, member: string): this;
  zrem(key: string, ...members: string[]): this;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export interface RedisGeoClient {
  pipeline(): RedisPipeline;
  geosearch(
    key: string,
    fromMode: 'FROMLONLAT',
    longitude: number,
    latitude: number,
    byMode: 'BYRADIUS',
    radius: number,
    unit: 'km',
    order: 'ASC',
    withDist: 'WITHDIST',
    withCoord: 'WITHCOORD',
  ): Promise<unknown[]>;
  zrangebyscore(key: string, min: string | number, max: string | number): Promise<string[]>;
}

export interface NearestRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
  lastSeenMs: number;
}

export async function updateRiderLocation(
  redis: RedisGeoClient,
  riderId: string,
  lat: number,
  lng: number,
  nowMs: number = Date.now(),
): Promise<void> {
  const pipeline = redis.pipeline();
  // Redis GEOADD expects longitude first, then latitude
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  pipeline.zadd(RIDERS_LAST_SEEN_KEY, nowMs, riderId);
  const results = await pipeline.exec();
  if (results) {
    for (const [err] of results) {
      if (err) throw err;
    }
  }
}

export async function findNearestRiders(
  redis: RedisGeoClient,
  lat: number,
  lng: number,
  radiusKm: number,
  nowMs: number = Date.now(),
): Promise<NearestRider[]> {
  const raw = await redis.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'WITHCOORD',
  );

  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }

  const parsed = raw.map((entry) => {
    const [riderId, distStr, coords] = entry as [string, string, [string, string]];
    return {
      riderId,
      distanceKm: Number(distStr),
      lng: Number(coords[0]),
      lat: Number(coords[1]),
    };
  });

  const pipeline = redis.pipeline();
  for (const candidate of parsed) {
    pipeline.zscore(RIDERS_LAST_SEEN_KEY, candidate.riderId);
  }
  const scoreResults = (await pipeline.exec()) ?? [];

  const online: NearestRider[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const [err, scoreVal] = scoreResults[i] ?? [null, null];
    if (err || scoreVal === null || scoreVal === undefined) {
      continue;
    }
    const lastSeenMs = Number(scoreVal);
    if (!Number.isFinite(lastSeenMs)) {
      continue;
    }
    if (nowMs - lastSeenMs >= RIDER_OFFLINE_THRESHOLD_MS) {
      continue;
    }
    online.push({
      ...parsed[i],
      lastSeenMs,
    });
  }

  return online;
}

export async function pruneOfflineRiders(
  redis: RedisGeoClient,
  nowMs: number = Date.now(),
): Promise<number> {
  const cutoff = nowMs - RIDER_OFFLINE_THRESHOLD_MS;
  const staleIds = await redis.zrangebyscore(RIDERS_LAST_SEEN_KEY, '-inf', cutoff);
  if (staleIds.length === 0) {
    return 0;
  }

  const pipeline = redis.pipeline();
  pipeline.zrem(RIDERS_LAST_SEEN_KEY, ...staleIds);
  pipeline.zrem(RIDERS_GEO_KEY, ...staleIds);
  await pipeline.exec();
  return staleIds.length;
}
