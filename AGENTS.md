# Tomato Live — Agent Instructions

## Overview
Backend assignment: **Tomato Live** (food delivery & live dispatch backend). No frontend.
`SPEC.md` is the source of truth for all API paths, headers, and JSON field names (where `SPEC.md` is absent or silent, choose a simple option, inform the user, and list it under **Assumptions** in `README.md`).

## Tech Stack
- **Runtime / Language:** Node.js, TypeScript
- **HTTP Framework:** Fastify
- **Database:** PostgreSQL
- **Cache / Geo / Queues:** Redis, BullMQ
- **Validation:** Zod
- **Testing:** Vitest
- **Infra:** Docker Compose
- **Architecture:** One deployable app with modules: `auth`, `orders`, `riders`, `dispatch`, `payments`, `tracking`, `support`, `eval`.

## Way of Working
1. Show a plan first (folder structure, DB schema, Redis keys, API list) and wait for approval.
2. Build **one phase at a time**.
3. After each phase:
   - Run the tests and show the results.
   - Explain the code in simple words.
   - Make a git commit.
   - Stop and wait until the user says `"continue"`.
4. **Never** claim something works unless you actually ran it and observed it passing.
5. **Never** commit `.env`.

## Phases
1. **Phase 1:** Setup, DB schema, JWT roles (`customer`, `restaurant`, `rider`, `admin`), Zod validation, unified error format `{"error":{"code","message"}}`, OpenAPI at `/docs`, `POST /api/eval/actors` (enabled only when `ENABLE_EVAL=true`).
2. **Phase 2:** Orders: `POST /api/orders` with `Idempotency-Key` (unique per customer; same key returns the same order), `GET /api/orders/:id`, state machine `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus `CANCELLED`. Users can only touch their own orders.
3. **Phase 3:** `POST /api/payments/webhook`: verify `X-Signature` (HMAC-SHA256 of `"<t>.<raw body>"`) with timing-safe compare, reject timestamps older than 5 minutes, ignore replayed event IDs, check amount equals order total. Restaurant can move to `ACCEPTED` only after payment.
4. **Phase 4:** `POST /api/riders/:id/location` every 5 seconds: Redis GEO plus a last-seen sorted set. Riders silent for 60 seconds are offline.
5. **Phase 5:** Dispatch in a worker only: when `READY`, offer to the nearest online rider within 5 km who has free capacity. `GET /api/riders/:id/offers` and `POST /api/riders/:id/offers/:offerId/accept`. Offers expire in 30 seconds, then go to the next rider. If no rider is found, retry.
6. **Phase 6:** `GET /api/orders/:id/track` using SSE: send status, rider location, and ETA (`distance / average speed`) on every change.
7. **Phase 7:** `POST /api/support/ask`: an LLM with tool calls that read real order data. Users can only ask about their own orders. Never invent a status. Classify delay reasons for ops. API key comes from env.
8. **Phase 8:** Integration tests for dispatch races, simulator (200 orders, 100 moving riders; also test 300 orders in 2 minutes), `Dockerfile`, deployment steps, `README.md`.

## Dispatch Safety Rules
- Reserve rider capacity when the offer is created, using one conditional `UPDATE` (`load < capacity`) in a transaction.
- Allow only one pending offer per order (partial unique index).
- Accept succeeds only if the offer is still `PENDING` and not expired, otherwise return `409`.
- Release the reserved capacity exactly once on expiry, cancellation, or delivery.
- Recover offers and `READY` orders if the worker restarts.
