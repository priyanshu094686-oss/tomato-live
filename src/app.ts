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
import { DbClient } from './db/pool.js';
import { DispatchQueues } from './modules/dispatch/queues.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { RedisGeoClient } from './modules/riders/service.js';
import { registerErrorHandler } from './shared/errors.js';

export interface AppDependencies {
  db: DbClient;
  redis?: RedisGeoClient;
  queues?: DispatchQueues;
  env?: Env;
  now?: () => number;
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

  registerOrderRoutes(app, { db: deps.db, env, queues: deps.queues });
  await registerPaymentRoutes(app, { db: deps.db, env });
  registerRiderRoutes(app, { db: deps.db, redis: deps.redis, env, now: deps.now });

  return app;
}
