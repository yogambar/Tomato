import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import { pool } from '../src/db/pool.js';
import { redis, REDIS_KEYS } from '../src/db/redis.js';
import { dispatchWorker } from '../src/modules/dispatch/worker.js';
import { trackingHub } from '../src/modules/tracking/hub.js';

export interface TestContext {
  app: FastifyInstance;
}

export async function createTestApp(): Promise<FastifyInstance> {
  await runMigrations();
  trackingHub.init();
  const app = await buildApp();
  await app.ready();
  return app;
}

export async function resetState(): Promise<void> {
  await pool.query(
    `TRUNCATE TABLE
       order_events,
       dispatch_offers,
       payment_events,
       idempotency_keys,
       rider_location_history,
       orders,
       riders,
       restaurants,
       users
     RESTART IDENTITY CASCADE`,
  );
  await redis.flushdb();
  await redis
    .xgroup('CREATE', REDIS_KEYS.dispatchStream, REDIS_KEYS.dispatchGroup, '0', 'MKSTREAM')
    .catch(() => undefined);
}

export async function teardownTestApp(app?: FastifyInstance): Promise<void> {
  await dispatchWorker.stop().catch(() => undefined);
  await app?.close().catch(() => undefined);
}

export async function seedEvalActors(
  app: FastifyInstance,
  opts: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    near?: { lat: number; lng: number };
    rider_capacity?: number;
  } = {},
) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: {
      riders: opts.riders ?? 2,
      restaurants: opts.restaurants ?? 1,
      customers: opts.customers ?? 1,
      near: opts.near ?? { lat: 12.9716, lng: 77.5946 },
      rider_capacity: opts.rider_capacity ?? 2,
    },
  });
  if (res.statusCode !== 201) {
    throw new Error(`seedEvalActors failed: ${res.statusCode} ${res.body}`);
  }
  return res.json() as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
}

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 8000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

export async function clearRedisStream(): Promise<void> {
  await redis.del(REDIS_KEYS.dispatchStream, REDIS_KEYS.dispatchTimers);
}
