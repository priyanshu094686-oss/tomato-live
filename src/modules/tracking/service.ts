import { Redis } from 'ioredis';
import { DbClient } from '../../db/pool.js';
import { OrderRow, OrderStatus } from '../orders/types.js';
import {
  RIDER_OFFLINE_THRESHOLD_MS,
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_KEY,
} from '../riders/service.js';

export const AVERAGE_RIDER_SPEED_KMH = 25;
export const PREP_MINUTES_BEFORE_READY = 10;
export const TRACKING_HEARTBEAT_MS = 15_000;

export interface RiderLocation {
  lat: number;
  lng: number;
}

export interface TrackingEventPayload {
  orderId: string;
  status: OrderStatus;
  riderId: string | null;
  riderLocation: RiderLocation | null;
  etaMinutes: number | null;
  updatedAt: string;
}

export interface TrackingPubSub {
  publish(orderId: string, payload: TrackingEventPayload): Promise<void>;
  subscribe(
    orderId: string,
    onEvent: (payload: TrackingEventPayload) => void,
  ): Promise<() => Promise<void>>;
}

export function trackingChannel(orderId: string): string {
  return `order:track:${orderId}`;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function computeEtaMinutes(
  order: Pick<OrderRow, 'status' | 'pickup_lat' | 'pickup_lng' | 'dropoff_lat' | 'dropoff_lng'>,
  riderLocation: RiderLocation | null,
): number | null {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return null;
  }

  // Never invent an ETA when rider location is unknown
  if (!riderLocation) {
    return null;
  }

  const toMinutes = (km: number) => (km / AVERAGE_RIDER_SPEED_KMH) * 60;

  if (order.status === 'PICKED_UP') {
    const riderToCustomer = haversineKm(
      riderLocation.lat,
      riderLocation.lng,
      order.dropoff_lat,
      order.dropoff_lng,
    );
    return Math.round(toMinutes(riderToCustomer) * 10) / 10;
  }

  // Before pickup (PLACED, ACCEPTED, READY): rider -> restaurant + prep (if not READY) + restaurant -> customer
  const riderToRestaurant = haversineKm(
    riderLocation.lat,
    riderLocation.lng,
    order.pickup_lat,
    order.pickup_lng,
  );
  const restaurantToCustomer = haversineKm(
    order.pickup_lat,
    order.pickup_lng,
    order.dropoff_lat,
    order.dropoff_lng,
  );
  const prepMinutes =
    order.status === 'PLACED' || order.status === 'ACCEPTED' ? PREP_MINUTES_BEFORE_READY : 0;

  const totalMinutes =
    toMinutes(riderToRestaurant) + prepMinutes + toMinutes(restaurantToCustomer);
  return Math.round(totalMinutes * 10) / 10;
}

export async function getOnlineRiderLocation(
  redis: Redis,
  riderId: string | null,
  nowMs: number = Date.now(),
): Promise<RiderLocation | null> {
  if (!riderId) return null;

  const lastSeenRaw = await redis.zscore(RIDERS_LAST_SEEN_KEY, riderId);
  if (!lastSeenRaw) return null;
  const lastSeenMs = Number(lastSeenRaw);
  if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs >= RIDER_OFFLINE_THRESHOLD_MS) {
    return null;
  }

  const pos = await redis.geopos(RIDERS_GEO_KEY, riderId);
  const coords = pos?.[0];
  if (!coords) return null;
  const lng = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  return { lat, lng };
}

export function buildTrackingPayload(
  order: OrderRow,
  riderLocation: RiderLocation | null,
): TrackingEventPayload {
  return {
    orderId: order.id,
    status: order.status,
    riderId: order.rider_id,
    riderLocation,
    etaMinutes: computeEtaMinutes(order, riderLocation),
    updatedAt: new Date(order.updated_at).toISOString(),
  };
}

export function createRedisTrackingPubSub(redis: Redis): TrackingPubSub {
  return {
    async publish(orderId, payload) {
      await redis.publish(trackingChannel(orderId), JSON.stringify(payload));
    },
    async subscribe(orderId, onEvent) {
      const sub = redis.duplicate();
      const channel = trackingChannel(orderId);

      const messageHandler = (ch: string, msg: string) => {
        if (ch !== channel) return;
        try {
          onEvent(JSON.parse(msg) as TrackingEventPayload);
        } catch {
          // Ignore malformed pubsub messages
        }
      };

      sub.on('message', messageHandler);
      await sub.subscribe(channel);

      return async () => {
        sub.off('message', messageHandler);
        try {
          await sub.unsubscribe(channel);
        } finally {
          await sub.quit();
        }
      };
    },
  };
}

export async function publishOrderTrackingUpdate(
  redis: Redis,
  pubsub: TrackingPubSub,
  order: OrderRow,
  explicitRiderLocation?: RiderLocation | null,
): Promise<void> {
  const location =
    explicitRiderLocation !== undefined
      ? explicitRiderLocation
      : await getOnlineRiderLocation(redis, order.rider_id);
  const payload = buildTrackingPayload(order, location);
  await pubsub.publish(order.id, payload);
}

export async function publishTrackingForRiderPing(
  db: DbClient,
  pubsub: TrackingPubSub,
  riderId: string,
  riderLocation: RiderLocation,
): Promise<void> {
  const activeOrders = await db.query<OrderRow>(
    `SELECT * FROM orders
     WHERE rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
    [riderId],
  );
  await Promise.all(
    activeOrders.rows.map((order) =>
      pubsub.publish(order.id, buildTrackingPayload(order, riderLocation)),
    ),
  );
}
