import crypto from 'node:crypto';
import { AppError } from '../../shared/errors.js';

const MAX_TIMESTAMP_DRIFT_SECONDS = 300; // 5 minutes

export interface ParsedSignature {
  timestamp: number;
  v1: string;
}

export function parseSignatureHeader(header: string | undefined): ParsedSignature {
  if (!header || header.trim().length === 0) {
    throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
  }

  const parts = header.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') tStr = val;
    if (key === 'v1') v1 = val;
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]{64}$/.test(v1)) {
    throw new AppError(401, 'MALFORMED_SIGNATURE', 'Malformed X-Signature header');
  }

  const timestamp = Number(tStr);
  if (!Number.isSafeInteger(timestamp)) {
    throw new AppError(401, 'MALFORMED_SIGNATURE', 'Invalid signature timestamp');
  }

  return { timestamp, v1: v1.toLowerCase() };
}

export function verifyWebhookSignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): void {
  const { timestamp, v1 } = parseSignatureHeader(header);

  if (Math.abs(nowSeconds - timestamp) > MAX_TIMESTAMP_DRIFT_SECONDS) {
    throw new AppError(
      401,
      'EXPIRED_SIGNATURE',
      'Webhook timestamp is older than 5 minutes or too far in the future',
    );
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();

  const actual = Buffer.from(v1, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');
  }
}

export function signWebhookPayload(
  rawBody: Buffer | string,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSeconds}.`)
    .update(buf)
    .digest('hex');
  return `t=${timestampSeconds},v1=${sig}`;
}
