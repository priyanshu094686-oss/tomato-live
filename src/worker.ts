import { loadEnv } from './config/env.js';
import { createPool } from './db/pool.js';
import { createRedisClient } from './redis/client.js';

async function main() {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  await redis.connect();

  console.log('Tomato Live worker initialized (dispatch workers added in Phase 5)');

  const shutdown = async () => {
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Failed to start worker:', err);
  process.exit(1);
});
