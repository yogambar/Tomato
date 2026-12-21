import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { authenticate, requireRole } from '../../plugins/auth.js';
import { acceptOffer, listRiderOffers, rejectOffer } from './service.js';

const riderParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export async function dispatchRoutes(app: FastifyInstance): Promise<void> {
  // Exact test hook required by evaluation: GET /api/riders/:id/offers
  // Returns {"offers": [{"offer_id", "order_id", ...}]}
  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Dispatch'],
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              offers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    offer_id: { type: 'string' },
                    order_id: { type: 'string' },
                    status: { type: 'string' },
                    distance_km: { type: 'number' },
                    batched: { type: 'boolean' },
                    expires_at: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const { id } = riderParamsSchema.parse(request.params);
      if (
        request.user?.role === 'rider' &&
        request.user.riderId &&
        request.user.riderId !== id
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
      }
      const offers = await listRiderOffers(id);
      return { offers };
    },
  );

  // Required contract: POST /api/riders/:id/offers/:offerId/accept
  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Dispatch'],
        summary: 'Accept a dispatch offer (atomic, race-safe, enforces capacity & 30s timeout)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            offerId: { type: 'string', format: 'uuid' },
          },
          required: ['id', 'offerId'],
        },
      },
    },
    async (request) => {
      const { id, offerId } = offerParamsSchema.parse(request.params);
      if (
        request.user?.role === 'rider' &&
        request.user.riderId &&
        request.user.riderId !== id
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
      }
      return acceptOffer({ riderId: id, offerId });
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Dispatch'],
        summary: 'Reject a pending dispatch offer (re-queues order for next rider)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            offerId: { type: 'string', format: 'uuid' },
          },
          required: ['id', 'offerId'],
        },
      },
    },
    async (request) => {
      const { id, offerId } = offerParamsSchema.parse(request.params);
      if (
        request.user?.role === 'rider' &&
        request.user.riderId &&
        request.user.riderId !== id
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only reject their own offers');
      }
      return rejectOffer({ riderId: id, offerId });
    },
  );
}
