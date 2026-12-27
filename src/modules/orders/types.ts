import { z } from 'zod';
import { AppError } from '../../shared/errors.js';
import { ActorClaims } from '../auth/jwt.js';

export const orderStatusSchema = z.enum([
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);
export type OrderStatus = z.infer<typeof orderStatusSchema>;

export const paymentStatusSchema = z.enum(['PENDING', 'PAID']);
export type PaymentStatus = z.infer<typeof paymentStatusSchema>;

export const orderItemSnapshotSchema = z.object({
  menuItemId: z.string().uuid(),
  name: z.string(),
  unitPrice: z.number().int().positive(),
  quantity: z.number().int().positive(),
});
export type OrderItemSnapshot = z.infer<typeof orderItemSnapshotSchema>;

export const orderSchema = z.object({
  id: z.string().uuid(),
  customerId: z.string().uuid(),
  restaurantId: z.string().uuid(),
  riderId: z.string().uuid().nullable(),
  idempotencyKey: z.string(),
  status: orderStatusSchema,
  paymentStatus: paymentStatusSchema,
  totalAmount: z.number().int().positive(),
  pickupLat: z.number(),
  pickupLng: z.number(),
  dropoffLat: z.number(),
  dropoffLng: z.number(),
  items: z.array(orderItemSnapshotSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type OrderDto = z.infer<typeof orderSchema>;

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  idempotency_key: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total_amount: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  items: OrderItemSnapshot[];
  created_at: Date | string;
  updated_at: Date | string;
}

export function mapOrderRow(row: OrderRow): OrderDto {
  return {
    id: row.id,
    customerId: row.customer_id,
    restaurantId: row.restaurant_id,
    riderId: row.rider_id,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    paymentStatus: row.payment_status,
    totalAmount: row.total_amount,
    pickupLat: row.pickup_lat,
    pickupLng: row.pickup_lng,
    dropoffLat: row.dropoff_lat,
    dropoffLng: row.dropoff_lng,
    items: row.items,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function assertOrderAccess(actor: ActorClaims, order: OrderRow): void {
  if (actor.role === 'admin') return;
  if (actor.role === 'customer' && order.customer_id === actor.id) return;
  if (actor.role === 'restaurant' && order.restaurant_id === actor.id) return;
  if (actor.role === 'rider' && order.rider_id === actor.id) return;

  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}
