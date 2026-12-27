import crypto from 'node:crypto';
import { Pool } from 'pg';
import { loadEnv } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { RedisGeoClient, updateRiderLocation } from '../src/modules/riders/service.js';
import { createGeminiSupportClient } from '../src/modules/support/llm.js';
import { createSupportToolRunner, SupportToolRunner } from '../src/modules/support/tools.js';
import { createRedisClient } from '../src/redis/client.js';

async function main() {
  const env = loadEnv({ NODE_ENV: 'test', GEMINI_TIMEOUT_MS: '20000' });
  if (!env.GEMINI_API_KEY) {
    console.error('Error: GEMINI_API_KEY is not set in environment.');
    process.exit(1);
  }

  const pool = new Pool({ connectionString: env.DATABASE_URL });
  const redis = createRedisClient(env.REDIS_URL);

  try {
    await runMigrations(pool);
    await redis.connect();

    const custId = crypto.randomUUID();
    const restId = crypto.randomUUID();
    const riderId = crypto.randomUUID();
    const orderId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO actors (id, role, name)
       VALUES ($1, 'customer', 'Alice'), ($2, 'restaurant', 'PizzaPlace'), ($3, 'rider', 'Bob')`,
      [custId, restId, riderId],
    );
    await pool.query(`INSERT INTO riders (id, capacity, load) VALUES ($1, 1, 1)`, [riderId]);
    await pool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, rider_id, idempotency_key,
         status, payment_status, total_amount,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, items
       )
       VALUES ($1, $2, $3, $4, $5, 'PICKED_UP', 'PAID', 500, 12.9716, 77.5946, 12.9352, 77.6245, '[]'::jsonb)`,
      [orderId, custId, restId, riderId, `real-gemini-${orderId}`],
    );
    await pool.query(
      `INSERT INTO order_status_history (order_id, status) VALUES ($1, 'PICKED_UP')`,
      [orderId],
    );
    await updateRiderLocation(redis as unknown as RedisGeoClient, riderId, 12.95, 77.61);

    const baseTools = createSupportToolRunner(pool, redis, {
      id: custId,
      role: 'customer',
      name: 'Alice',
    });

    const loggingTools: SupportToolRunner = {
      async execute(name, args) {
        console.log(`[2] Tool call: ${name}`, JSON.stringify(args));
        const result = await baseTools.execute(name, args);
        console.log(`[3] Tool result (${name}):`, JSON.stringify(result));
        return result;
      },
    };

    const question = 'What is the current status of my order and how many minutes is the ETA?';
    console.log(`[1] Request sent to Gemini (${env.GEMINI_MODEL}): "${question}" (orderId=${orderId})`);

    const llm = createGeminiSupportClient(env.GEMINI_API_KEY, env.GEMINI_MODEL);
    const result = await llm.ask({
      question,
      orderId,
      tools: loggingTools,
      timeoutMs: 20_000,
    });

    console.log(`[4] Answer:`, result.answer);
    console.log(`[5] Tool calls summary:`, result.toolCalls);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[ERROR] Real Gemini call failed:', message);
    process.exitCode = 1;
  } finally {
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
  }
}

void main();
