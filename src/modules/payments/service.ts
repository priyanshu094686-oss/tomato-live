import { DbClient, runInTransaction } from '../../db/pool.js';
import { AppError } from '../../shared/errors.js';
import { OrderStatus, PaymentStatus } from '../orders/types.js';

export interface PaymentWebhookInput {
  eventId: string;
  orderId: string;
  amount: number;
}

export interface PaymentWebhookResult {
  received: true;
  duplicate: boolean;
  ignored: boolean;
  reason?: string;
}

interface OrderPaymentRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total_amount: number;
}

export async function processPaymentWebhook(
  db: DbClient,
  input: PaymentWebhookInput,
  rawPayload: Record<string, unknown>,
): Promise<PaymentWebhookResult> {
  return runInTransaction(db, async (tx) => {
    const orderRes = await tx.query<OrderPaymentRow>(
      `SELECT id, status, payment_status, total_amount
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [input.orderId],
    );

    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    if (input.amount !== order.total_amount) {
      throw new AppError(
        400,
        'AMOUNT_MISMATCH',
        `Payment amount ${input.amount} does not match order total ${order.total_amount}`,
      );
    }

    const eventInsert = await tx.query<{ event_id: string }>(
      `INSERT INTO payment_events (event_id, order_id, amount, raw_payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [input.eventId, input.orderId, input.amount, JSON.stringify(rawPayload)],
    );

    if (!eventInsert.rowCount || eventInsert.rowCount === 0) {
      return { received: true, duplicate: true, ignored: false };
    }

    if (order.status === 'CANCELLED') {
      return {
        received: true,
        duplicate: false,
        ignored: true,
        reason: 'ORDER_CANCELLED',
      };
    }

    await tx.query(
      `UPDATE orders
       SET payment_status = 'PAID', updated_at = NOW()
       WHERE id = $1 AND payment_status = 'PENDING'`,
      [input.orderId],
    );

    return { received: true, duplicate: false, ignored: false };
  });
}
