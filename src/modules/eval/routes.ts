import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Env } from '../../config/env.js';
import { DbClient } from '../../db/pool.js';
import { AppError, errorResponseSchema } from '../../shared/errors.js';
import { actorRoleSchema, signActorToken } from '../auth/jwt.js';

const createActorBodySchema = z.object({
  role: actorRoleSchema,
  name: z.string().min(1).max(120),
  email: z.string().email().optional(),
  capacity: z.number().int().positive().max(20).optional(),
});

const createActorResponseSchema = z.object({
  actor: z.object({
    id: z.string().uuid(),
    role: actorRoleSchema,
    name: z.string(),
    email: z.string().nullable(),
    capacity: z.number().int().positive().optional(),
  }),
  token: z.string(),
});

interface ActorRow {
  id: string;
  role: 'customer' | 'restaurant' | 'rider' | 'admin';
  name: string;
  email: string | null;
}

export function registerEvalRoutes(
  app: FastifyInstance,
  deps: { db: DbClient; env: Env },
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Create an evaluation actor and return a signed JWT',
        body: createActorBodySchema,
        response: {
          201: createActorResponseSchema,
          400: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { role, name, email, capacity } = request.body;

      let actor: ActorRow;
      try {
        const result = await deps.db.query<ActorRow>(
          `INSERT INTO actors (role, name, email)
           VALUES ($1, $2, $3)
           RETURNING id, role, name, email`,
          [role, name, email ?? null],
        );
        actor = result.rows[0];
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          throw new AppError(409, 'ACTOR_EXISTS', 'An actor with that email already exists');
        }
        throw err;
      }

      let riderCapacity: number | undefined;
      if (role === 'rider') {
        riderCapacity = capacity ?? 1;
        await deps.db.query(
          `INSERT INTO riders (id, capacity, load)
           VALUES ($1, $2, 0)`,
          [actor.id, riderCapacity],
        );
      }

      const token = signActorToken(
        { id: actor.id, role: actor.role, name: actor.name },
        deps.env.JWT_SECRET,
        deps.env.JWT_EXPIRES_IN,
      );

      return reply.status(201).send({
        actor: {
          id: actor.id,
          role: actor.role,
          name: actor.name,
          email: actor.email,
          ...(riderCapacity !== undefined ? { capacity: riderCapacity } : {}),
        },
        token,
      });
    },
  );
}
