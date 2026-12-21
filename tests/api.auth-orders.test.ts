import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestApp, resetState, seedEvalActors, teardownTestApp } from './helpers.js';

describe('M1 & M2: Auth, RBAC, Order State Machine, and Idempotency', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    await teardownTestApp(app);
  });

  it('registers, logs in, rejects bad auth, and uses consistent error envelope', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'alice@tomato.test',
        password: 'password123',
        name: 'Alice',
        role: 'customer',
      },
    });
    expect(reg.statusCode).toBe(201);
    const { token } = reg.json();
    expect(token).toBeTruthy();

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@tomato.test', password: 'password123' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.role).toBe('customer');

    const bad = await app.inject({ method: 'GET', url: '/api/orders' });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('UNAUTHORIZED');
    expect(bad.json().error.message).toBeTruthy();

    // OpenAPI docs at /docs/json
    const openapi = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(openapi.statusCode).toBe(200);
    expect(openapi.json().openapi).toMatch(/^3\./);
  });

  it('enforces Idempotency-Key deduplication and detects payload mismatch conflicts', async () => {
    const actors = await seedEvalActors(app, { riders: 1, restaurants: 1, customers: 1 });
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const payload = {
      restaurant_id: rest.id,
      items: [{ name: 'Masala Dosa', quantity: 2, price: 120 }],
      dropoff: { lat: 12.975, lng: 77.598 },
    };

    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': 'idem-key-001',
        },
        payload,
      }),
      app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': 'idem-key-001',
        },
        payload,
      }),
    ]);

    expect([200, 201]).toContain(r1.statusCode);
    expect([200, 201]).toContain(r2.statusCode);
    expect(r1.json().id).toBe(r2.json().id);
    expect(r1.json().status).toBe('PLACED');
    expect(typeof r1.json().total).toBe('number');

    // Different body with same Idempotency-Key MUST return 409 conflict
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'idem-key-001',
      },
      payload: { ...payload, items: [{ name: 'Idli', quantity: 1, price: 60 }] },
    });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('rejects illegal state transitions and unpaid acceptance', async () => {
    const actors = await seedEvalActors(app, { riders: 1, restaurants: 1, customers: 1 });
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'state-machine-001',
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: 'Paneer Roll', qty: 1, price: 180 }],
        dropoff: { lat: 12.976, lng: 77.599 },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const order = createRes.json();

    // Skipping straight to READY is illegal
    const skip = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(skip.statusCode).toBe(409);
    expect(skip.json().error.code).toBe('INVALID_STATE_TRANSITION');

    // Accepting before payment succeeds is rejected
    const unpaid = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(unpaid.statusCode).toBe(409);
    expect(unpaid.json().error.code).toBe('PAYMENT_REQUIRED');

    // Customer cannot accept an order
    const wrongRole = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(wrongRole.statusCode).toBe(403);

    // Customer CAN cancel while PLACED
    const cancel = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: 'CANCELLED', reason: 'Changed mind' },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe('CANCELLED');
  });
});
