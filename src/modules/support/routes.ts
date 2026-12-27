import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { Env } from '../../config/env.js';
import { DbClient } from '../../db/pool.js';
import { errorResponseSchema } from '../../shared/errors.js';
import { createAuthenticateHook, requireRoles } from '../auth/middleware.js';
import { orderStatusSchema } from '../orders/types.js';
import { listOpsDelays } from './delays.js';
import { createGeminiSupportClient, SupportLlmClient } from './llm.js';
import { askSupport } from './service.js';

const askBodySchema = z.object({
  orderId: z.string().uuid().optional(),
  question: z.string().min(1).max(1000),
});

const delayReasonSchema = z.enum([
  'NOT_DELAYED',
  'UNPAID',
  'RESTAURANT_SLOW_TO_ACCEPT',
  'SLOW_PREPARATION',
  'NO_RIDER_AVAILABLE',
  'OFFERS_EXPIRED',
  'DELIVERY_TAKING_LONG',
]);

const askResponseSchema = z.object({
  orderId: z.string().uuid().nullable(),
  status: orderStatusSchema.nullable(),
  delayReason: delayReasonSchema.nullable(),
  answer: z.string(),
  toolCalls: z.array(z.string()),
  fallbackUsed: z.boolean(),
});

const opsDelaysResponseSchema = z.object({
  delays: z.array(
    z.object({
      orderId: z.string().uuid(),
      status: orderStatusSchema,
      delayReason: delayReasonSchema,
      elapsedMinutes: z.number(),
      offerStats: z.object({
        totalOffers: z.number().int(),
        expiredOffers: z.number().int(),
        pendingOffers: z.number().int(),
      }),
    }),
  ),
});

export function registerSupportRoutes(
  app: FastifyInstance,
  deps: {
    db: DbClient;
    redis: Redis;
    env: Env;
    llmClient?: SupportLlmClient;
    now?: () => number;
  },
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(deps.env.JWT_SECRET);
  const llmClient =
    deps.llmClient ??
    (deps.env.GEMINI_API_KEY
      ? createGeminiSupportClient(deps.env.GEMINI_API_KEY, deps.env.GEMINI_MODEL)
      : undefined);

  typed.post(
    '/api/support/ask',
    {
      preHandler: [authenticate, requireRoles('customer', 'admin')],
      schema: {
        tags: ['support'],
        summary: 'Ask support about an order using Gemini tool calling + DB fallback',
        security: [{ bearerAuth: [] }],
        body: askBodySchema,
        response: {
          200: askResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      return askSupport(
        deps.db,
        deps.redis,
        deps.env,
        request.actor!,
        request.body,
        llmClient,
        deps.now ? deps.now() : Date.now(),
      );
    },
  );

  typed.get(
    '/api/ops/delays',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: {
        tags: ['support', 'ops'],
        summary: 'Admin-only ops endpoint listing active orders and deterministic delay reasons',
        security: [{ bearerAuth: [] }],
        response: {
          200: opsDelaysResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async () => {
      const delays = await listOpsDelays(deps.db, deps.now ? deps.now() : Date.now());
      return { delays };
    },
  );
}
