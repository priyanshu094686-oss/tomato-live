import { DbClient } from '../../db/pool.js';
import { OrderRow, OrderStatus } from '../orders/types.js';

export type DelayReason =
  | 'NOT_DELAYED'
  | 'UNPAID'
  | 'RESTAURANT_SLOW_TO_ACCEPT'
  | 'SLOW_PREPARATION'
  | 'NO_RIDER_AVAILABLE'
  | 'OFFERS_EXPIRED'
  | 'DELIVERY_TAKING_LONG';

export interface OfferStats {
  totalOffers: number;
  expiredOffers: number;
  pendingOffers: number;
}

export interface DelayClassification {
  orderId: string;
  status: OrderStatus;
  delayReason: DelayReason;
  elapsedMinutes: number;
  offerStats: OfferStats;
}

export const DELAY_THRESHOLDS_MINUTES = {
  ACCEPT: 5,
  PREP: 15,
  NO_RIDER: 2,
  DELIVERY: 30,
} as const;

export function classifyDelayRules(input: {
  order: Pick<OrderRow, 'status' | 'payment_status' | 'rider_id' | 'updated_at'>;
  statusChangedAt: Date | string;
  offerStats: OfferStats;
  nowMs?: number;
}): { delayReason: DelayReason; elapsedMinutes: number } {
  const nowMs = input.nowMs ?? Date.now();
  const changedMs = new Date(input.statusChangedAt).getTime();
  const elapsedMinutes = Math.max(0, Math.round(((nowMs - changedMs) / 60_000) * 10) / 10);
  const { order, offerStats } = input;

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return { delayReason: 'NOT_DELAYED', elapsedMinutes };
  }

  if (order.status === 'PLACED') {
    if (order.payment_status === 'PENDING') {
      return { delayReason: 'UNPAID', elapsedMinutes };
    }
    if (elapsedMinutes > DELAY_THRESHOLDS_MINUTES.ACCEPT) {
      return { delayReason: 'RESTAURANT_SLOW_TO_ACCEPT', elapsedMinutes };
    }
    return { delayReason: 'NOT_DELAYED', elapsedMinutes };
  }

  if (order.status === 'ACCEPTED') {
    if (elapsedMinutes > DELAY_THRESHOLDS_MINUTES.PREP) {
      return { delayReason: 'SLOW_PREPARATION', elapsedMinutes };
    }
    return { delayReason: 'NOT_DELAYED', elapsedMinutes };
  }

  if (order.status === 'READY') {
    if (order.rider_id !== null) {
      return { delayReason: 'NOT_DELAYED', elapsedMinutes };
    }
    if (offerStats.expiredOffers > 0) {
      return { delayReason: 'OFFERS_EXPIRED', elapsedMinutes };
    }
    if (offerStats.totalOffers === 0 && elapsedMinutes >= DELAY_THRESHOLDS_MINUTES.NO_RIDER) {
      return { delayReason: 'NO_RIDER_AVAILABLE', elapsedMinutes };
    }
    return { delayReason: 'NOT_DELAYED', elapsedMinutes };
  }

  // PICKED_UP
  if (elapsedMinutes > DELAY_THRESHOLDS_MINUTES.DELIVERY) {
    return { delayReason: 'DELIVERY_TAKING_LONG', elapsedMinutes };
  }

  return { delayReason: 'NOT_DELAYED', elapsedMinutes };
}

export async function getOrderOfferStats(db: DbClient, orderId: string): Promise<OfferStats> {
  const res = await db.query<{
    total_offers: string;
    expired_offers: string;
    pending_offers: string;
  }>(
    `SELECT
       COUNT(*)::text AS total_offers,
       COUNT(*) FILTER (WHERE status = 'EXPIRED')::text AS expired_offers,
       COUNT(*) FILTER (WHERE status = 'PENDING')::text AS pending_offers
     FROM dispatch_offers
     WHERE order_id = $1`,
    [orderId],
  );
  const row = res.rows[0];
  return {
    totalOffers: Number(row?.total_offers ?? 0),
    expiredOffers: Number(row?.expired_offers ?? 0),
    pendingOffers: Number(row?.pending_offers ?? 0),
  };
}

export async function classifyDelayForOrder(
  db: DbClient,
  order: OrderRow,
  nowMs: number = Date.now(),
): Promise<DelayClassification> {
  const historyRes = await db.query<{ changed_at: Date | string }>(
    `SELECT changed_at
     FROM order_status_history
     WHERE order_id = $1 AND status = $2
     ORDER BY changed_at DESC
     LIMIT 1`,
    [order.id, order.status],
  );
  const statusChangedAt = historyRes.rows[0]?.changed_at ?? order.updated_at;
  const offerStats = await getOrderOfferStats(db, order.id);
  const { delayReason, elapsedMinutes } = classifyDelayRules({
    order,
    statusChangedAt,
    offerStats,
    nowMs,
  });

  return {
    orderId: order.id,
    status: order.status,
    delayReason,
    elapsedMinutes,
    offerStats,
  };
}

export async function listOpsDelays(
  db: DbClient,
  nowMs: number = Date.now(),
): Promise<DelayClassification[]> {
  const activeOrders = await db.query<OrderRow>(
    `SELECT * FROM orders
     WHERE status NOT IN ('DELIVERED', 'CANCELLED')
     ORDER BY created_at ASC`,
  );

  const results: DelayClassification[] = [];
  for (const order of activeOrders.rows) {
    results.push(await classifyDelayForOrder(db, order, nowMs));
  }
  return results;
}
