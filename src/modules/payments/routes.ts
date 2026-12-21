import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTransaction } from '../../db/pool.js';
import { AppError } from '../../errors.js';
import { trackingHub } from '../tracking/hub.js';
import { verifyWebhookSignature } from './signature.js';

const webhookPayloadSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().min(0).optional(),
  }),
});

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  // Exact test hook contract:
  // POST /api/payments/webhook
  // body: {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}
  // header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Signed payment provider webhook (HMAC-SHA256 + replay protection + idempotent processing)',
        headers: {
          type: 'object',
          properties: {
            'x-signature': {
              type: 'string',
              description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
            },
          },
        },
        body: {
          type: 'object',
          required: ['id', 'type', 'data'],
          properties: {
            id: { type: 'string' },
            type: { type: 'string', description: 'e.g. payment.succeeded' },
            data: {
              type: 'object',
              required: ['order_id'],
              properties: {
                order_id: { type: 'string', format: 'uuid' },
                amount: { type: 'number' },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const rawBody = (request as { rawBody?: string }).rawBody ?? JSON.stringify(request.body ?? {});
      const sigHeader = request.headers['x-signature'];
      const headerValue = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

      const check = verifyWebhookSignature(rawBody, headerValue);
      if (!check.valid) {
        throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature verification failed', {
          reason: check.reason,
        });
      }

      const event = webhookPayloadSchema.parse(request.body);

      const outcome = await withTransaction(async (client) => {
        // Idempotent event deduplication using primary key event_id
        const claim = await client.query<{ event_id: string }>(
          `INSERT INTO payment_events (event_id, event_type, order_id, amount, payload, signature_timestamp, status)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'PROCESSED')
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [
            event.id,
            event.type,
            event.data.order_id,
            event.data.amount ?? null,
            rawBody,
            check.timestamp ?? Math.floor(Date.now() / 1000),
          ],
        );

        if (!claim.rowCount) {
          return {
            duplicate: true as const,
            order_id: event.data.order_id,
            event_id: event.id,
          };
        }

        const orderRes = await client.query<{
          id: string;
          status: string;
          payment_status: string;
          total: string;
        }>('SELECT id, status, payment_status, total FROM orders WHERE id = $1 FOR UPDATE', [
          event.data.order_id,
        ]);
        const order = orderRes.rows[0];
        if (!order) {
          await client.query(
            `UPDATE payment_events SET status = 'FAILED' WHERE event_id = $1`,
            [event.id],
          );
          throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${event.data.order_id} not found`);
        }

        if (event.type === 'payment.succeeded') {
          const expectedTotal = Number(order.total);
          if (
            event.data.amount !== undefined &&
            Math.abs(event.data.amount - expectedTotal) > 0.01
          ) {
            await client.query(
              `UPDATE payment_events SET status = 'FAILED' WHERE event_id = $1`,
              [event.id],
            );
            throw new AppError(422, 'PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match order total', {
              expected: expectedTotal,
              received: event.data.amount,
            });
          }

          await client.query(
            `UPDATE orders
             SET payment_status = 'PAID',
                 paid_at = COALESCE(paid_at, clock_timestamp()),
                 updated_at = clock_timestamp()
             WHERE id = $1`,
            [order.id],
          );

          await client.query(
            `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_role, note, metadata)
             VALUES ($1, 'PAYMENT_SUCCEEDED', $2, $2, 'payment_provider', 'Verified payment webhook received; order unlocked for acceptance', $3::jsonb)`,
            [
              order.id,
              order.status,
              JSON.stringify({ event_id: event.id, amount: event.data.amount ?? expectedTotal }),
            ],
          );

          return {
            duplicate: false as const,
            order_id: order.id,
            event_id: event.id,
            payment_status: 'PAID' as const,
            order_status: order.status,
          };
        }

        if (event.type === 'payment.failed') {
          await client.query(
            `UPDATE orders
             SET payment_status = CASE WHEN payment_status = 'PAID' THEN payment_status ELSE 'FAILED' END,
                 updated_at = clock_timestamp()
             WHERE id = $1`,
            [order.id],
          );
          await client.query(
            `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_role, note, metadata)
             VALUES ($1, 'PAYMENT_FAILED', $2, $2, 'payment_provider', 'Payment failed webhook received', $3::jsonb)`,
            [order.id, order.status, JSON.stringify({ event_id: event.id })],
          );
          return {
            duplicate: false as const,
            order_id: order.id,
            event_id: event.id,
            payment_status: order.payment_status === 'PAID' ? 'PAID' : 'FAILED',
            order_status: order.status,
          };
        }

        await client.query(
          `UPDATE payment_events SET status = 'IGNORED' WHERE event_id = $1`,
          [event.id],
        );
        return {
          duplicate: false as const,
          ignored: true as const,
          order_id: order.id,
          event_id: event.id,
        };
      });

      if (!outcome.duplicate && !('ignored' in outcome)) {
        await trackingHub.publish(outcome.order_id, 'order.payment', {
          event_id: outcome.event_id,
          payment_status: outcome.payment_status,
          order_status: outcome.order_status,
        });
      }

      return reply.code(200).send({
        received: true,
        ...outcome,
      });
    },
  );
}
