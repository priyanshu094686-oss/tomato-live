import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import Fastify, { FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Env, loadEnv } from './config/env.js';
import { Redis } from 'ioredis';
import { DbClient } from './db/pool.js';
import { DispatchQueues } from './modules/dispatch/queues.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { RedisGeoClient } from './modules/riders/service.js';
import { SupportLlmClient } from './modules/support/llm.js';
import { registerSupportRoutes } from './modules/support/routes.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';
import { TrackingPubSub } from './modules/tracking/service.js';
import { registerErrorHandler } from './shared/errors.js';

export interface AppDependencies {
  db: DbClient;
  redis?: RedisGeoClient;
  pubsub?: TrackingPubSub;
  queues?: DispatchQueues;
  llmClient?: SupportLlmClient;
  env?: Env;
  now?: () => number;
  trackingHeartbeatMs?: number;
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const env = deps.env ?? loadEnv();

  const app = Fastify({
    logger: env.NODE_ENV === 'test' ? false : true,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  registerErrorHandler(app);

  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description: 'Food delivery and live dispatch backend',
        version: '0.1.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(fastifySwaggerUi, {
    routePrefix: '/docs',
  });

  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/health',
    {
      schema: {
        tags: ['system'],
        summary: 'Health check',
        response: {
          200: z.object({
            status: z.literal('ok'),
          }),
        },
      },
    },
    async () => {
      return { status: 'ok' as const };
    },
  );

  if (env.ENABLE_EVAL) {
    registerEvalRoutes(app, { db: deps.db, env });
  }

  const tracking =
    deps.redis && deps.pubsub
      ? { redis: deps.redis as unknown as Redis, pubsub: deps.pubsub }
      : undefined;

  registerOrderRoutes(app, { db: deps.db, env, queues: deps.queues, tracking });
  await registerPaymentRoutes(app, { db: deps.db, env });
  registerRiderRoutes(app, {
    db: deps.db,
    redis: deps.redis,
    pubsub: deps.pubsub,
    env,
    now: deps.now,
  });
  if (tracking) {
    registerTrackingRoutes(app, {
      db: deps.db,
      redis: tracking.redis,
      pubsub: tracking.pubsub,
      env,
      heartbeatMs: deps.trackingHeartbeatMs,
    });
  }

  if (deps.redis) {
    registerSupportRoutes(app, {
      db: deps.db,
      redis: deps.redis as unknown as Redis,
      env,
      llmClient: deps.llmClient,
      now: deps.now,
    });
  }

  return app;
}
