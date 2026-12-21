import type { FastifyInstance } from 'fastify';
import { checkPostgresHealth, pool } from '../../db/pool.js';
import { checkRedisHealth, redis, REDIS_KEYS } from '../../db/redis.js';
import { getCurrentSurge } from '../dispatch/surge.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export async function opsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/health',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Liveness health check',
      },
    },
    async () => ({
      status: 'ok',
      service: 'tomato-live',
      uptime_seconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    }),
  );

  app.get(
    '/ready',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Readiness check (PostgreSQL + Redis)',
      },
    },
    async (_request, reply) => {
      const [pgOk, redisOk] = await Promise.all([checkPostgresHealth(), checkRedisHealth()]);
      const ready = pgOk && redisOk;
      return reply.code(ready ? 200 : 503).send({
        status: ready ? 'ready' : 'degraded',
        dependencies: {
          postgres: pgOk ? 'up' : 'down',
          redis: redisOk ? 'up' : 'down',
        },
      });
    },
  );

  app.get(
    '/api/ops/surge',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Current surge multiplier derived from live demand/supply ratio (Bonus)',
      },
    },
    async () => getCurrentSurge(),
  );

  app.get(
    '/api/ops/metrics',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Dispatch latency, queue depth, order counts, and integrity counters',
      },
    },
    async () => {
      const [orderCounts, queueLen, rawLatencies, doubleCheck, capacityCheck, surge] =
        await Promise.all([
          pool.query<{ status: string; cnt: string }>(
            'SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status',
          ),
          redis.xlen(REDIS_KEYS.dispatchStream).catch(() => 0),
          redis.lrange(REDIS_KEYS.metricsDispatchLatency, 0, 999).catch(() => [] as string[]),
          pool.query<{ cnt: string }>(
            `SELECT COUNT(*) AS cnt FROM (
               SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED'
               GROUP BY order_id HAVING COUNT(*) > 1
             ) t`,
          ),
          pool.query<{ cnt: string }>(
            'SELECT COUNT(*) AS cnt FROM riders WHERE active_orders > capacity',
          ),
          getCurrentSurge(),
        ]);

      const latencies = rawLatencies
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n))
        .sort((a, b) => a - b);

      const byStatus: Record<string, number> = {};
      for (const row of orderCounts.rows) {
        byStatus[row.status] = Number(row.cnt);
      }

      return {
        orders_by_status: byStatus,
        dispatch_queue_length: queueLen,
        dispatch_latency_ms: {
          samples: latencies.length,
          p50: percentile(latencies, 50),
          p95: percentile(latencies, 95),
          p99: percentile(latencies, 99),
        },
        integrity: {
          double_assigned_orders: Number(doubleCheck.rows[0]?.cnt ?? 0),
          capacity_violations: Number(capacityCheck.rows[0]?.cnt ?? 0),
        },
        surge,
      };
    },
  );
}
