import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { AppError } from '../../errors.js';
import { authenticate, requireRole } from '../../plugins/auth.js';
import { getOrderById } from '../orders/service.js';
import { askSupportAgent } from './agent.js';
import { toolClassifyDelayReason } from './tools.js';

const askBodySchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(500),
});

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  // Required contract: POST /api/support/ask
  app.post(
    '/api/support/ask',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['AI Support'],
        summary: 'Ask grounded questions about an order using real tool calls (never invents a status)',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          required: ['order_id', 'question'],
          properties: {
            order_id: { type: 'string', format: 'uuid' },
            question: { type: 'string', description: 'e.g. Where is my order and why is it late?' },
          },
        },
      },
    },
    async (request) => {
      const body = askBodySchema.parse(request.body);
      const order = await getOrderById(body.order_id);

      // Access control: customer can only ask about their own order
      const user = request.user!;
      if (user.role === 'customer' && order.customer_id !== user.sub) {
        throw new AppError(403, 'FORBIDDEN', 'Customers can only query support for their own orders');
      }
      if (
        user.role === 'restaurant' &&
        user.restaurantId &&
        order.restaurant_id !== user.restaurantId
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Restaurants can only query support for their own orders');
      }

      return askSupportAgent({
        orderId: body.order_id,
        question: body.question,
      });
    },
  );

  // Ops endpoint: classify delay reasons across active/recent orders
  app.get(
    '/api/ops/delays',
    {
      preHandler: [authenticate, requireRole('admin', 'restaurant')],
      schema: {
        tags: ['Ops'],
        summary: 'Classify delay reasons across recent orders for operations',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const res = await pool.query<{ id: string }>(
        `SELECT id FROM orders
         WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')
         ORDER BY created_at ASC
         LIMIT 100`,
      );

      const classifications = await Promise.all(
        res.rows.map(async (row) => ({
          order_id: row.id,
          ...(await toolClassifyDelayReason(row.id)),
        })),
      );

      const breakdown: Record<string, number> = {};
      for (const c of classifications) {
        breakdown[c.category] = (breakdown[c.category] ?? 0) + 1;
      }

      return {
        total_inspected: classifications.length,
        late_count: classifications.filter((c) => c.is_late).length,
        breakdown,
        orders: classifications,
      };
    },
  );
}
