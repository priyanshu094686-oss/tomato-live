import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Env } from '../../config/env.js';
import { AppError, errorResponseSchema } from '../../shared/errors.js';
import { createAuthenticateHook, requireRoles } from '../auth/middleware.js';
import { RedisGeoClient, updateRiderLocation } from './service.js';

const riderParamsSchema = z.object({
  id: z.string().uuid(),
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

export function registerRiderRoutes(
  app: FastifyInstance,
  deps: { redis: RedisGeoClient; env: Env; now?: () => number },
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(deps.env.JWT_SECRET);
  const now = deps.now ?? (() => Date.now());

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
      await updateRiderLocation(deps.redis, id, request.body.lat, request.body.lng, nowMs);

      return {
        ok: true as const,
        riderId: id,
        updatedAt: new Date(nowMs).toISOString(),
      };
    },
  );
}
