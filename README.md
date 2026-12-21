# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for high-throughput hyperlocal food delivery dispatch and real-time order tracking (designed for 50,000+ orders/day in a single city).

Built with **TypeScript, Node.js (Fastify 5), PostgreSQL, Redis (GEO + Streams + Pub/Sub + Sorted Sets), Zod, and OpenAPI/Swagger**.

## Feature Status

| Requirement | Status | Implementation |
| --- | --- | --- |
| **M1** Auth, roles, validation, consistent errors | Done | JWT (`customer`, `restaurant`, `rider`, `admin`), Zod schemas, unified `{ error: { code, message, details?, requestId } }` envelope |
| **M2** Order state machine & idempotency | Done | Strict transition matrix (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, role-gated `CANCELLED`), `Idempotency-Key` with SHA-256 payload mismatch detection |
| **M3** High-frequency rider locations & offline detection | Done | Pipelined Redis `GEOADD` + hash + `ZADD` heartbeat set; `ZRANGEBYSCORE` sweeper marks riders silent >60s offline |
| **M4** Async queue dispatch, 30s timeout, zero races | Done | Redis Streams consumer worker (never inside HTTP handler), expanding radius search, delayed Redis ZSET timeout sweeper, deadlock-free `FOR UPDATE` transactions + DB partial unique indexes |
| **M5** Real-time tracking & live ETA | Done | SSE endpoint `GET /api/orders/:id/track` powered by Redis Pub/Sub with Haversine × road-factor + observed-speed dynamic ETA |
| **M6** Signed payment webhooks | Done | Raw-body HMAC-SHA256 verification (`X-Signature: t=...,v1=...`), `timingSafeEqual`, ±300s replay rejection, idempotent `payment_events` table; gates `PLACED → ACCEPTED` on `payment_status = 'PAID'` |
| **M7** Grounded AI support & ops delay classification | Done | `POST /api/support/ask` with real DB/Redis tool calls (`get_order_status`, `get_order_timeline`, `get_rider_eta`, `classify_delay_reason`); supports Gemini/OpenAI function calling plus deterministic tool-calling engine fallback |
| **G1** Integration tests for dispatch races | Done | Vitest suite covering double-assignment races, parallel accepts, capacity enforcement, late acceptance after timeout, webhooks, offline sweep, SSE events, AI support |
| **G2** Load simulator (200 orders, 100 riders) | Done | `scripts/simulator.ts` |
| **Bonus 1** 2-order route batching | Done | Pickup proximity + two-stop detour ratio scoring in `src/modules/dispatch/batching.ts` |
| **Bonus 2** Surge-aware assignment | Done | Live demand/supply multiplier (`GET /api/ops/surge`) expands search radius and adapts batching priority |
| **Bonus 3** Sliding-window rate limiting | Done | Atomic Redis Lua script with `X-RateLimit-*` and `Retry-After` headers |

## Required API Contract & Test Hooks

OpenAPI 3.0 documentation is served at **`/docs`** (JSON spec at `/docs/json`).

| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `POST /api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST /api/auth/login` | Public | Obtain JWT access token |
| `GET /api/auth/me` | JWT | Inspect current identity |
| `POST /api/orders` | `customer`, `admin` | Create order (requires `Idempotency-Key` header) |
| `GET /api/orders/:id` | JWT | Get order (`id`, `status`, `total`, `payment_status`, `eta_minutes`, …) |
| `POST /api/orders/:id/status` | Role-gated JWT | Transition order state machine |
| `GET /api/orders/:id/track` | JWT (or `?token=`) | Real-time SSE tracking stream with live ETA |
| `GET /api/orders/:id/timeline` | JWT | Chronological audit log of events |
| `POST /api/payments/webhook` | `X-Signature` HMAC | Process signed `payment.succeeded` / `payment.failed` events |
| `POST /api/riders/:id/location` | `rider`, `admin` | Ingest 5s GPS ping into Redis GEO |
| `GET /api/riders/:id/location` | JWT | Read latest rider coordinates & online state |
| `GET /api/riders/nearby` | `admin`, `restaurant` | Query nearest online riders |
| `GET /api/riders/:id/offers` | `rider`, `admin` | **Test hook:** returns `{ offers: [{ offer_id, order_id, ... }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | `rider`, `admin` | Atomic offer acceptance (enforces capacity & 30s timeout) |
| `POST /api/riders/:id/offers/:offerId/reject` | `rider`, `admin` | Reject offer and immediately re-queue order |
| `POST /api/support/ask` | JWT | Grounded AI support answering from real tool calls |
| `GET /api/ops/delays` | `admin`, `restaurant` | Delay reason breakdown across active orders |
| `GET /api/ops/surge` | Public | Current demand/supply surge multiplier |
| `GET /api/ops/metrics` | Public | Dispatch latency percentiles, queue depth, integrity counters |
| `POST /api/eval/actors` | Env-flagged | **Test hook** (`ENABLE_EVAL_HOOKS=true`) |
| `GET /health` / `GET /ready` | Public | Liveness & PostgreSQL/Redis readiness checks |

### Exact Test Hook Formats

- **`POST /api/eval/actors`**
  ```json
  { "riders": 10, "restaurants": 2, "customers": 5, "near": { "lat": 12.9716, "lng": 77.5946 }, "rider_capacity": 2 }
  ```
  Returns:
  ```json
  {
    "riders": [{ "id": "...", "token": "...", "capacity": 2 }],
    "restaurants": [{ "id": "...", "token": "..." }],
    "customers": [{ "id": "...", "token": "..." }]
  }
  ```
- **`POST /api/payments/webhook`**
  Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
  Secret on deployment: `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
  Body:
  ```json
  { "id": "evt_123", "type": "payment.succeeded", "data": { "order_id": "...", "amount": 250 } }
  ```

## Local Setup

### Prerequisites
- Node.js >= 20
- PostgreSQL 15+
- Redis 7+ (or Docker Compose)

### Option A: Docker Compose
```bash
docker compose up --build
```

### Option B: Local Services
```bash
cp .env.example .env
# Edit DATABASE_URL and REDIS_URL if needed
npm install
npm run migrate
npm run dev
```

API runs on `http://localhost:3000`, Swagger UI at `http://localhost:3000/docs`.

## Test Logins & Seeding

You can create accounts via `POST /api/auth/register` or seed actors directly when `ENABLE_EVAL_HOOKS=true`:

```bash
curl -s -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders": 3, "restaurants": 1, "customers": 1, "near": {"lat": 12.9716, "lng": 77.5946}, "rider_capacity": 2}'
```

## Running Tests & Simulator

```bash
# Typecheck
npm run typecheck

# Integration & race-condition test suite (uses PostgreSQL + Redis)
npm test

# G2 load simulator (200 orders, 100 moving riders)
BASE_URL=http://localhost:3000 npm run simulate
```

### Verified Local Benchmark Results
- **Integration suite (`npm test`)**: 5/5 test files, 11/11 tests passed in `2.83s`.
- **Simulator (200 orders, 100 riders, cap 2)**: `200/200` assigned & delivered, `0` double assignments, `0` capacity violations, dispatch latency `p50=218ms`, `p95=273ms`.
- **Eval-scale run (300 orders, 100 riders, cap 2)**: `300/300` assigned & delivered, `0` double assignments, `0` capacity violations, dispatch latency `p50=307ms`, `p95=3809ms`, `p99=3819ms`.

## Environment Variables

See [`.env.example`](./.env.example) for the complete list. Key deployment variables:
- `DATABASE_URL` — PostgreSQL connection string
- `REDIS_URL` — Redis connection string
- `JWT_SECRET` — Strong random string (min 16 chars)
- `PAYMENT_WEBHOOK_SECRET` — `whsec_aiopen_r2_test`
- `ENABLE_EVAL_HOOKS` — `true`
- `AI_PROVIDER` — `auto` (uses Gemini if `GEMINI_API_KEY` set, OpenAI if `OPENAI_API_KEY` set, otherwise deterministic grounded tool-calling engine)

## AI Usage Log

- Used an AI coding assistant during initial scaffolding of TypeScript modules, Fastify route boilerplate, OpenAPI schemas, integration test cases, and Mermaid architecture diagrams.
- All concurrency invariants (lock ordering `orders → riders → dispatch_offers`, partial unique indexes, `clock_timestamp()` timeout checks), Redis GEO/ZSET pipelines, HMAC raw-body verification, and test expectations were verified directly against live PostgreSQL and Redis via Vitest and the simulator.
