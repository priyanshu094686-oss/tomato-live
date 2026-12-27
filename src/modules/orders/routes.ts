import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { Env } from '../../config/env.js';
import { DbClient } from '../../db/pool.js';
import { AppError, errorResponseSchema } from '../../shared/errors.js';
import { createAuthenticateHook, requireRoles } from '../auth/middleware.js';
import { DispatchQueues } from '../dispatch/queues.js';
import { TrackingPubSub } from '../tracking/service.js';
import { createOrder, getOrderById, transitionOrderStatus } from './service.js';
import { orderSchema, orderStatusSchema } from './types.js';

const createOrderBodySchema = z.object({
  restaurantId: z.string().uuid(),
  items: z
    .array(
      z.object({
        menuItemId: z.string().uuid(),
        quantity: z.number().int().positive().max(100),
      }),
    )
    .min(1),
  pickupLat: z.number().min(-90).max(90),
  pickupLng: z.number().min(-180).max(180),
  dropoffLat: z.number().min(-90).max(90),
  dropoffLng: z.number().min(-180).max(180),
});

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const updateOrderStatusBodySchema = z.object({
  status: orderStatusSchema,
});

const orderEnvelopeSchema = z.object({
  order: orderSchema,
});

export function registerOrderRoutes(
  app: FastifyInstance,
  deps: {
    db: DbClient;
    env: Env;
    queues?: DispatchQueues;
    tracking?: { redis: Redis; pubsub: TrackingPubSub };
  },
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(deps.env.JWT_SECRET);

  typed.post(
    '/api/orders',
    {
      preHandler: [authenticate, requireRoles('customer')],
      schema: {
        tags: ['orders'],
        summary: 'Create an order (idempotent per customer via Idempotency-Key)',
        security: [{ bearerAuth: [] }],
        headers: z.object({
          'idempotency-key': z.string().min(1).max(200).optional(),
        }),
        body: createOrderBodySchema,
        response: {
          200: orderEnvelopeSchema,
          201: orderEnvelopeSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = request.headers['idempotency-key'];
      if (!idempotencyKey || idempotencyKey.trim().length === 0) {
        throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
      }

      const { order, created } = await createOrder(
        deps.db,
        request.actor!.id,
        idempotencyKey.trim(),
        request.body,
      );

      return reply.status(created ? 201 : 200).send({ order });
    },
  );

  typed.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate, requireRoles('customer', 'restaurant', 'rider', 'admin')],
      schema: {
        tags: ['orders'],
        summary: 'Get an order by ID (scoped to owner)',
        security: [{ bearerAuth: [] }],
        params: orderIdParamsSchema,
        response: {
          200: orderEnvelopeSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const order = await getOrderById(deps.db, request.actor!, request.params.id);
      return { order };
    },
  );

  typed.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate, requireRoles('customer', 'restaurant', 'rider', 'admin')],
      schema: {
        tags: ['orders'],
        summary: 'Transition order status using conditional update',
        security: [{ bearerAuth: [] }],
        params: orderIdParamsSchema,
        body: updateOrderStatusBodySchema,
        response: {
          200: orderEnvelopeSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const order = await transitionOrderStatus(
        deps.db,
        request.actor!,
        request.params.id,
        request.body.status,
        deps.queues,
        deps.tracking,
      );
      return { order };
    },
  );
}
