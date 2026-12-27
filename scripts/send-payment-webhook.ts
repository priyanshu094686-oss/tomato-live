import crypto from 'node:crypto';
import 'dotenv/config';

const url = process.env.WEBHOOK_URL ?? 'http://localhost:3000/api/payments/webhook';
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_dev_secret';
const orderId = process.argv[2] ?? '11111111-1111-4111-8111-111111111111';
const amount = Number(process.argv[3] ?? 500);
const eventId = process.argv[4] ?? `evt_${crypto.randomUUID()}`;

const rawBody = JSON.stringify({ eventId, orderId, amount });
const timestamp = Math.floor(Date.now() / 1000);
const signature = crypto
  .createHmac('sha256', secret)
  .update(`${timestamp}.${rawBody}`)
  .digest('hex');

const header = `t=${timestamp},v1=${signature}`;

const res = await fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-signature': header,
  },
  body: rawBody,
});

console.log('Status:', res.status);
console.log('Body:', await res.text());
