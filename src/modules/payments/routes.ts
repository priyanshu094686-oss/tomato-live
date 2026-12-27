import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Env } from '../../config/env.js';
import { DbClient } from '../../db/pool.js';
import { AppError, errorResponseSchema } from '../../shared/errors.js';
import { processPaymentWebhook } from './service.js';
import { verifyWebhookSignature } from './signature.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

const paymentWebhookBodySchema = z.object({
  eventId: z.string().min(1).max(200),
  orderId: z.string().uuid(),
  amount: z.number().int().positive(),
});

const paymentWebhookResponseSchema = z.object({
  received: z.literal(true),
  duplicate: z.boolean(),
  ignored: z.boolean(),
  reason: z.string().optional(),
});

export async function registerPaymentRoutes(
  app: FastifyInstance,
  deps: { db: DbClient; env: Env },
): Promise<void> {
  await app.register(async (scoped) => {
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (req, body, done) => {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
        req.rawBody = buf;
        try {
          const parsed = buf.length === 0 ? {} : JSON.parse(buf.toString('utf8'));
          done(null, parsed);
        } catch {
          done(new AppError(400, 'INVALID_JSON', 'Malformed JSON body'));
        }
      },
    );

    const typed = scoped.withTypeProvider<ZodTypeProvider>();

    typed.post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['payments'],
          summary: 'Receive signed payment webhook events',
          headers: z.object({
            'x-signature': z.string().optional(),
          }),
          body: paymentWebhookBodySchema,
          response: {
            200: paymentWebhookResponseSchema,
            400: errorResponseSchema,
            401: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request) => {
        const rawBody = request.rawBody ?? Buffer.alloc(0);
        verifyWebhookSignature(
          request.headers['x-signature'],
          rawBody,
          deps.env.PAYMENT_WEBHOOK_SECRET,
        );

        return processPaymentWebhook(
          deps.db,
          request.body,
          request.body as unknown as Record<string, unknown>,
        );
      },
    );
  });
}
