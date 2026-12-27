# Tomato Live

Food delivery and live dispatch backend built with Node.js, TypeScript, Fastify, PostgreSQL, Redis, and BullMQ.

## Testing Live Order Tracking (SSE) with `curl`

1. Obtain a customer (or admin) JWT (e.g., via `POST /api/eval/actors` when `ENABLE_EVAL=true`) and create an order.
2. Subscribe to the SSE stream using `curl -N` (disable buffering):

```bash
curl -N \
  -H "Authorization: Bearer <CUSTOMER_OR_ADMIN_JWT>" \
  -H "Accept: text/event-stream" \
  http://localhost:3000/api/orders/<ORDER_ID>/track
```

You will immediately receive an `order_update` event with the current `status`, `riderLocation`, and `etaMinutes` (or `null` if unknown), followed by live events on every status change, rider assignment, and rider location ping, plus `: heartbeat` comments every 15 seconds. The stream closes automatically once the order reaches `DELIVERED` or `CANCELLED`.

## Assumptions
- **Currency & Totals:** `total_amount` is stored as an integer in minor currency units and computed strictly from server-side `menu_items` prices.
- **Webhook on Cancelled Order:** If a valid payment webhook arrives for an already-`CANCELLED` order, the `event_id` is recorded in `payment_events`, the order remains `CANCELLED`, and `200` (`ignored: true, reason: "ORDER_CANCELLED"`) is returned so the payment provider stops retrying.
- **Dispatch Parameters:** Search radius is `5 km`, offer TTL is `30 seconds`, and retry delay when no rider is available is `5 seconds`.
- **ETA Calculation:** Average rider speed is `25 km/h` (Haversine distance). Before `PICKED_UP`, ETA is `(rider -> restaurant) + (10 min prep if status is PLACED or ACCEPTED) + (restaurant -> customer)`. After `PICKED_UP`, ETA is `(rider -> customer)`. If rider location is unknown or the order is `DELIVERED`/`CANCELLED`, `etaMinutes` is `null`.
- **Webhook Signature Header:** `X-Signature` uses `t=<unix_seconds>,v1=<hex_hmac_sha256>` over `"<t>.<raw_body>"`.
