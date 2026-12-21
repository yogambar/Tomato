import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { computeWebhookSignature } from '../src/modules/payments/signature.js';
import { trackingHub, type TrackingEvent } from '../src/modules/tracking/hub.js';
import { evaluateBatchCompatibility } from '../src/modules/dispatch/batching.js';
import { computeSurgeFromCounts } from '../src/modules/dispatch/surge.js';
import {
  createTestApp,
  resetState,
  seedEvalActors,
  teardownTestApp,
  waitFor,
} from './helpers.js';

describe('M5, M7 & Bonus: Live Tracking/ETA, Grounded AI Support, Batching, Surge', () => {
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

  it('publishes live tracking & updated ETA events and answers AI support strictly from real DB state', async () => {
    const actors = await seedEvalActors(app, { riders: 1, restaurants: 1, customers: 1 });
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'track-ai-001',
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: 'Chole Bhature', quantity: 1, price: 150 }],
        dropoff: { lat: 12.98, lng: 77.60 },
      },
    });
    const order = createRes.json();

    const events: TrackingEvent[] = [];
    const unsubscribe = await trackingHub.subscribe(order.id, (ev) => events.push(ev));

    // Pay order
    const rawBody = JSON.stringify({
      id: 'evt-track-ai-1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const ts = Math.floor(Date.now() / 1000);
    await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${ts},v1=${computeWebhookSignature(rawBody, ts)}`,
      },
      payload: rawBody,
    });

    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });

    await waitFor(async () => events.find((e) => e.type === 'order.status') ?? null, 3000);
    await unsubscribe();
    expect(events.some((e) => e.type === 'order.payment')).toBe(true);
    expect(events.some((e) => e.type === 'order.status' && e.data.status === 'ACCEPTED')).toBe(true);

    // M7 AI Support grounded check
    const support = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${cust.token}` },
      payload: {
        order_id: order.id,
        question: 'Where is my order and why is it late?',
      },
    });
    expect(support.statusCode).toBe(200);
    const body = support.json();
    expect(body.order_status).toBe('ACCEPTED');
    expect(body.answer).toContain('ACCEPTED');
    expect(body.tool_calls.map((t: { tool: string }) => t.tool)).toContain('get_order_status');
    expect(body.tool_calls.map((t: { tool: string }) => t.tool)).toContain('classify_delay_reason');
    expect(body.delay_classification).toBeTruthy();

    // Ops delay endpoint
    const delays = await app.inject({
      method: 'GET',
      url: '/api/ops/delays',
      headers: { authorization: `Bearer ${rest.token}` },
    });
    expect(delays.statusCode).toBe(200);
    expect(delays.json().total_inspected).toBe(1);
  });

  it('scores route batching compatibility and surge multiplier accurately (Bonus)', () => {
    const compatible = evaluateBatchCompatibility(
      {
        id: 'o1',
        status: 'READY',
        pickup: { lat: 12.9716, lng: 77.5946 },
        dropoff: { lat: 12.9900, lng: 77.6100 },
      },
      { lat: 12.9722, lng: 77.5950 },
      { lat: 12.9920, lng: 77.6120 },
      { lat: 12.9710, lng: 77.5940 },
    );
    expect(compatible.compatible).toBe(true);

    const incompatible = evaluateBatchCompatibility(
      {
        id: 'o1',
        status: 'READY',
        pickup: { lat: 12.9716, lng: 77.5946 },
        dropoff: { lat: 12.9900, lng: 77.6100 },
      },
      { lat: 13.0500, lng: 77.7000 },
      { lat: 13.0800, lng: 77.7200 },
      { lat: 12.9710, lng: 77.5940 },
    );
    expect(incompatible.compatible).toBe(false);

    expect(computeSurgeFromCounts(0, 5, 10).multiplier).toBe(1.0);
    expect(computeSurgeFromCounts(30, 80, 15).multiplier).toBe(2.0);
  });
});
