import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { Env } from '../../config/env.js';
import { DbClient } from '../../db/pool.js';
import { AppError, errorResponseSchema } from '../../shared/errors.js';
import { createAuthenticateHook, requireRoles } from '../auth/middleware.js';
import { OrderRow } from '../orders/types.js';
import {
  buildTrackingPayload,
  getOnlineRiderLocation,
  TRACKING_HEARTBEAT_MS,
  TrackingEventPayload,
  TrackingPubSub,
} from './service.js';

const trackParamsSchema = z.object({
  id: z.string().uuid(),
});

export function registerTrackingRoutes(
  app: FastifyInstance,
  deps: {
    db: DbClient;
    redis: Redis;
    pubsub: TrackingPubSub;
    env: Env;
    heartbeatMs?: number;
  },
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(deps.env.JWT_SECRET);
  const heartbeatMs = deps.heartbeatMs ?? TRACKING_HEARTBEAT_MS;

  typed.get(
    '/api/orders/:id/track',
    {
      preHandler: [authenticate, requireRoles('customer', 'admin')],
      schema: {
        tags: ['tracking'],
        summary: 'Live order tracking via Server-Sent Events (SSE)',
        security: [{ bearerAuth: [] }],
        params: trackParamsSchema,
        response: {
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const actor = request.actor!;

      const orderRes = await deps.db.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1`,
        [id],
      );
      const order = orderRes.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      if (actor.role !== 'admin' && order.customer_id !== actor.id) {
        throw new AppError(403, 'FORBIDDEN', 'Only the order customer or admin can track this order');
      }

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });

      let closed = false;
      let unsubscribe: (() => Promise<void>) | undefined;
      let heartbeatTimer: NodeJS.Timeout | undefined;

      const cleanup = async () => {
        if (closed) return;
        closed = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (unsubscribe) {
          await unsubscribe().catch(() => {});
        }
        if (!raw.writableEnded) {
          raw.end();
        }
      };

      const sendEvent = (payload: TrackingEventPayload) => {
        if (closed || raw.writableEnded) return;
        raw.write(`event: order_update\ndata: ${JSON.stringify(payload)}\n\n`);
        if (payload.status === 'DELIVERED' || payload.status === 'CANCELLED') {
          void cleanup();
        }
      };

      request.raw.on('close', () => {
        void cleanup();
      });

      // Subscribe before reading initial snapshot so no updates are missed between read & subscribe
      unsubscribe = await deps.pubsub.subscribe(id, sendEvent);

      const riderLocation = await getOnlineRiderLocation(deps.redis, order.rider_id);
      const initial = buildTrackingPayload(order, riderLocation);
      sendEvent(initial);

      if (!closed) {
        heartbeatTimer = setInterval(() => {
          if (!closed && !raw.writableEnded) {
            raw.write(': heartbeat\n\n');
          }
        }, heartbeatMs);
      }
    },
  );
}
