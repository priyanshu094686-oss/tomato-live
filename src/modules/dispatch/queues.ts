import { Queue } from 'bullmq';

export const DISPATCH_ORDER_QUEUE = 'dispatch-order';
export const OFFER_EXPIRY_QUEUE = 'offer-expiry';
export const DISPATCH_RECOVERY_QUEUE = 'dispatch-recovery';

export interface DispatchOrderJobData {
  orderId: string;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
}

export interface DispatchQueues {
  enqueueDispatchOrder(orderId: string, delayMs?: number): Promise<void>;
  enqueueOfferExpiry(offerId: string, orderId: string, delayMs: number): Promise<void>;
  close(): Promise<void>;
}

export function createBullMqDispatchQueues(redisUrl: string): DispatchQueues {
  const connection = { url: redisUrl, family: 0 };
  const dispatchQueue = new Queue<DispatchOrderJobData>(DISPATCH_ORDER_QUEUE, { connection });
  const expiryQueue = new Queue<OfferExpiryJobData>(OFFER_EXPIRY_QUEUE, { connection });

  return {
    async enqueueDispatchOrder(orderId: string, delayMs = 0): Promise<void> {
      // Never reuse a fixed jobId so retries and re-dispatches are never deduplicated away
      await dispatchQueue.add(
        'dispatch',
        { orderId },
        delayMs > 0 ? { delay: delayMs } : undefined,
      );
    },
    async enqueueOfferExpiry(offerId: string, orderId: string, delayMs: number): Promise<void> {
      await expiryQueue.add(
        'expire',
        { offerId, orderId },
        { delay: Math.max(0, delayMs) },
      );
    },
    async close(): Promise<void> {
      await Promise.all([dispatchQueue.close(), expiryQueue.close()]);
    },
  };
}
