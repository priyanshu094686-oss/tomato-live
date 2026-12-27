import { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../../shared/errors.js';
import { ActorClaims, ActorRole, verifyActorToken } from './jwt.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor?: ActorClaims;
  }
}

export function createAuthenticateHook(jwtSecret: string) {
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header');
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing bearer token');
    }
    try {
      request.actor = verifyActorToken(token, jwtSecret);
    } catch {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
    }
  };
}

export function requireRoles(...roles: ActorRole[]) {
  return async function checkRole(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    if (!request.actor) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    if (!roles.includes(request.actor.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Insufficient permissions for this action');
    }
  };
}
