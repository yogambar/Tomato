import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { estimateEtaMinutes } from '../../lib/geo.js';
import { authenticateAllowQueryToken } from '../../plugins/auth.js';
import { getRiderLocation } from '../locations/service.js';
import { getOrderById } from '../orders/service.js';
import { trackingHub, type TrackingEvent } from './hub.js';

const paramsSchema = z.object({
  id: z.string().uuid(),
});

function formatSse(event: TrackingEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export async function trackingRoutes(app: FastifyInstance): Promise<void> {
  // Required contract: GET /api/orders/:id/track (Server-Sent Events)
  app.get(
    '/api/orders/:id/track',
    {
      preHandler: [authenticateAllowQueryToken],
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to real-time order status, rider location, and ETA via SSE',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            token: { type: 'string', description: 'Optional JWT for EventSource clients' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params);
      const order = await getOrderById(id);

      const user = request.user!;
      if (user.role === 'customer' && order.customer_id !== user.sub) {
        throw new AppError(403, 'FORBIDDEN', 'Customers can only track their own orders');
      }
      if (
        user.role === 'restaurant' &&
        user.restaurantId &&
        order.restaurant_id !== user.restaurantId
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Restaurants can only track their own orders');
      }

      const riderLocation = order.assigned_rider_id
        ? await getRiderLocation(order.assigned_rider_id)
        : null;

      const currentEta = estimateEtaMinutes({
        status: order.status,
        pickup: order.pickup,
        dropoff: order.dropoff,
        riderLocation: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
        riderSpeedMps: riderLocation?.speed_mps,
        surgeMultiplier: order.surge_multiplier,
      });

      // Hijack response to keep SSE stream open cleanly in Fastify 5
      reply.hijack();
      const raw = reply.raw;

      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      raw.flushHeaders?.();

      // Send initial snapshot immediately upon subscription
      const snapshot: TrackingEvent = {
        type: 'snapshot',
        order_id: order.id,
        timestamp: new Date().toISOString(),
        data: {
          status: order.status,
          payment_status: order.payment_status,
          assigned_rider_id: order.assigned_rider_id,
          rider_location: riderLocation
            ? {
                lat: riderLocation.lat,
                lng: riderLocation.lng,
                heading: riderLocation.heading,
                speed_mps: riderLocation.speed_mps,
                online: riderLocation.online,
                updated_at: riderLocation.updated_at,
              }
            : null,
          eta_minutes: currentEta,
          is_batched: order.is_batched,
          pickup: order.pickup,
          dropoff: order.dropoff,
        },
      };
      raw.write(formatSse(snapshot));

      const unsubscribe = await trackingHub.subscribe(order.id, (event) => {
        if (!raw.writableEnded) {
          raw.write(formatSse(event));
        }
      });

      // Keep-alive heartbeat every 15s for proxies/load balancers
      const heartbeat = setInterval(() => {
        if (!raw.writableEnded) {
          raw.write(`: keep-alive ${Date.now()}\n\n`);
        }
      }, 15_000);
      heartbeat.unref();

      const cleanup = () => {
        clearInterval(heartbeat);
        void unsubscribe();
      };

      request.raw.on('close', cleanup);
      request.raw.on('error', cleanup);
    },
  );
}
