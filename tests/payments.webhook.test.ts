import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { computeWebhookSignature } from '../src/modules/payments/signature.js';
import { createTestApp, resetState, seedEvalActors, teardownTestApp } from './helpers.js';

describe('M6: Signed Payment Webhooks (forged, replayed, idempotent)', () => {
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

  async function placeOrder() {
    const actors = await seedEvalActors(app, { riders: 1, restaurants: 1, customers: 1 });
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0].token}`,
        'idempotency-key': `pay-order-${Date.now()}`,
      },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Biryani', quantity: 1, price: 300 }],
        dropoff: { lat: 12.976, lng: 77.599 },
      },
    });
    return { order: createRes.json(), actors };
  }

  it('rejects forged signatures and stale replayed timestamps', async () => {
    const { order } = await placeOrder();
    const rawBody = JSON.stringify({
      id: 'evt_forged_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const nowSec = Math.floor(Date.now() / 1000);

    // Wrong secret signature
    const badSig = computeWebhookSignature(rawBody, nowSec, 'wrong_secret');
    const forgedRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${nowSec},v1=${badSig}`,
      },
      payload: rawBody,
    });
    expect(forgedRes.statusCode).toBe(401);
    expect(forgedRes.json().error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // Stale timestamp (15 minutes old) signed with real secret -> replay rejected!
    const staleSec = nowSec - 900;
    const staleSig = computeWebhookSignature(rawBody, staleSec);
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${staleSec},v1=${staleSig}`,
      },
      payload: rawBody,
    });
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.json().error.details.reason).toBe('SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE');
  });

  it('processes valid webhook idempotently and unlocks order acceptance', async () => {
    const { order, actors } = await placeOrder();
    const rawBody = JSON.stringify({
      id: 'evt_valid_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const sig = computeWebhookSignature(rawBody, nowSec);

    const first = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${nowSec},v1=${sig}`,
      },
      payload: rawBody,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().duplicate).toBe(false);
    expect(first.json().payment_status).toBe('PAID');

    // Duplicate delivery of same event id -> idempotent no-op
    const dup = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${nowSec},v1=${sig}`,
      },
      payload: rawBody,
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().duplicate).toBe(true);

    // Restaurant can now accept order
    const accept = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(accept.statusCode).toBe(200);
    expect(accept.json().status).toBe('ACCEPTED');
    expect(accept.json().payment_status).toBe('PAID');
  });
});
