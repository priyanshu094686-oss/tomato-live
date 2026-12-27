import { AppError } from '../../shared/errors.js';
import { ActorRole } from '../auth/jwt.js';
import { OrderStatus } from './types.js';

interface TransitionRule {
  roles: ActorRole[];
}

const TRANSITION_RULES: Record<OrderStatus, Partial<Record<OrderStatus, TransitionRule>>> = {
  PLACED: {
    ACCEPTED: { roles: ['restaurant', 'admin'] },
    CANCELLED: { roles: ['customer', 'restaurant', 'admin'] },
  },
  ACCEPTED: {
    READY: { roles: ['restaurant', 'admin'] },
    CANCELLED: { roles: ['customer', 'restaurant', 'admin'] },
  },
  READY: {
    PICKED_UP: { roles: ['rider', 'admin'] },
    CANCELLED: { roles: ['restaurant', 'admin'] },
  },
  PICKED_UP: {
    DELIVERED: { roles: ['rider', 'admin'] },
  },
  DELIVERED: {},
  CANCELLED: {},
};

export function validateOrderTransition(
  from: OrderStatus,
  to: OrderStatus,
  actorRole: ActorRole,
): void {
  const allowedTargets = TRANSITION_RULES[from];
  const rule = allowedTargets[to];
  if (!rule) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from ${from} to ${to}`,
    );
  }
  if (!rule.roles.includes(actorRole)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role ${actorRole} cannot transition order from ${from} to ${to}`,
    );
  }
}
