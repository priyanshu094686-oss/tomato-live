import { Redis } from 'ioredis';
import { DbClient, runInTransaction } from '../../db/pool.js';
import { AppError } from '../../shared/errors.js';
import { ActorClaims } from '../auth/jwt.js';
import { DispatchQueues } from '../dispatch/queues.js';
import { publishOrderTrackingUpdate, TrackingPubSub } from '../tracking/service.js';
import { validateOrderTransition } from './stateMachine.js';
import {
  assertOrderAccess,
  mapOrderRow,
  OrderDto,
  OrderItemSnapshot,
  OrderRow,
  OrderStatus,
} from './types.js';

export interface CreateOrderInput {
  restaurantId: string;
  items: Array<{ menuItemId: string; quantity: number }>;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
}

interface MenuItemRow {
  id: string;
  restaurant_id: string;
  name: string;
  price: number;
  available: boolean;
}

export async function createOrder(
  db: DbClient,
  customerId: string,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ order: OrderDto; created: boolean }> {
  const menuItemIds = [...new Set(input.items.map((i) => i.menuItemId))];
  const menuResult = await db.query<MenuItemRow>(
    `SELECT id, restaurant_id, name, price, available
     FROM menu_items
     WHERE id = ANY($1::uuid[]) AND restaurant_id = $2 AND available = TRUE`,
    [menuItemIds, input.restaurantId],
  );

  const menuById = new Map<string, MenuItemRow>(
    menuResult.rows.map((row) => [row.id, row]),
  );

  let totalAmount = 0;
  const snapshots: OrderItemSnapshot[] = [];

  for (const reqItem of input.items) {
    const serverItem = menuById.get(reqItem.menuItemId);
    if (!serverItem) {
      throw new AppError(
        400,
        'INVALID_MENU_ITEM',
        `Menu item ${reqItem.menuItemId} is unavailable or does not belong to restaurant`,
      );
    }
    totalAmount += serverItem.price * reqItem.quantity;
    snapshots.push({
      menuItemId: serverItem.id,
      name: serverItem.name,
      unitPrice: serverItem.price,
      quantity: reqItem.quantity,
    });
  }

  const insertResult = await db.query<OrderRow>(
    `INSERT INTO orders (
       customer_id, restaurant_id, idempotency_key,
       status, payment_status, total_amount,
       pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, items
     )
     VALUES ($1, $2, $3, 'PLACED', 'PENDING', $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (customer_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [
      customerId,
      input.restaurantId,
      idempotencyKey,
      totalAmount,
      input.pickupLat,
      input.pickupLng,
      input.dropoffLat,
      input.dropoffLng,
      JSON.stringify(snapshots),
    ],
  );

  if (insertResult.rowCount && insertResult.rowCount > 0) {
    const createdRow = insertResult.rows[0];
    await db.query(
      `INSERT INTO order_status_history (order_id, status) VALUES ($1, 'PLACED')`,
      [createdRow.id],
    );
    return { order: mapOrderRow(createdRow), created: true };
  }

  const existing = await db.query<OrderRow>(
    `SELECT * FROM orders
     WHERE customer_id = $1 AND idempotency_key = $2`,
    [customerId, idempotencyKey],
  );

  if (!existing.rows[0]) {
    throw new AppError(500, 'IDEMPOTENCY_LOOKUP_FAILED', 'Failed to retrieve existing order');
  }

  return { order: mapOrderRow(existing.rows[0]), created: false };
}

export async function getOrderById(
  db: DbClient,
  actor: ActorClaims,
  orderId: string,
): Promise<OrderDto> {
  const result = await db.query<OrderRow>(
    `SELECT * FROM orders WHERE id = $1`,
    [orderId],
  );
  const order = result.rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  assertOrderAccess(actor, order);
  return mapOrderRow(order);
}

export async function transitionOrderStatus(
  db: DbClient,
  actor: ActorClaims,
  orderId: string,
  toStatus: OrderStatus,
  queues?: DispatchQueues,
  tracking?: { redis: Redis; pubsub: TrackingPubSub },
): Promise<OrderDto> {
  const updatedRow = await runInTransaction(db, async (tx) => {
    // Canonical lock order: orders -> dispatch_offers -> riders
    const existing = await tx.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const order = existing.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    assertOrderAccess(actor, order);
    validateOrderTransition(order.status, toStatus, actor.role);

    if (toStatus === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order must be paid before it can be accepted',
      );
    }

    const updated = await tx.query<OrderRow>(
      `UPDATE orders
       SET status = $1, updated_at = NOW()
       WHERE id = $2 AND status = $3
       RETURNING *`,
      [toStatus, orderId, order.status],
    );

    if (!updated.rowCount || updated.rowCount === 0) {
      throw new AppError(
        409,
        'CONCURRENT_STATE_CHANGE',
        'Order status was modified concurrently; please retry',
      );
    }

    await tx.query(
      `INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)`,
      [orderId, toStatus],
    );

    if (toStatus === 'CANCELLED') {
      const releasedOffers = await tx.query<{ rider_id: string }>(
        `UPDATE dispatch_offers
         SET status = CASE WHEN status = 'PENDING' THEN 'CANCELLED' ELSE status END,
             capacity_released = TRUE,
             updated_at = NOW()
         WHERE order_id = $1
           AND status IN ('PENDING', 'ACCEPTED')
           AND capacity_released = FALSE
         RETURNING rider_id`,
        [orderId],
      );
      for (const row of releasedOffers.rows) {
        await tx.query(
          `UPDATE riders SET load = load - 1, updated_at = NOW() WHERE id = $1 AND load > 0`,
          [row.rider_id],
        );
      }
    }

    if (toStatus === 'DELIVERED') {
      const releasedOffers = await tx.query<{ rider_id: string }>(
        `UPDATE dispatch_offers
         SET capacity_released = TRUE, updated_at = NOW()
         WHERE order_id = $1
           AND status = 'ACCEPTED'
           AND capacity_released = FALSE
         RETURNING rider_id`,
        [orderId],
      );
      for (const row of releasedOffers.rows) {
        await tx.query(
          `UPDATE riders SET load = load - 1, updated_at = NOW() WHERE id = $1 AND load > 0`,
          [row.rider_id],
        );
      }
    }

    return updated.rows[0];
  });

  if (toStatus === 'READY' && queues) {
    await queues.enqueueDispatchOrder(orderId);
  }

  if (tracking) {
    await publishOrderTrackingUpdate(tracking.redis, tracking.pubsub, updatedRow);
  }

  return mapOrderRow(updatedRow);
}
