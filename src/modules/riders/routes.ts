import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { Env } from '../../config/env.js';
import { DbClient } from '../../db/pool.js';
import { AppError, errorResponseSchema } from '../../shared/errors.js';
import { createAuthenticateHook, requireRoles } from '../auth/middleware.js';
import { acceptOffer, getRiderPendingOffers } from '../dispatch/service.js';
import { orderSchema } from '../orders/types.js';
import { publishTrackingForRiderPing, TrackingPubSub } from '../tracking/service.js';
import { RedisGeoClient, updateRiderLocation } from './service.js';

const riderParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const updateLocationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const updateLocationResponseSchema = z.object({
  ok: z.literal(true),
  riderId: z.string().uuid(),
  updatedAt: z.string(),
});

const riderOffersResponseSchema = z.object({
  offers: z.array(
    z.object({
      offer_id: z.string().uuid(),
      order_id: z.string().uuid(),
    }),
  ),
});

const acceptOfferResponseSchema = z.object({
  offerId: z.string().uuid(),
  order: orderSchema,
});

export function registerRiderRoutes(
  app: FastifyInstance,
  deps: {
    db: DbClient;
    redis?: RedisGeoClient;
    pubsub?: TrackingPubSub;
    env: Env;
    now?: () => number;
  },
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(deps.env.JWT_SECRET);
  const now = deps.now ?? (() => Date.now());

  if (deps.redis) {
    const redis = deps.redis;
    typed.post(
      '/api/riders/:id/location',
      {
        preHandler: [authenticate, requireRoles('rider')],
        schema: {
          tags: ['riders'],
          summary: 'Update rider live coordinates (Redis GEO + last-seen ZSET)',
          security: [{ bearerAuth: [] }],
          params: riderParamsSchema,
          body: updateLocationBodySchema,
          response: {
            200: updateLocationResponseSchema,
            400: errorResponseSchema,
            401: errorResponseSchema,
            403: errorResponseSchema,
          },
        },
      },
      async (request) => {
        const { id } = request.params;
        if (request.actor!.id !== id) {
          throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
        }

        const nowMs = now();
        await updateRiderLocation(redis, id, request.body.lat, request.body.lng, nowMs);
        if (deps.pubsub) {
          await publishTrackingForRiderPing(deps.db, deps.pubsub, id, {
            lat: request.body.lat,
            lng: request.body.lng,
          });
        }

        return {
          ok: true as const,
          riderId: id,
          updatedAt: new Date(nowMs).toISOString(),
        };
      },
    );
  }

  typed.get(
    '/api/riders/:id/offers',
    {
      preHandler: [authenticate, requireRoles('rider')],
      schema: {
        tags: ['riders'],
        summary: 'List active pending dispatch offers for rider',
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        response: {
          200: riderOffersResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      if (request.actor!.id !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
      }
      const offers = await getRiderPendingOffers(deps.db, id);
      return { offers };
    },
  );

  typed.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [authenticate, requireRoles('rider')],
      schema: {
        tags: ['riders'],
        summary: 'Accept a pending dispatch offer',
        security: [{ bearerAuth: [] }],
        params: offerParamsSchema,
        response: {
          200: acceptOfferResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const { id, offerId } = request.params;
      if (request.actor!.id !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
      }
      const tracking =
        deps.pubsub && deps.redis
          ? { redis: deps.redis as unknown as Redis, pubsub: deps.pubsub }
          : undefined;
      return acceptOffer(deps.db, id, offerId, tracking);
    },
  );
}
