import { Redis } from 'ioredis';
import { DbClient, runInTransaction } from '../../db/pool.js';
import { AppError } from '../../shared/errors.js';
import { mapOrderRow, OrderDto, OrderRow } from '../orders/types.js';
import { findNearestRiders, RedisGeoClient } from '../riders/service.js';
import { publishOrderTrackingUpdate, TrackingPubSub } from '../tracking/service.js';
import { DispatchQueues } from './queues.js';

export const DISPATCH_RADIUS_KM = 5;
export const OFFER_TTL_MS = 30_000;
export const NO_RIDER_RETRY_DELAY_MS = 5_000;

export interface DispatchOptions {
  radiusKm?: number;
  offerTtlMs?: number;
  noRiderRetryDelayMs?: number;
  expiryRetryDelayMs?: number;
  nowMs?: number;
}

export interface RiderOfferItem {
  offer_id: string;
  order_id: string;
}

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'CANCELLED';
  capacity_released: boolean;
  expires_at: Date | string;
}

export type OfferNextRiderResult =
  | { status: 'OFFERED'; offerId: string; riderId: string }
  | { status: 'ALREADY_PENDING' | 'SKIPPED' | 'NO_RIDER' };

export async function offerNextRider(
  db: DbClient,
  redis: RedisGeoClient,
  queues: DispatchQueues,
  orderId: string,
  options: DispatchOptions = {},
): Promise<OfferNextRiderResult> {
  const radiusKm = options.radiusKm ?? DISPATCH_RADIUS_KM;
  const offerTtlMs = options.offerTtlMs ?? OFFER_TTL_MS;
  const noRiderRetryDelayMs = options.noRiderRetryDelayMs ?? NO_RIDER_RETRY_DELAY_MS;
  const nowMs = options.nowMs ?? Date.now();

  const preCheck = await db.query<Pick<OrderRow, 'id' | 'status' | 'rider_id' | 'pickup_lat' | 'pickup_lng'>>(
    `SELECT id, status, rider_id, pickup_lat, pickup_lng FROM orders WHERE id = $1`,
    [orderId],
  );
  const preOrder = preCheck.rows[0];
  if (!preOrder || preOrder.status !== 'READY' || preOrder.rider_id !== null) {
    return { status: 'SKIPPED' };
  }

  const candidates = await findNearestRiders(
    redis,
    preOrder.pickup_lat,
    preOrder.pickup_lng,
    radiusKm,
    nowMs,
  );

  const txResult = await runInTransaction(db, async (tx): Promise<OfferNextRiderResult> => {
    // Canonical lock order: orders -> dispatch_offers -> riders
    const orderRes = await tx.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return { status: 'SKIPPED' };
    }

    const pendingRes = await tx.query<{ id: string }>(
      `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' FOR UPDATE`,
      [orderId],
    );
    if (pendingRes.rowCount && pendingRes.rowCount > 0) {
      return { status: 'ALREADY_PENDING' };
    }

    if (candidates.length === 0) {
      return { status: 'NO_RIDER' };
    }

    const triedRes = await tx.query<{ rider_id: string }>(
      `SELECT DISTINCT rider_id FROM dispatch_offers WHERE order_id = $1`,
      [orderId],
    );
    const triedSet = new Set(triedRes.rows.map((r) => r.rider_id));

    // Prefer riders not yet tried; if all eligible riders were tried, start a new round
    const untried = candidates.filter((c) => !triedSet.has(c.riderId));
    const tried = candidates.filter((c) => triedSet.has(c.riderId));
    const orderedCandidates = untried.length > 0 ? [...untried, ...tried] : candidates;

    for (const candidate of orderedCandidates) {
      const capRes = await tx.query<{ id: string }>(
        `UPDATE riders
         SET load = load + 1, updated_at = NOW()
         WHERE id = $1 AND load < capacity
         RETURNING id`,
        [candidate.riderId],
      );

      if (!capRes.rowCount || capRes.rowCount === 0) {
        continue;
      }

      const offerRes = await tx.query<OfferRow>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, capacity_released, expires_at)
         VALUES ($1, $2, 'PENDING', FALSE, clock_timestamp() + ($3 * INTERVAL '1 millisecond'))
         RETURNING *`,
        [orderId, candidate.riderId, offerTtlMs],
      );

      const offer = offerRes.rows[0];
      return { status: 'OFFERED', offerId: offer.id, riderId: offer.rider_id };
    }

    return { status: 'NO_RIDER' };
  });

  if (txResult.status === 'OFFERED') {
    await queues.enqueueOfferExpiry(txResult.offerId, orderId, offerTtlMs);
  } else if (txResult.status === 'NO_RIDER') {
    await queues.enqueueDispatchOrder(orderId, noRiderRetryDelayMs);
  }

  return txResult;
}

export async function getRiderPendingOffers(
  db: DbClient,
  riderId: string,
): Promise<RiderOfferItem[]> {
  const res = await db.query<RiderOfferItem>(
    `SELECT id AS offer_id, order_id
     FROM dispatch_offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()
     ORDER BY created_at ASC`,
    [riderId],
  );
  return res.rows;
}

export async function acceptOffer(
  db: DbClient,
  riderId: string,
  offerId: string,
  tracking?: { redis: Redis; pubsub: TrackingPubSub },
): Promise<{ offerId: string; order: OrderDto }> {
  const lookup = await db.query<{ order_id: string }>(
    `SELECT order_id FROM dispatch_offers WHERE id = $1 AND rider_id = $2`,
    [offerId, riderId],
  );
  const found = lookup.rows[0];
  if (!found) {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
  }

  const result = await runInTransaction(db, async (tx) => {
    // Canonical lock order: orders -> dispatch_offers
    const orderRes = await tx.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [found.order_id],
    );
    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      throw new AppError(
        409,
        'OFFER_NOT_ACCEPTABLE',
        'Order is no longer available for assignment',
      );
    }

    const offerRes = await tx.query<OfferRow>(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', updated_at = NOW()
       WHERE id = $1
         AND rider_id = $2
         AND status = 'PENDING'
         AND expires_at > clock_timestamp()
       RETURNING *`,
      [offerId, riderId],
    );

    if (!offerRes.rowCount || offerRes.rowCount === 0) {
      throw new AppError(
        409,
        'OFFER_NOT_ACCEPTABLE',
        'Offer is no longer pending or has expired',
      );
    }

    const updatedOrderRes = await tx.query<OrderRow>(
      `UPDATE orders
       SET rider_id = $1, updated_at = NOW()
       WHERE id = $2 AND status = 'READY' AND rider_id IS NULL
       RETURNING *`,
      [riderId, found.order_id],
    );

    if (!updatedOrderRes.rowCount || updatedOrderRes.rowCount === 0) {
      throw new AppError(
        409,
        'OFFER_NOT_ACCEPTABLE',
        'Order was already assigned to another rider',
      );
    }

    return {
      offerId: offerRes.rows[0].id,
      orderRow: updatedOrderRes.rows[0],
    };
  });

  if (tracking) {
    await publishOrderTrackingUpdate(tracking.redis, tracking.pubsub, result.orderRow);
  }

  return {
    offerId: result.offerId,
    order: mapOrderRow(result.orderRow),
  };
}

export async function expireOffer(
  db: DbClient,
  queues: DispatchQueues,
  offerId: string,
  orderId: string,
  redispatchDelayMs = 0,
): Promise<'EXPIRED' | 'RESCHEDULED' | 'NOOP'> {
  const outcome = await runInTransaction(db, async (tx) => {
    // Canonical lock order: orders -> dispatch_offers -> riders
    const orderRes = await tx.query<Pick<OrderRow, 'id' | 'status' | 'rider_id'>>(
      `SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const order = orderRes.rows[0];

    const expireRes = await tx.query<{ rider_id: string }>(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', capacity_released = TRUE, updated_at = NOW()
       WHERE id = $1
         AND status = 'PENDING'
         AND expires_at <= clock_timestamp()
         AND capacity_released = FALSE
       RETURNING rider_id`,
      [offerId],
    );

    if (expireRes.rowCount && expireRes.rowCount > 0) {
      const riderId = expireRes.rows[0].rider_id;
      await tx.query(
        `UPDATE riders
         SET load = load - 1, updated_at = NOW()
         WHERE id = $1 AND load > 0`,
        [riderId],
      );
      return {
        type: 'EXPIRED' as const,
        shouldRedispatch: Boolean(order && order.status === 'READY' && order.rider_id === null),
      };
    }

    // If job fired slightly early, reschedule instead of dropping it
    const earlyCheck = await tx.query<{ remaining_ms: number }>(
      `SELECT EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) * 1000 AS remaining_ms
       FROM dispatch_offers
       WHERE id = $1 AND status = 'PENDING' AND capacity_released = FALSE`,
      [offerId],
    );
    const earlyRow = earlyCheck.rows[0];
    if (earlyRow && Number(earlyRow.remaining_ms) > 0) {
      return {
        type: 'RESCHEDULED' as const,
        remainingMs: Math.max(50, Math.ceil(Number(earlyRow.remaining_ms))),
      };
    }

    return { type: 'NOOP' as const };
  });

  if (outcome.type === 'EXPIRED') {
    if (outcome.shouldRedispatch) {
      await queues.enqueueDispatchOrder(orderId, redispatchDelayMs);
    }
    return 'EXPIRED';
  }

  if (outcome.type === 'RESCHEDULED') {
    await queues.enqueueOfferExpiry(offerId, orderId, outcome.remainingMs);
    return 'RESCHEDULED';
  }

  return 'NOOP';
}

export async function recoverDispatch(
  db: DbClient,
  queues: DispatchQueues,
): Promise<{ expiredCount: number; recoveredOrdersCount: number }> {
  const expiredOffers = await db.query<{ id: string; order_id: string }>(
    `SELECT id, order_id
     FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at <= clock_timestamp()`,
  );

  let expiredCount = 0;
  for (const row of expiredOffers.rows) {
    const res = await expireOffer(db, queues, row.id, row.order_id);
    if (res === 'EXPIRED') expiredCount++;
  }

  const readyOrders = await db.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers d
         WHERE d.order_id = o.id AND d.status = 'PENDING'
       )`,
  );

  for (const row of readyOrders.rows) {
    await queues.enqueueDispatchOrder(row.id);
  }

  return {
    expiredCount,
    recoveredOrdersCount: readyOrders.rows.length,
  };
}
