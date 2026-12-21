import { Redis } from 'ioredis';
import { config } from '../config.js';
import { logger } from '../logger.js';

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:last_seen',
  riderLocation: (riderId: string) => `rider:loc:${riderId}`,
  riderActiveOrders: (riderId: string) => `rider:active_orders:${riderId}`,
  riderPgFlush: (riderId: string) => `rider:pg_flush:${riderId}`,
  dispatchStream: 'dispatch:queue',
  dispatchGroup: 'dispatch:workers',
  dispatchTimers: 'dispatch:timers',
  dispatchExcludedRiders: (orderId: string) => `dispatch:excluded:${orderId}`,
  dispatchAttempts: (orderId: string) => `dispatch:attempts:${orderId}`,
  orderEventsChannel: (orderId: string) => `order:events:${orderId}`,
  rateLimit: (bucket: string, id: string) => `ratelimit:${bucket}:${id}`,
  metricsDispatchLatency: 'metrics:dispatch_latency_ms',
} as const;

export function createRedisClient(name: string): Redis {
  const client = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    retryStrategy(times) {
      return Math.min(times * 100, 2000);
    },
  });

  client.on('error', (err) => {
    logger.error({ err, redisClient: name }, 'Redis client error');
  });

  return client;
}

export const redis = createRedisClient('main');
export const redisSub = createRedisClient('subscriber');
export const redisWorker = createRedisClient('worker');

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const res = await redis.ping();
    return res === 'PONG';
  } catch {
    return false;
  }
}

export async function closeRedis(): Promise<void> {
  await Promise.allSettled([redis.quit(), redisSub.quit(), redisWorker.quit()]);
}
