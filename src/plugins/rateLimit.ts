import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { redis, REDIS_KEYS } from '../db/redis.js';
import { AppError } from '../errors.js';
import { verifyAccessToken } from '../lib/jwt.js';
import { extractBearerToken } from './auth.js';

interface RateLimitOptions {
  bucket: string;
  max: number;
  windowSeconds?: number;
  keyFn?: (request: FastifyRequest) => string;
}

// Atomic sliding-window counter in Redis using a Lua script
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local max_req = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local current = redis.call('ZCARD', key)
if current >= max_req then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry_after = 1
  if #oldest >= 2 then
    retry_after = math.max(1, math.ceil((tonumber(oldest[2]) + window - now) / 1000))
  end
  return {0, current, retry_after}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return {1, current + 1, 0}
`;

export function createRateLimiter(options: RateLimitOptions) {
  const windowSeconds = options.windowSeconds ?? config.RATE_LIMIT_WINDOW_SECONDS;
  const windowMs = windowSeconds * 1000;

  return async function rateLimitHook(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    if (!config.RATE_LIMIT_ENABLED) return;
    let identity: string;
    if (options.keyFn) {
      identity = options.keyFn(request);
    } else if (request.user?.sub) {
      identity = `user:${request.user.sub}`;
    } else {
      const token = extractBearerToken(request);
      if (token) {
        try {
          const payload = await verifyAccessToken(token);
          request.user = payload;
          identity = `user:${payload.sub}`;
        } catch {
          identity = `ip:${request.ip ?? 'unknown'}`;
        }
      } else {
        identity = `ip:${request.ip ?? 'unknown'}`;
      }
    }
    const key = REDIS_KEYS.rateLimit(options.bucket, identity);
    const now = Date.now();
    const member = `${now}-${Math.random().toString(36).slice(2, 10)}`;

    try {
      const result = (await redis.eval(
        SLIDING_WINDOW_LUA,
        1,
        key,
        String(now),
        String(windowMs),
        String(options.max),
        member,
      )) as [number, number, number];

      const [allowed, count, retryAfter] = result;
      reply.header('X-RateLimit-Limit', String(options.max));
      reply.header('X-RateLimit-Remaining', String(Math.max(0, options.max - count)));
      reply.header('X-RateLimit-Window', String(windowSeconds));

      if (allowed === 0) {
        reply.header('Retry-After', String(retryAfter));
        throw new AppError(
          429,
          'RATE_LIMIT_EXCEEDED',
          `Too many requests. Retry after ${retryAfter}s.`,
          { retryAfterSeconds: retryAfter, limit: options.max, windowSeconds },
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Fail-open if Redis briefly blips so legitimate traffic isn't dropped
    }
  };
}
