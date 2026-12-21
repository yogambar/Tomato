import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { config } from './config.js';
import { AppError, formatError } from './errors.js';
import { logger } from './logger.js';
import { authRoutes } from './modules/auth/routes.js';
import { dispatchRoutes } from './modules/dispatch/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { locationRoutes } from './modules/locations/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { createRateLimiter } from './plugins/rateLimit.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    trustProxy: true,
    bodyLimit: 1024 * 1024, // 1 MB
  });

  // Preserve exact raw bytes of application/json payloads for webhook HMAC verification
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (request, body, done) => {
      const raw = typeof body === 'string' ? body : body.toString('utf8');
      request.rawBody = raw;
      if (!raw || raw.trim() === '') {
        return done(null, {});
      }
      try {
        done(null, JSON.parse(raw));
      } catch (err) {
        const parseError = new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON');
        done(parseError, undefined);
      }
    },
  );

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  // OpenAPI 3.0 documentation served at /docs
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description:
          'High-throughput order dispatch, rider location ingestion, live SSE tracking, payment webhooks, and grounded AI support backend.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      tags: [
        { name: 'Auth', description: 'Registration, login, and JWT identity' },
        { name: 'Orders', description: 'Idempotent order creation and state machine transitions' },
        { name: 'Payments', description: 'Signed payment webhook ingestion' },
        { name: 'Locations', description: 'High-frequency rider GPS ingestion via Redis GEO' },
        { name: 'Dispatch', description: 'Async rider offers, atomic accept/reject, batching' },
        { name: 'Tracking', description: 'Real-time Server-Sent Events stream with live ETA' },
        { name: 'AI Support', description: 'Grounded tool-calling support assistant' },
        { name: 'Ops', description: 'Health, readiness, surge pricing, delay classification, metrics' },
        { name: 'Eval Hooks', description: 'Env-flagged automated evaluation seeding hooks' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  // Global sliding-window rate limiter (high default; skips /health, /ready, /docs, /api/payments/webhook)
  const defaultLimiter = createRateLimiter({
    bucket: 'global',
    max: config.RATE_LIMIT_DEFAULT_MAX,
  });

  app.addHook('onRequest', async (request, reply) => {
    const urlPath = request.url.split('?')[0];
    if (
      urlPath === '/health' ||
      urlPath === '/ready' ||
      urlPath.startsWith('/docs') ||
      urlPath === '/api/payments/webhook' ||
      urlPath.endsWith('/location') ||
      urlPath.endsWith('/track')
    ) {
      return;
    }
    await defaultLimiter(request, reply);
  });

  // Consistent JSON error format across all routes
  app.setErrorHandler((err, request, reply) => {
    const requestId = request.id;

    if (err instanceof AppError) {
      return reply
        .code(err.statusCode)
        .send(formatError(err.code, err.message, requestId, err.details));
    }

    if (err instanceof ZodError) {
      return reply.code(400).send(
        formatError(
          'VALIDATION_ERROR',
          'Request validation failed',
          requestId,
          err.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        ),
      );
    }

    const fastifyErr = err as { statusCode?: number; validation?: unknown; message?: string };
    if (fastifyErr.validation) {
      return reply.code(400).send(
        formatError(
          'VALIDATION_ERROR',
          fastifyErr.message ?? 'Invalid request payload',
          requestId,
          fastifyErr.validation,
        ),
      );
    }

    const statusCode =
      typeof fastifyErr.statusCode === 'number' && fastifyErr.statusCode >= 400
        ? fastifyErr.statusCode
        : 500;

    if (statusCode >= 500) {
      logger.error({ err, requestId, url: request.url, method: request.method }, 'Unhandled error');
    }

    return reply
      .code(statusCode)
      .send(
        formatError(
          statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR',
          statusCode >= 500
            ? 'An unexpected internal error occurred'
            : (fastifyErr.message ?? 'Request error'),
          requestId,
        ),
      );
  });

  app.setNotFoundHandler((request, reply) => {
    return reply
      .code(404)
      .send(formatError('NOT_FOUND', `Route ${request.method} ${request.url} not found`, request.id));
  });

  // Friendly root endpoint for health/discovery in incognito browser
  app.get('/', async () => ({
    service: 'Tomato Live API',
    status: 'ok',
    docs: '/docs',
    openapi: '/docs/json',
    health: '/health',
    ready: '/ready',
    metrics: '/api/ops/metrics',
  }));

  // Register all modular routes
  await app.register(opsRoutes);
  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(locationRoutes);
  await app.register(dispatchRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(evalRoutes);

  return app;
}
