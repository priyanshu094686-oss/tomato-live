import { Worker } from 'bullmq';
import { Pool } from 'pg';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './config/env.js';
import { createPool } from './db/pool.js';
import {
  createBullMqDispatchQueues,
  DISPATCH_ORDER_QUEUE,
  DispatchOrderJobData,
  DispatchQueues,
  OFFER_EXPIRY_QUEUE,
  OfferExpiryJobData,
} from './modules/dispatch/queues.js';
import {
  DispatchOptions,
  expireOffer,
  offerNextRider,
  recoverDispatch,
} from './modules/dispatch/service.js';
import { pruneOfflineRiders, RedisGeoClient } from './modules/riders/service.js';
import { createRedisClient } from './redis/client.js';

export interface WorkerRuntime {
  dispatchWorker: Worker<DispatchOrderJobData>;
  expiryWorker: Worker<OfferExpiryJobData>;
  close(): Promise<void>;
}

export function startDispatchWorkers(deps: {
  db: Pool;
  redis: RedisGeoClient;
  queues: DispatchQueues;
  redisUrl: string;
  concurrency?: number;
  sweeperIntervalMs?: number;
  dispatchOptions?: DispatchOptions;
}): WorkerRuntime {
  const connection = { url: deps.redisUrl, family: 0 };
  const concurrency = deps.concurrency ?? 5;
  const sweeperIntervalMs = deps.sweeperIntervalMs ?? 5_000;

  const dispatchWorker = new Worker<DispatchOrderJobData>(
    DISPATCH_ORDER_QUEUE,
    async (job) => {
      await offerNextRider(
        deps.db,
        deps.redis,
        deps.queues,
        job.data.orderId,
        deps.dispatchOptions,
      );
    },
    { connection, concurrency },
  );

  const expiryWorker = new Worker<OfferExpiryJobData>(
    OFFER_EXPIRY_QUEUE,
    async (job) => {
      await expireOffer(deps.db, deps.queues, job.data.offerId, job.data.orderId);
    },
    { connection, concurrency },
  );

  const sweeperTimer = setInterval(() => {
    void recoverDispatch(deps.db, deps.queues).catch((err) => {
      console.error('Dispatch sweeper error:', err);
    });
    void pruneOfflineRiders(deps.redis).catch((err) => {
      console.error('Rider prune error:', err);
    });
  }, sweeperIntervalMs);

  // Run recovery immediately on worker startup
  void recoverDispatch(deps.db, deps.queues).catch((err) => {
    console.error('Initial dispatch recovery error:', err);
  });

  return {
    dispatchWorker,
    expiryWorker,
    async close() {
      clearInterval(sweeperTimer);
      await Promise.all([dispatchWorker.close(), expiryWorker.close()]);
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  const queues = createBullMqDispatchQueues(env.REDIS_URL);

  redis
    .connect()
    .then(() => {
      const runtime = startDispatchWorkers({
        db: pool,
        redis: redis as unknown as RedisGeoClient,
        queues,
        redisUrl: env.REDIS_URL,
      });

      console.log('Tomato Live dispatch workers started (5s sweeper active)');

      const shutdown = async () => {
        await runtime.close();
        await queues.close();
        await redis.quit();
        await pool.end();
        process.exit(0);
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start worker:', err);
      process.exit(1);
    });
}
