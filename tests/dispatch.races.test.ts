import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db/pool.js';
import { computeWebhookSignature } from '../src/modules/payments/signature.js';
import { dispatchOrder, processDueDispatchTimers } from '../src/modules/dispatch/service.js';
import { dispatchWorker } from '../src/modules/dispatch/worker.js';
import {
  createTestApp,
  resetState,
  seedEvalActors,
  teardownTestApp,
  waitFor,
} from './helpers.js';

describe('M4 & G1: Dispatch Concurrency Races, Capacity Limits, and Late Acceptance', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
    await dispatchWorker.start();
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    await teardownTestApp(app);
  });

  async function createReadyOrder(
    custToken: string,
    restId: string,
    restToken: string,
    key: string,
    dropoff = { lat: 12.975, lng: 77.598 },
  ) {
    const create = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${custToken}`, 'idempotency-key': key },
      payload: {
        restaurant_id: restId,
        items: [{ name: 'Thali', quantity: 1, price: 200 }],
        dropoff,
      },
    });
    const order = create.json();

    const rawBody = JSON.stringify({
      id: `evt-${key}`,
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
      headers: { authorization: `Bearer ${restToken}` },
      payload: { status: 'ACCEPTED' },
    });

    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restToken}` },
      payload: { status: 'READY' },
    });

    return order;
  }

  it('prevents double assignment under parallel dispatch calls and parallel accepts', async () => {
    const actors = await seedEvalActors(app, {
      riders: 4,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const order = await createReadyOrder(cust.token, rest.id, rest.token, 'race-order-1');

    // Blast 10 parallel dispatchOrder calls simultaneously
    await Promise.all(Array.from({ length: 10 }, () => dispatchOrder(order.id)));

    const pendingOffers = await pool.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [order.id],
    );
    expect(pendingOffers.rowCount).toBe(1);

    const offer = pendingOffers.rows[0];
    const rider = actors.riders.find((r) => r.id === offer.rider_id)!;

    // Fire 5 concurrent accept requests for the same offer (idempotent success)
    const accepts = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offer.id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
      ),
    );
    for (const r of accepts) {
      expect(r.statusCode).toBe(200);
    }

    const dbRider = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(dbRider.rows[0].active_orders).toBe(1);

    const acceptedCount = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = $1 AND status = 'ACCEPTED'`,
      [order.id],
    );
    expect(Number(acceptedCount.rows[0].cnt)).toBe(1);
  });

  it('rejects late acceptance after timeout and re-offers order to the next nearest rider', async () => {
    const actors = await seedEvalActors(app, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      rider_capacity: 1,
    });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const order = await createReadyOrder(cust.token, rest.id, rest.token, 'timeout-order-1');

    // Wait for worker to create first offer automatically
    const firstOffer = await waitFor(async () => {
      const r = await pool.query<{ id: string; rider_id: string }>(
        `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [order.id],
      );
      return r.rows[0] ?? null;
    });

    const firstRider = actors.riders.find((r) => r.id === firstOffer.rider_id)!;

    // Force offer past its 30s expiry window in DB (simulate clock advancing past timeout)
    await pool.query(
      `UPDATE dispatch_offers SET expires_at = clock_timestamp() - interval '2 seconds' WHERE id = $1`,
      [firstOffer.id],
    );

    // Late accept MUST return 409 OFFER_EXPIRED and trigger re-queue to the other rider
    const lateRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${firstRider.id}/offers/${firstOffer.id}/accept`,
      headers: { authorization: `Bearer ${firstRider.token}` },
    });
    expect(lateRes.statusCode).toBe(409);
    expect(lateRes.json().error.code).toBe('OFFER_EXPIRED');

    await processDueDispatchTimers();

    // Second rider should receive the new pending offer
    const secondOffer = await waitFor(async () => {
      const r = await pool.query<{ id: string; rider_id: string }>(
        `SELECT id, rider_id FROM dispatch_offers
         WHERE order_id = $1 AND status = 'PENDING' AND rider_id <> $2`,
        [order.id, firstRider.id],
      );
      return r.rows[0] ?? null;
    });
    expect(secondOffer.rider_id).not.toBe(firstRider.id);

    const secondRider = actors.riders.find((r) => r.id === secondOffer.rider_id)!;
    const offersCheck = await app.inject({
      method: 'GET',
      url: `/api/riders/${secondRider.id}/offers`,
      headers: { authorization: `Bearer ${secondRider.token}` },
    });
    expect(offersCheck.statusCode).toBe(200);
    expect(offersCheck.json().offers.some((o: { offer_id: string }) => o.offer_id === secondOffer.id)).toBe(true);

    const accept2 = await app.inject({
      method: 'POST',
      url: `/api/riders/${secondRider.id}/offers/${secondOffer.id}/accept`,
      headers: { authorization: `Bearer ${secondRider.token}` },
    });
    expect(accept2.statusCode).toBe(200);
    expect(accept2.json().assigned).toBe(true);
  });

  it('strictly enforces rider capacity even across multiple concurrent orders', async () => {
    const actors = await seedEvalActors(app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 1,
    });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];
    const onlyRider = actors.riders[0];

    const order1 = await createReadyOrder(cust.token, rest.id, rest.token, 'cap-order-1');
    const order2 = await createReadyOrder(cust.token, rest.id, rest.token, 'cap-order-2');

    // Wait for order1 offer and accept it (fills rider capacity 1/1)
    const offer1 = await waitFor(async () => {
      const r = await pool.query<{ id: string }>(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [order1.id],
      );
      return r.rows[0] ?? null;
    });

    const acc1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${onlyRider.id}/offers/${offer1.id}/accept`,
      headers: { authorization: `Bearer ${onlyRider.token}` },
    });
    expect(acc1.statusCode).toBe(200);

    // Trigger dispatch on order2; rider is at capacity so NO offer may be created for them
    const dispatch2 = await dispatchOrder(order2.id);
    expect(dispatch2.outcome).toBe('NO_RIDERS_AVAILABLE');

    const dbRider = await pool.query<{ active_orders: number; capacity: number }>(
      'SELECT active_orders, capacity FROM riders WHERE id = $1',
      [onlyRider.id],
    );
    expect(dbRider.rows[0].active_orders).toBeLessThanOrEqual(dbRider.rows[0].capacity);
  });
});
