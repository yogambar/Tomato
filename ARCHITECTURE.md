# Tomato Live — Architecture

## 1. System Overview

```mermaid
flowchart LR
    C[Customer / Evaluator] -->|REST + Idempotency-Key| API[Fastify API Server]
    R[Restaurant] -->|Status Transitions| API
    D[Rider App] -->|5s GPS Pings / Accept Offer| API
    P[Payment Provider] -->|HMAC-SHA256 Webhook| API
    C -->|SSE GET /api/orders/:id/track| API

    API -->|ACID Transactions & Row Locks| PG[(PostgreSQL)]
    API -->|GEOADD / ZADD / Rate Limit| REDIS[(Redis)]
    API -->|XADD dispatch:queue| STREAM[Redis Streams]

    STREAM --> WORKER[Async Dispatch Worker]
    TIMERS[Redis ZSET dispatch:timers] --> WORKER
    WORKER -->|GEOSEARCH + Batching + Surge| REDIS
    WORKER -->|Create / Expire Offers| PG
    WORKER -->|PUBLISH order:events:id| PUBSUB[Redis Pub/Sub]
    PUBSUB --> API

    API -->|Tool Calls| AI[AI Support Engine]
    AI --> PG
    AI --> REDIS
```

## 2. Data Model (PostgreSQL)

```mermaid
erDiagram
    users ||--o{ restaurants : owns
    users ||--o{ riders : operates
    users ||--o{ orders : places
    restaurants ||--o{ orders : prepares
    riders ||--o{ orders : assigned_to
    orders ||--o{ dispatch_offers : offered_via
    riders ||--o{ dispatch_offers : receives
    orders ||--o{ order_events : logs
    orders ||--o{ payment_events : paid_by
    orders ||--o{ idempotency_keys : deduplicated_by
    riders ||--o{ rider_location_history : snapshots
```

### Critical Integrity Constraints
- `uniq_accepted_offer_per_order` — Partial unique index on `dispatch_offers(order_id) WHERE status = 'ACCEPTED'`. Guarantees at most **one** accepted offer per order at the database engine level.
- `uniq_pending_offer_per_order` — Partial unique index on `dispatch_offers(order_id) WHERE status = 'PENDING'`. Prevents duplicate parallel offers when multiple workers race.
- `rider_active_within_capacity` — `CHECK (active_orders <= capacity)` on `riders`. Hard-blocks over-assignment even if application code regresses.
- `payment_events(event_id)` — Primary key enforcing idempotent webhook processing.
- `idempotency_keys(scope, key)` — Composite primary key storing SHA-256 request body hash to distinguish safe retries from conflicting payload reuse.

## 3. Core Flows & Walkthrough Questions

### 3.1 How Double Assignment & Capacity Overflow Are Prevented

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Order API
    participant Q as Redis Stream
    participant W as Dispatch Worker
    participant DB as PostgreSQL
    participant RD as Rider

    R->>API: POST /api/orders/:id/status (READY)
    API->>DB: UPDATE orders SET status='READY' (commit)
    API->>Q: XADD dispatch:queue order_id
    API-->>R: 200 OK (no dispatch inside HTTP)

    Q->>W: XREADGROUP message
    W->>DB: SELECT nearest free / batch-compatible riders
    W->>DB: INSERT dispatch_offers (PENDING, expires_at=+30s)
    W->>Q: ZADD dispatch:timers expires_at offer:id

    RD->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>DB: BEGIN
    API->>DB: LOCK order -> rider -> offer (FOR UPDATE)
    API->>DB: Check expires_at > clock_timestamp()
    API->>DB: Check assigned_rider_id IS NULL & active_orders < capacity
    API->>DB: UPDATE order, offer=ACCEPTED, rider.active_orders+1
    API->>DB: COMMIT
    API-->>RD: 200 OK (assigned: true)
```

Defense-in-depth layers:
1. **Deterministic Lock Ordering (`orders → riders → dispatch_offers`)**: Prevents deadlocks under high concurrency.
2. **Conditional Atomic Updates**: `WHERE id = $2 AND assigned_rider_id IS NULL` and `WHERE id = $1 AND active_orders < capacity`.
3. **Database Engine Invariants**: Partial unique index `uniq_accepted_offer_per_order` and `CHECK (active_orders <= capacity)`.
4. **Automatic Serialization/Deadlock Retry**: `withTransaction()` retries transient `40001` / `40P01` errors cleanly.

### 3.2 What Happens When a Rider Accepts After the 30s Timeout?

1. Every offer stores an authoritative `expires_at = clock_timestamp() + interval '30 seconds'` in PostgreSQL **and** a timer entry in Redis ZSET `dispatch:timers`.
2. A background timer sweeper polls `dispatch:timers` every 1 second via `ZRANGEBYSCORE`, claims entries atomically with `ZREM`, marks overdue `PENDING` offers `EXPIRED`, excludes that rider in `dispatch:excluded:<orderId>`, and re-enqueues the order onto `dispatch:queue` for the next nearest rider.
3. **Boundary Race Protection**: If a rider calls `/accept` milliseconds after `expires_at` *before* the sweeper flips the row, `acceptOffer()` checks `(expires_at <= clock_timestamp())` inside the transaction. It lazily marks the offer `EXPIRED`, logs an `OFFER_EXPIRED` event, commits, re-queues the order for the next rider, and returns **`409 Conflict` (`OFFER_EXPIRED`)**.

### 3.3 How Location Writes Scale

At 50,000 orders/day (~1,000–3,000 active riders pinging every 5s ≈ 200–600 writes/sec, peaking at ~2,000/sec):
- **Hot Path (Redis only)**: Each ping executes **one pipelined round-trip**:
  - `GEOADD riders:geo lng lat riderId` — `O(log N)` geospatial index update
  - `ZADD riders:last_seen <unix_ms> riderId` — `O(log N)` heartbeat index
  - `HSET rider:loc:<id> ...` + `EXPIRE` — `O(1)` latest telemetry
- **No `KEYS *` Scans**: The offline sweeper queries `ZRANGEBYSCORE riders:last_seen -inf (now - 60000)` in `O(log N + M)` where `M` is only stale riders.
- **Write-Amplification Protection**: PostgreSQL location updates and `rider_location_history` inserts are throttled via `SET rider:pg_flush:<id> 1 EX 30 NX` (max 1 cold write per rider per 30s, cutting Postgres write load by ~6x).
- **Targeted Fan-Out**: Pub/Sub events only publish to `order:events:<orderId>` channels for orders currently assigned to that rider.
- **Horizontal Scaling Path**: Shard `riders:geo` by city/H3 hex cell, move HTTP ingestion behind a stateless API pool, and partition the Redis Stream or migrate to Kafka when exceeding 10k pings/sec.

## 4. Key Trade-offs

| Decision | Trade-off |
| --- | --- |
| **Single deployable with modular worker loop** | Easy to deploy and run on free/small PaaS instances; worker can be split into a separate process/container simply by toggling a flag when scaling horizontally. |
| **Sequential offer-and-timeout (1 pending offer per order)** | Avoids frustrating "offer vanished" races for riders and guarantees fairness; slightly higher worst-case latency if a rider ignores an offer (mitigated by 30s timeout and immediate reject re-queue). |
| **SSE instead of WebSockets** | Tracking is server-to-client unidirectional; SSE works over standard HTTP/2, auto-reconnects natively in browsers, traverses proxies cleanly, and pairs with Redis Pub/Sub for multi-instance fan-out. |
| **Payment webhook unlocks `ACCEPTED` rather than auto-accepting** | Keeps the restaurant in control of kitchen acceptance and matches the state machine contract (`PLACED → ACCEPTED → READY`), while strictly rejecting any attempt to accept an unpaid order. |
| **Deterministic tool-calling fallback in AI Support** | Uses Gemini/OpenAI function calling when an API key is supplied, and falls back seamlessly to the same real DB/Redis tools when no key is configured — guaranteeing zero invented statuses and reliable evaluation uptime. |
| **Redis Lua sliding-window rate limiter (fail-open)** | Accurate burst protection across instances; fails open during transient Redis blips so healthy API traffic is not dropped. |
