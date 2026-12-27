# Tomato Live

Food delivery and live dispatch backend built with **Node.js, TypeScript, Fastify, PostgreSQL, Redis, BullMQ, Zod, Vitest, and Docker Compose**.

---

## Setup & Running

### 1. Start PostgreSQL and Redis
```bash
cp .env.example .env
docker compose up -d --wait
```

### 2. Install, Migrate, Build & Run
```bash
npm install
npm run migrate
npm run build
npm run start:all   # Runs migrations, API server (port 3000), and BullMQ dispatch workers
```
Or run API and worker separately in development:
```bash
npm run dev
npm run worker
```

### 3. Docker Build & Run
```bash
docker build -t tomato-live .
docker run --rm -p 3000:3000 --env-file .env tomato-live
```
The container entrypoint (`node dist/start.js`) runs PostgreSQL migrations, starts the Fastify HTTP API, and starts the BullMQ dispatch workers + 5-second sweeper.

### 4. Deploy on Railway
1. In [Railway](https://railway.app), click **New Project -> Deploy from GitHub repo** and select `priyanshu094686-oss/tomato-live`.
2. Add a **Redis** service (**+ New -> Database -> Add Redis**). (You can also add Railway PostgreSQL or use your Supabase `DATABASE_URL`.)
3. In the `tomato-live` service **Variables** tab, set:
   - `DATABASE_URL`: your Supabase Session Pooler URI (or `${{Postgres.DATABASE_URL}}`)
   - `REDIS_URL`: `${{Redis.REDIS_URL}}`
   - `JWT_SECRET`: a strong random string
   - `PAYMENT_WEBHOOK_SECRET`: a strong webhook secret
   - `ENABLE_EVAL`: `false` (or `true` for testing `/api/eval/actors`)
   - `GEMINI_API_KEY` *(optional)* and `GEMINI_MODEL=gemini-3.5-flash-lite`
4. Railway uses `railway.toml` + `Dockerfile`, runs migrations on startup, checks `/health`, and exposes `/docs`.

---

## Environment Variables (`.env.example`)
| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | HTTP bind host |
| `NODE_ENV` | `development` | `development`, `test`, or `production` |
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5432/tomato_live` | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string |
| `JWT_SECRET` | `dev-super-secret-change-me` | HMAC secret for actor JWTs |
| `JWT_EXPIRES_IN` | `24h` | JWT expiration |
| `ENABLE_EVAL` | `true` (`false` in prod) | Enables `/api/eval/*` endpoints |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_dev_secret` | HMAC-SHA256 secret for `X-Signature` |
| `GEMINI_API_KEY` | *(empty)* | Google Gemini API key for `/api/support/ask` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model ID |
| `GEMINI_TIMEOUT_MS` | `15000` | Timeout before falling back to DB template answer |

*(Never commit `.env` — `.env.example` contains no real secrets.)*

---

## API List
OpenAPI / Swagger UI is served at `GET /docs`. All errors follow `{"error":{"code","message"}}`.

| Method & Path | Auth / Role | Purpose |
|---|---|---|
| `GET /health` | Public | Health check |
| `GET /docs` | Public | OpenAPI UI |
| `POST /api/eval/actors` | Public (`ENABLE_EVAL=true`) | Create actor & mint JWT |
| `POST /api/eval/menu-items` | Public (`ENABLE_EVAL=true`) | Create server-priced menu item |
| `POST /api/orders` | `customer` | Idempotent order creation (`Idempotency-Key` header) |
| `GET /api/orders/:id` | Owner / `admin` | Get order details |
| `POST /api/orders/:id/status` | Owner / `admin` | State machine transition (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, `CANCELLED`) |
| `POST /api/payments/webhook` | `X-Signature` HMAC | Verify raw body & 5m window, record `event_id`, mark `PAID` |
| `POST /api/riders/:id/location` | `rider` (self) | Update Redis GEO + last-seen ZSET |
| `GET /api/riders/:id/offers` | `rider` (self) | List pending non-expired offers (`{"offers":[{"offer_id","order_id"}]}`) |
| `POST /api/riders/:id/offers/:offerId/accept` | `rider` (self) | Accept pending offer (`409` if expired/already taken) |
| `GET /api/orders/:id/track` | `customer` (owner) / `admin` | Live SSE stream (`status`, `riderLocation`, `etaMinutes`) |
| `POST /api/support/ask` | `customer` / `admin` | Gemini tool-calling support + DB fallback (`orderId` optional) |
| `GET /api/ops/delays` | `admin` | Deterministic delay classification for active orders |

---

## Testing Live Order Tracking (SSE) with `curl`
```bash
curl -N \
  -H "Authorization: Bearer <CUSTOMER_OR_ADMIN_JWT>" \
  -H "Accept: text/event-stream" \
  http://localhost:3000/api/orders/<ORDER_ID>/track
```
You immediately receive an `order_update` event with the current `status`, `riderLocation`, and `etaMinutes`, followed by live events on every status change, rider assignment, and rider location ping, plus `: heartbeat` comments every 15 seconds. The stream closes automatically after `DELIVERED` or `CANCELLED`.

---

## Safety & Scaling Design

### How Double Assignment Is Prevented
1. **Canonical Lock Order:** Every multi-table transaction acquires row locks in the order **`orders` -> `dispatch_offers` -> `riders`** to prevent deadlocks.
2. **One Pending Offer Per Order:** Enforced by the PostgreSQL partial unique index `uq_pending_offer_per_order ON dispatch_offers (order_id) WHERE status = 'PENDING'`.
3. **Atomic Capacity Reservation:** Capacity is reserved when creating an offer via `UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity`.
4. **Atomic Capacity Release:** Capacity is released **once** (`AND capacity_released = FALSE`) on offer expiry, order cancellation, or order delivery.

### Late Accept Handling
- Offer `expires_at` is set using the PostgreSQL clock (`clock_timestamp() + 30s`).
- `acceptOffer` updates `dispatch_offers` only `WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > clock_timestamp()`.
- `expireOffer` updates `dispatch_offers` only `WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`.
- Whichever transaction acquires the lock first wins; a late or repeated accept receives `409 OFFER_NOT_ACCEPTABLE` and never assigns the order twice.

### Location Write Scaling
- `POST /api/riders/:id/location` writes **only** to Redis (`GEOADD riders:geo` and `ZADD riders:last_seen` in one pipeline) with **zero PostgreSQL writes** per ping.
- At 100 riders (20 writes/sec), Redis load is negligible. At 10,000 riders (2,000 writes/sec), `GEOADD`/`ZADD` remain $O(\log N)$ on a 10k sorted set and `GEOSEARCH` scans only the local geohash cells within 5 km.

---

## Running Tests & Simulator
```bash
npm test                                    # Unit + real Postgres & Redis integration tests
BASE_URL=http://localhost:3000 npx tsx scripts/simulator.ts   # 300 orders, 100 riders
```

---

## Assumptions & Limitations
- **Currency & Totals:** `total_amount` is an integer in minor currency units, calculated strictly from server-side `menu_items` prices.
- **Webhook on Cancelled Order:** Payment webhooks for `CANCELLED` orders are recorded in `payment_events` for audit/replay protection, leave the order `CANCELLED`, and return `200` (`ignored: true, reason: "ORDER_CANCELLED"`).
- **Dispatch & ETA:** Search radius is `5 km`, offer TTL is `30 seconds`, retry delay when no rider is found is `5 seconds`, average rider speed is `25 km/h`, and pre-`READY` prep time is `10 minutes`. If rider location is unknown or the order is terminal, `etaMinutes` is `null`.
- **Single-Region Redis:** Rider GEO and Pub/Sub assume a single Redis instance/cluster; horizontal API scaling works out of the box via Redis Pub/Sub.
