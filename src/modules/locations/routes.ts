import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { AppError } from '../../errors.js';
import { authenticate, requireRole } from '../../plugins/auth.js';
import { createRateLimiter } from '../../plugins/rateLimit.js';
import { findNearbyOnlineRiders, getRiderLocation, recordRiderLocation } from './service.js';

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_mps: z.number().min(0).max(60).optional(),
  timestamp: z.number().int().positive().optional(),
});

const riderIdSchema = z.object({
  id: z.string().uuid(),
});

const nearbyQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().positive().max(50).default(5),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export async function locationRoutes(app: FastifyInstance): Promise<void> {
  const pingLimiter = createRateLimiter({
    bucket: 'location_ping',
    max: config.RATE_LIMIT_LOCATION_MAX,
  });

  // Required contract: POST /api/riders/:id/location
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [authenticate, requireRole('rider', 'admin'), pingLimiter],
      schema: {
        tags: ['Locations'],
        summary: 'Ingest high-frequency rider GPS location ping (stored in Redis GEO)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
            heading: { type: 'number', minimum: 0, maximum: 360 },
            speed_mps: { type: 'number', minimum: 0, maximum: 60 },
          },
        },
      },
    },
    async (request) => {
      const { id } = riderIdSchema.parse(request.params);
      if (
        request.user?.role === 'rider' &&
        request.user.riderId &&
        request.user.riderId !== id
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
      }

      const body = locationBodySchema.parse(request.body);
      const snapshot = await recordRiderLocation({
        riderId: id,
        lat: body.lat,
        lng: body.lng,
        heading: body.heading,
        speed_mps: body.speed_mps,
        timestampMs: body.timestamp,
      });

      return snapshot;
    },
  );

  app.get(
    '/api/riders/:id/location',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Locations'],
        summary: 'Get latest location and online status for a rider',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = riderIdSchema.parse(request.params);
      const loc = await getRiderLocation(id);
      if (!loc) {
        throw new AppError(404, 'LOCATION_NOT_FOUND', `No location recorded for rider ${id}`);
      }
      return loc;
    },
  );

  app.get(
    '/api/riders/nearby',
    {
      preHandler: [authenticate, requireRole('admin', 'restaurant')],
      schema: {
        tags: ['Locations'],
        summary: 'Query nearest online riders within a radius',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const q = nearbyQuerySchema.parse(request.query);
      const riders = await findNearbyOnlineRiders(q.lat, q.lng, q.radius_km, q.limit);
      return { riders, count: riders.length };
    },
  );
}
