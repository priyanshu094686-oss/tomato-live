import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { createBullMqDispatchQueues } from './modules/dispatch/queues.js';
import { RedisGeoClient } from './modules/riders/service.js';
import { createRedisTrackingPubSub } from './modules/tracking/service.js';
import { createRedisClient } from './redis/client.js';
import { startDispatchWorkers } from './worker.js';

async function main() {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);
  const applied = await runMigrations(pool);
  console.log('Migrations applied:', applied.length ? applied : 'up to date');

  const redis = createRedisClient(env.REDIS_URL);
  await redis.connect();
  const queues = createBullMqDispatchQueues(env.REDIS_URL);
  const pubsub = createRedisTrackingPubSub(redis);

  const workerRuntime = startDispatchWorkers({
    db: pool,
    redis: redis as unknown as RedisGeoClient,
    queues,
    redisUrl: env.REDIS_URL,
  });

  const app = await buildApp({
    db: pool,
    redis: redis as unknown as RedisGeoClient,
    pubsub,
    queues,
    env,
  });

  const shutdown = async () => {
    await app.close();
    await workerRuntime.close();
    await queues.close();
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: env.PORT, host: env.HOST });
  console.log(`Tomato Live API listening on http://${env.HOST}:${env.PORT}`);
}

main().catch((err) => {
  console.error('Failed to start Tomato Live:', err);
  process.exit(1);
});
