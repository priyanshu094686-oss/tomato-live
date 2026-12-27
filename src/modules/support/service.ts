import { Redis } from 'ioredis';
import { Env } from '../../config/env.js';
import { DbClient } from '../../db/pool.js';
import { ActorClaims } from '../auth/jwt.js';
import { OrderRow, OrderStatus } from '../orders/types.js';
import { computeEtaMinutes, getOnlineRiderLocation } from '../tracking/service.js';
import { classifyDelayForOrder, DelayReason } from './delays.js';
import { SupportLlmClient } from './llm.js';
import { createSupportToolRunner } from './tools.js';

export interface SupportAskResponse {
  orderId: string | null;
  status: OrderStatus | null;
  delayReason: DelayReason | null;
  answer: string;
  toolCalls: string[];
  fallbackUsed: boolean;
}

function buildTemplateAnswer(
  order: OrderRow | null,
  delayReason: DelayReason | null,
  etaMinutes: number | null,
): string {
  if (!order) {
    return 'Order not found for your account, so its status and ETA are unknown.';
  }

  const etaPart =
    etaMinutes !== null ? ` Estimated arrival is ${etaMinutes} minutes.` : ' ETA is currently unknown.';

  switch (delayReason) {
    case 'UNPAID':
      return `Your order is currently ${order.status} and awaiting payment confirmation.${etaPart}`;
    case 'RESTAURANT_SLOW_TO_ACCEPT':
      return `Your order is currently ${order.status}. The restaurant is taking longer than usual to accept it.${etaPart}`;
    case 'SLOW_PREPARATION':
      return `Your order is currently ${order.status}. Preparation at the restaurant is taking longer than usual.${etaPart}`;
    case 'NO_RIDER_AVAILABLE':
      return `Your order is currently ${order.status} and waiting for an available nearby rider.${etaPart}`;
    case 'OFFERS_EXPIRED':
      return `Your order is currently ${order.status}. Previous rider offers expired and we are finding another rider.${etaPart}`;
    case 'DELIVERY_TAKING_LONG':
      return `Your order is currently ${order.status}. Delivery is taking longer than usual.${etaPart}`;
    default:
      return `Your order is currently ${order.status}.${etaPart}`;
  }
}

export async function askSupport(
  db: DbClient,
  redis: Redis,
  env: Env,
  actor: ActorClaims,
  input: { orderId?: string; question: string },
  llmClient?: SupportLlmClient,
  nowMs: number = Date.now(),
): Promise<SupportAskResponse> {
  const orderRes = input.orderId
    ? actor.role === 'admin'
      ? await db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [input.orderId])
      : await db.query<OrderRow>(
          `SELECT * FROM orders WHERE id = $1 AND customer_id = $2`,
          [input.orderId, actor.id],
        )
    : actor.role === 'admin'
      ? await db.query<OrderRow>(`SELECT * FROM orders ORDER BY created_at DESC LIMIT 1`)
      : await db.query<OrderRow>(
          `SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [actor.id],
        );

  const order = orderRes.rows[0] ?? null;

  if (!order) {
    return {
      orderId: input.orderId ?? null,
      status: null,
      delayReason: null,
      answer: input.orderId
        ? 'Order not found for your account.'
        : 'You do not have any orders yet.',
      toolCalls: [],
      fallbackUsed: false,
    };
  }

  const delayInfo = await classifyDelayForOrder(db, order, nowMs);
  const riderLoc = await getOnlineRiderLocation(redis, order.rider_id, nowMs);
  const etaMinutes = computeEtaMinutes(order, riderLoc);
  const tools = createSupportToolRunner(db, redis, actor);

  let answer: string;
  let toolCalls: string[] = [];
  let fallbackUsed = false;

  if (llmClient && env.GEMINI_API_KEY) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Support LLM timed out')), env.GEMINI_TIMEOUT_MS);
      });
      const llmResult = await Promise.race([
        llmClient.ask({
          question: input.question,
          orderId: order.id,
          tools,
          timeoutMs: env.GEMINI_TIMEOUT_MS,
        }),
        timeoutPromise,
      ]);
      answer = llmResult.answer;
      toolCalls = llmResult.toolCalls;
    } catch {
      answer = buildTemplateAnswer(order, delayInfo.delayReason, etaMinutes);
      fallbackUsed = true;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } else {
    answer = buildTemplateAnswer(order, delayInfo.delayReason, etaMinutes);
    fallbackUsed = true;
  }

  await db.query(
    `INSERT INTO support_logs (order_id, actor_id, question, answer, delay_reason)
     VALUES ($1, $2, $3, $4, $5)`,
    [order.id, actor.id, input.question, answer, delayInfo.delayReason],
  );

  return {
    orderId: order.id,
    status: order.status,
    delayReason: delayInfo.delayReason,
    answer,
    toolCalls,
    fallbackUsed,
  };
}
