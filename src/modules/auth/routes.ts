import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, withTransaction } from '../../db/pool.js';
import { AppError } from '../../errors.js';
import { signAccessToken } from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { authenticate } from '../../plugins/auth.js';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  phone: z.string().max(30).optional(),
  restaurant: z
    .object({
      name: z.string().min(1).max(120),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      avg_prep_minutes: z.number().int().min(1).max(120).default(15),
    })
    .optional(),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a new user (customer, restaurant, rider, or admin)',
        body: {
          type: 'object',
          required: ['email', 'password', 'name'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 6 },
            name: { type: 'string' },
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
            phone: { type: 'string' },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
            restaurant: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                lat: { type: 'number' },
                lng: { type: 'number' },
                avg_prep_minutes: { type: 'integer' },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const data = registerSchema.parse(request.body);
      const passwordHash = await hashPassword(data.password);

      const created = await withTransaction(async (client) => {
        const existing = await client.query('SELECT id FROM users WHERE email = $1', [
          data.email.toLowerCase(),
        ]);
        if (existing.rowCount && existing.rowCount > 0) {
          throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
        }

        const userRes = await client.query<{
          id: string;
          email: string;
          role: 'customer' | 'restaurant' | 'rider' | 'admin';
          name: string;
        }>(
          `INSERT INTO users (email, password_hash, role, name, phone)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, email, role, name`,
          [data.email.toLowerCase(), passwordHash, data.role, data.name, data.phone ?? null],
        );
        const user = userRes.rows[0];

        let riderId: string | undefined;
        let restaurantId: string | undefined;

        if (user.role === 'rider') {
          const riderRes = await client.query<{ id: string }>(
            `INSERT INTO riders (user_id, name, capacity, status)
             VALUES ($1, $2, $3, 'OFFLINE')
             RETURNING id`,
            [user.id, user.name, data.rider_capacity],
          );
          riderId = riderRes.rows[0].id;
        } else if (user.role === 'restaurant' && data.restaurant) {
          const restRes = await client.query<{ id: string }>(
            `INSERT INTO restaurants (owner_user_id, name, lat, lng, avg_prep_minutes)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id`,
            [
              user.id,
              data.restaurant.name,
              data.restaurant.lat,
              data.restaurant.lng,
              data.restaurant.avg_prep_minutes,
            ],
          );
          restaurantId = restRes.rows[0].id;
        }

        return { user, riderId, restaurantId };
      });

      const token = await signAccessToken({
        sub: created.user.id,
        role: created.user.role,
        name: created.user.name,
        riderId: created.riderId,
        restaurantId: created.restaurantId,
      });

      return reply.code(201).send({
        user: {
          ...created.user,
          ...(created.riderId ? { rider_id: created.riderId } : {}),
          ...(created.restaurantId ? { restaurant_id: created.restaurantId } : {}),
        },
        token,
      });
    },
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Login and obtain a JWT access token',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const data = loginSchema.parse(request.body);
      const userRes = await pool.query<{
        id: string;
        email: string;
        password_hash: string | null;
        role: 'customer' | 'restaurant' | 'rider' | 'admin';
        name: string;
      }>('SELECT id, email, password_hash, role, name FROM users WHERE email = $1', [
        data.email.toLowerCase(),
      ]);

      const user = userRes.rows[0];
      if (!user || !user.password_hash) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const ok = await verifyPassword(data.password, user.password_hash);
      if (!ok) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      let riderId: string | undefined;
      let restaurantId: string | undefined;
      if (user.role === 'rider') {
        const r = await pool.query<{ id: string }>('SELECT id FROM riders WHERE user_id = $1 LIMIT 1', [
          user.id,
        ]);
        riderId = r.rows[0]?.id;
      } else if (user.role === 'restaurant') {
        const r = await pool.query<{ id: string }>(
          'SELECT id FROM restaurants WHERE owner_user_id = $1 LIMIT 1',
          [user.id],
        );
        restaurantId = r.rows[0]?.id;
      }

      const token = await signAccessToken({
        sub: user.id,
        role: user.role,
        name: user.name,
        riderId,
        restaurantId,
      });

      return reply.send({
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          name: user.name,
          ...(riderId ? { rider_id: riderId } : {}),
          ...(restaurantId ? { restaurant_id: restaurantId } : {}),
        },
        token,
      });
    },
  );

  app.get(
    '/api/auth/me',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Auth'],
        summary: 'Inspect current JWT identity',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      return { user: request.user };
    },
  );
}
