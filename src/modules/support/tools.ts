import { Redis } from 'ioredis';
import { DbClient } from '../../db/pool.js';
import { ActorClaims } from '../auth/jwt.js';
import { OrderRow } from '../orders/types.js';
import { computeEtaMinutes, getOnlineRiderLocation } from '../tracking/service.js';
import { getOrderOfferStats } from './delays.js';

export interface SupportToolRunner {
  execute(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

async function fetchScopedOrder(
  db: DbClient,
  actor: ActorClaims,
  orderId: string,
): Promise<OrderRow | null> {
  if (actor.role === 'admin') {
    const res = await db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    return res.rows[0] ?? null;
  }

  // Strictly scope to the authenticated customer's JWT id
  const res = await db.query<OrderRow>(
    `SELECT * FROM orders WHERE id = $1 AND customer_id = $2`,
    [orderId, actor.id],
  );
  return res.rows[0] ?? null;
}

export function createSupportToolRunner(
  db: DbClient,
  redis: Redis,
  actor: ActorClaims,
): SupportToolRunner {
  return {
    async execute(name, args) {
      const orderId = typeof args.orderId === 'string' ? args.orderId : '';
      if (!orderId) {
        return { error: 'orderId is required' };
      }

      const order = await fetchScopedOrder(db, actor, orderId);
      if (!order) {
        return { found: false, message: 'Order not found for your account' };
      }

      if (name === 'get_order') {
        return {
          found: true,
          order: {
            id: order.id,
            status: order.status,
            paymentStatus: order.payment_status,
            totalAmount: order.total_amount,
            items: order.items,
            createdAt: new Date(order.created_at).toISOString(),
            updatedAt: new Date(order.updated_at).toISOString(),
          },
        };
      }

      if (name === 'get_order_status_history') {
        const hist = await db.query<{ status: string; changed_at: Date | string }>(
          `SELECT status, changed_at
           FROM order_status_history
           WHERE order_id = $1
           ORDER BY changed_at ASC`,
          [order.id],
        );
        return {
          found: true,
          orderId: order.id,
          currentStatus: order.status,
          history: hist.rows.map((r) => ({
            status: r.status,
            changedAt: new Date(r.changed_at).toISOString(),
          })),
        };
      }

      if (name === 'get_rider_and_eta') {
        const riderLocation = await getOnlineRiderLocation(redis, order.rider_id);
        const etaMinutes = computeEtaMinutes(order, riderLocation);
        const offerStats = await getOrderOfferStats(db, order.id);

        return {
          found: true,
          orderId: order.id,
          status: order.status,
          riderAssigned: order.rider_id !== null,
          riderId: order.rider_id,
          riderLocation,
          etaMinutes,
          offerStats,
        };
      }

      return { error: `Unknown tool: ${name}` };
    },
  };
}
