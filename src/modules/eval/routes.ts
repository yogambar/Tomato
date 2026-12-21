import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { withTransaction } from '../../db/pool.js';
import { AppError } from '../../errors.js';
import { signAccessToken } from '../../lib/jwt.js';
import { createRateLimiter } from '../../plugins/rateLimit.js';
import { seedRiderOnlineLocation } from '../locations/service.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

function jitterCoord(base: number, maxOffsetDeg = 0.008): number {
  return Number((base + (Math.random() * 2 - 1) * maxOffsetDeg).toFixed(6));
}

export async function evalRoutes(app: FastifyInstance): Promise<void> {
  if (!config.ENABLE_EVAL_HOOKS) {
    return;
  }

  const evalLimiter = createRateLimiter({
    bucket: 'eval_actors',
    max: config.RATE_LIMIT_EVAL_MAX,
  });

  // Exact test hook required by automated evaluation:
  // POST /api/eval/actors with {"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}
  // returns {"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}
  app.post(
    '/api/eval/actors',
    {
      preHandler: [evalLimiter],
      schema: {
        tags: ['Eval Hooks'],
        summary: 'Seed riders, restaurants, and customers with JWTs near coordinates (env-flagged)',
        body: {
          type: 'object',
          required: ['near'],
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 500 },
            restaurants: { type: 'integer', minimum: 0, maximum: 200 },
            customers: { type: 'integer', minimum: 0, maximum: 500 },
            near: {
              type: 'object',
              required: ['lat', 'lng'],
              properties: {
                lat: { type: 'number' },
                lng: { type: 'number' },
              },
            },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!config.ENABLE_EVAL_HOOKS) {
        throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled');
      }

      const data = evalActorsSchema.parse(request.body);
      const runTag = crypto.randomBytes(4).toString('hex');

      const created = await withTransaction(async (client) => {
        const riders: Array<{ id: string; userId: string; capacity: number; lat: number; lng: number }> = [];
        const restaurants: Array<{ id: string; userId: string; lat: number; lng: number }> = [];
        const customers: Array<{ id: string }> = [];

        for (let i = 0; i < data.riders; i += 1) {
          const lat = jitterCoord(data.near.lat, 0.006);
          const lng = jitterCoord(data.near.lng, 0.006);
          const name = `Eval Rider ${runTag}-${i + 1}`;
          const email = `eval-rider-${runTag}-${i + 1}@tomato.local`;

          const uRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, role, name) VALUES ($1, 'rider', $2) RETURNING id`,
            [email, name],
          );
          const rRes = await client.query<{ id: string; capacity: number }>(
            `INSERT INTO riders (user_id, name, capacity, active_orders, status, last_lat, last_lng, last_seen_at)
             VALUES ($1, $2, $3, 0, 'ONLINE', $4, $5, NOW())
             RETURNING id, capacity`,
            [uRes.rows[0].id, name, data.rider_capacity, lat, lng],
          );
          riders.push({
            id: rRes.rows[0].id,
            userId: uRes.rows[0].id,
            capacity: rRes.rows[0].capacity,
            lat,
            lng,
          });
        }

        for (let i = 0; i < data.restaurants; i += 1) {
          const lat = jitterCoord(data.near.lat, 0.004);
          const lng = jitterCoord(data.near.lng, 0.004);
          const name = `Eval Restaurant ${runTag}-${i + 1}`;
          const email = `eval-rest-${runTag}-${i + 1}@tomato.local`;

          const uRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, role, name) VALUES ($1, 'restaurant', $2) RETURNING id`,
            [email, name],
          );
          const restRes = await client.query<{ id: string }>(
            `INSERT INTO restaurants (owner_user_id, name, lat, lng, avg_prep_minutes, is_open)
             VALUES ($1, $2, $3, $4, 10, TRUE)
             RETURNING id`,
            [uRes.rows[0].id, name, lat, lng],
          );
          restaurants.push({
            id: restRes.rows[0].id,
            userId: uRes.rows[0].id,
            lat,
            lng,
          });
        }

        for (let i = 0; i < data.customers; i += 1) {
          const name = `Eval Customer ${runTag}-${i + 1}`;
          const email = `eval-cust-${runTag}-${i + 1}@tomato.local`;
          const uRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, role, name) VALUES ($1, 'customer', $2) RETURNING id`,
            [email, name],
          );
          customers.push({ id: uRes.rows[0].id });
        }

        return { riders, restaurants, customers };
      });

      // Seed riders into Redis GEO & heartbeat set so they are immediately discoverable
      const nowMs = Date.now();
      await Promise.all(
        created.riders.map((r) => seedRiderOnlineLocation(r.id, r.lat, r.lng, nowMs)),
      );

      const [ridersOut, restaurantsOut, customersOut] = await Promise.all([
        Promise.all(
          created.riders.map(async (r) => ({
            id: r.id,
            token: await signAccessToken({ sub: r.userId, role: 'rider', riderId: r.id }),
            capacity: r.capacity,
          })),
        ),
        Promise.all(
          created.restaurants.map(async (r) => ({
            id: r.id,
            token: await signAccessToken({ sub: r.userId, role: 'restaurant', restaurantId: r.id }),
          })),
        ),
        Promise.all(
          created.customers.map(async (c) => ({
            id: c.id,
            token: await signAccessToken({ sub: c.id, role: 'customer' }),
          })),
        ),
      ]);

      return reply.code(201).send({
        riders: ridersOut,
        restaurants: restaurantsOut,
        customers: customersOut,
      });
    },
  );
}
