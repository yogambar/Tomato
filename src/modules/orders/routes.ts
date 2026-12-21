import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { authenticate, requireRole } from '../../plugins/auth.js';
import { ORDER_STATUSES } from './stateMachine.js';
import {
  createOrderIdempotent,
  getOrderById,
  getOrderTimeline,
  listOrdersForUser,
  transitionOrderStatus,
} from './service.js';

const itemSchema = z
  .object({
    name: z.string().min(1).max(200).default('Item'),
    quantity: z.number().int().positive().max(100).optional(),
    qty: z.number().int().positive().max(100).optional(),
    price: z.number().min(0).max(100000).default(0),
  })
  .transform((i) => ({
    name: i.name,
    quantity: i.quantity ?? i.qty ?? 1,
    price: i.price,
  }));

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  address: z.string().max(300).optional(),
});

const createOrderSchema = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z.array(itemSchema).min(1).default([{ name: 'Order Item', quantity: 1, price: 250 }]),
    dropoff: latLngSchema.optional(),
    delivery_location: latLngSchema.optional(),
    dropoff_lat: z.number().min(-90).max(90).optional(),
    dropoff_lng: z.number().min(-180).max(180).optional(),
    dropoff_address: z.string().max(300).optional(),
    pickup: latLngSchema.optional(),
    total: z.number().min(0).max(1_000_000).optional(),
  })
  .refine(
    (d) =>
      Boolean(
        d.dropoff ||
          d.delivery_location ||
          (d.dropoff_lat !== undefined && d.dropoff_lng !== undefined),
      ),
    {
      message: 'Provide dropoff {lat, lng}, delivery_location {lat, lng}, or dropoff_lat & dropoff_lng',
    },
  );

const statusBodySchema = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().max(300).optional(),
  delay_reason: z.string().max(300).optional(),
});

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export async function orderRoutes(app: FastifyInstance): Promise<void> {
  // Required contract: POST /api/orders with Idempotency-Key header
  app.post(
    '/api/orders',
    {
      preHandler: [authenticate, requireRole('customer', 'admin')],
      schema: {
        tags: ['Orders'],
        summary: 'Create an order idempotently using Idempotency-Key header',
        security: [{ bearerAuth: [] }],
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', description: 'Unique key for safe retries' },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string', format: 'uuid' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  quantity: { type: 'integer' },
                  qty: { type: 'integer' },
                  price: { type: 'number' },
                },
              },
            },
            dropoff: {
              type: 'object',
              properties: {
                lat: { type: 'number' },
                lng: { type: 'number' },
                address: { type: 'string' },
              },
            },
            total: { type: 'number' },
          },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKeyRaw = request.headers['idempotency-key'];
      const idempotencyKey =
        typeof idempotencyKeyRaw === 'string' ? idempotencyKeyRaw.trim() : '';

      if (!idempotencyKey) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Header Idempotency-Key is required when creating an order',
        );
      }

      const data = createOrderSchema.parse(request.body);
      const dropoff =
        data.dropoff ??
        data.delivery_location ?? {
          lat: data.dropoff_lat!,
          lng: data.dropoff_lng!,
          address: data.dropoff_address,
        };

      const { order, replayed } = await createOrderIdempotent({
        customerId: request.user!.sub,
        restaurantId: data.restaurant_id,
        items: data.items,
        dropoff,
        pickup: data.pickup ? { lat: data.pickup.lat, lng: data.pickup.lng } : undefined,
        explicitTotal: data.total,
        idempotencyKey,
      });

      if (replayed) {
        reply.header('X-Idempotent-Replay', 'true');
        return reply.code(200).send(order);
      }

      return reply.code(201).send(order);
    },
  );

  // Required contract: GET /api/orders/:id (includes id, status, total)
  app.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Fetch an order by ID',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
      },
    },
    async (request) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const order = await getOrderById(id);

      const user = request.user!;
      if (user.role === 'customer' && order.customer_id !== user.sub) {
        throw new AppError(403, 'FORBIDDEN', 'Customers can only view their own orders');
      }
      if (
        user.role === 'restaurant' &&
        user.restaurantId &&
        order.restaurant_id !== user.restaurantId
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Restaurants can only view their own orders');
      }
      if (
        user.role === 'rider' &&
        user.riderId &&
        order.assigned_rider_id &&
        order.assigned_rider_id !== user.riderId
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view assigned orders');
      }

      return order;
    },
  );

  app.get(
    '/api/orders',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'List orders visible to the authenticated user',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const orders = await listOrdersForUser(request.user!);
      return { orders, count: orders.length };
    },
  );

  app.get(
    '/api/orders/:id/timeline',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Fetch full order event audit timeline',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const order = await getOrderById(id);
      const user = request.user!;
      if (user.role === 'customer' && order.customer_id !== user.sub) {
        throw new AppError(403, 'FORBIDDEN', 'Not authorized to view this order timeline');
      }
      const events = await getOrderTimeline(id);
      return { order_id: id, events };
    },
  );

  // Required contract: POST /api/orders/:id/status
  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition an order through the state machine',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: [...ORDER_STATUSES] },
            reason: { type: 'string' },
            delay_reason: { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const body = statusBodySchema.parse(request.body);
      return transitionOrderStatus({
        orderId: id,
        targetStatus: body.status,
        actor: request.user!,
        reason: body.reason,
        delayReason: body.delay_reason,
      });
    },
  );
}
