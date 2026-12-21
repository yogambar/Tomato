/**
 * G2 Load & Concurrency Simulator
 * Creates 200 orders across 100 moving riders against a running Tomato Live server.
 * Verifies:
 *  - Zero double assignments
 *  - Zero rider capacity violations
 *  - Dispatch latency percentiles (p50, p95, p99)
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 npm run simulate
 */
import crypto from 'node:crypto';

const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDER_COUNT = Number(process.env.SIM_RIDERS ?? 100);
const ORDER_COUNT = Number(process.env.SIM_ORDERS ?? 200);
const RESTAURANT_COUNT = Number(process.env.SIM_RESTAURANTS ?? 15);
const CUSTOMER_COUNT = Number(process.env.SIM_CUSTOMERS ?? 50);
const RIDER_CAPACITY = Number(process.env.SIM_CAPACITY ?? 2);

const CENTER = { lat: 12.9716, lng: 77.5946 };

interface ActorSet {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

function signWebhook(rawBody: string, ts: number): string {
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function api<T>(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers ?? {}),
  };
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: rawBody,
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function runInBatches<T>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<void>) {
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

async function main() {
  console.log(`🍅 Tomato Live Simulator -> ${BASE_URL}`);
  console.log(`   Riders: ${RIDER_COUNT}, Orders: ${ORDER_COUNT}, Capacity: ${RIDER_CAPACITY}`);

  // 1. Seed actors via official eval hook
  const seed = await api<ActorSet>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });
  if (seed.status !== 201) {
    throw new Error(`Failed to seed actors: HTTP ${seed.status} ${JSON.stringify(seed.data)}`);
  }
  const actors = seed.data;
  console.log(`✓ Seeded ${actors.riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers`);

  // Start background rider movement (pings every 5s)
  const riderCoords = actors.riders.map(() => ({
    lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
  }));

  let running = true;
  const assignedOrders = new Map<string, string>(); // orderId -> riderId
  const riderLoad = new Map<string, number>();
  let doubleAssignments = 0;
  let capacityViolations = 0;
  const acceptedOfferIds = new Set<string>();

  const movementLoop = (async () => {
    while (running) {
      await runInBatches(actors.riders, 25, async (rider, i) => {
        riderCoords[i].lat += (Math.random() - 0.5) * 0.001;
        riderCoords[i].lng += (Math.random() - 0.5) * 0.001;
        await api(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          token: rider.token,
          body: {
            lat: riderCoords[i].lat,
            lng: riderCoords[i].lng,
            speed_mps: 6 + Math.random() * 4,
            heading: Math.random() * 360,
          },
        });
      });
      await new Promise((r) => setTimeout(r, 5000));
    }
  })();

  // 2. Create, pay, accept, and mark READY for ORDER_COUNT orders
  const startAll = Date.now();
  const readyAtByOrder = new Map<string, number>();
  const orderRestaurantToken = new Map<string, string>();

  await runInBatches(Array.from({ length: ORDER_COUNT }, (_, i) => i), 20, async (i) => {
    const cust = actors.customers[i % actors.customers.length];
    const rest = actors.restaurants[i % actors.restaurants.length];

    const created = await api<{ id: string; status: string; total: number }>('/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'idempotency-key': `sim-${startAll}-${i}` },
      body: {
        restaurant_id: rest.id,
        items: [{ name: `Meal #${i}`, quantity: 1, price: 220 }],
        dropoff: {
          lat: CENTER.lat + (Math.random() - 0.5) * 0.025,
          lng: CENTER.lng + (Math.random() - 0.5) * 0.025,
        },
      },
    });
    if (created.status !== 201 && created.status !== 200) {
      return;
    }
    const order = created.data;
    orderRestaurantToken.set(order.id, rest.token);

    // Signed payment webhook
    const webhookBody = JSON.stringify({
      id: `sim-evt-${startAll}-${i}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const ts = Math.floor(Date.now() / 1000);
    await fetch(`${BASE_URL}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(webhookBody, ts),
      },
      body: webhookBody,
    });

    await api(`/api/orders/${order.id}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'ACCEPTED' },
    });

    const readyRes = await api(`/api/orders/${order.id}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'READY' },
    });
    if (readyRes.status === 200) {
      readyAtByOrder.set(order.id, Date.now());
    }
  });

  console.log(`✓ Created & marked READY: ${readyAtByOrder.size}/${ORDER_COUNT} orders in ${((Date.now() - startAll) / 1000).toFixed(1)}s`);

  // 3. Riders poll offers and accept them (completing deliveries to free capacity)
  const deadline = Date.now() + 60_000;
  let deliveredCount = 0;

  while (assignedOrders.size < readyAtByOrder.size && Date.now() < deadline) {
    await runInBatches(actors.riders, 25, async (rider) => {
      const offersRes = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${rider.id}/offers`,
        { token: rider.token },
      );
      const offers = offersRes.data.offers ?? [];
      for (const offer of offers) {
        if (acceptedOfferIds.has(offer.offer_id)) continue;
        acceptedOfferIds.add(offer.offer_id);

        const acc = await api<{ assigned?: boolean; rider_active_orders?: number }>(
          `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          { method: 'POST', token: rider.token },
        );
        if (acc.status === 200 && acc.data.assigned) {
          if (assignedOrders.has(offer.order_id) && assignedOrders.get(offer.order_id) !== rider.id) {
            doubleAssignments += 1;
          }
          assignedOrders.set(offer.order_id, rider.id);
          const load = acc.data.rider_active_orders ?? (riderLoad.get(rider.id) ?? 0) + 1;
          riderLoad.set(rider.id, load);
          if (load > rider.capacity) capacityViolations += 1;

          // Complete pickup & delivery quickly so capacity recycles across 200 orders
          await api(`/api/orders/${offer.order_id}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'PICKED_UP' },
          });
          const del = await api(`/api/orders/${offer.order_id}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'DELIVERED' },
          });
          if (del.status === 200) {
            deliveredCount += 1;
          }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 400));
  }

  running = false;
  await movementLoop.catch(() => undefined);

  const metrics = await api<{
    dispatch_latency_ms: { samples: number; p50: number; p95: number; p99: number };
    integrity: { double_assigned_orders: number; capacity_violations: number };
  }>('/api/ops/metrics');

  console.log('\n=== Simulation Summary ===');
  console.log(`Orders READY:          ${readyAtByOrder.size}`);
  console.log(`Orders Assigned:       ${assignedOrders.size}`);
  console.log(`Orders Delivered:      ${deliveredCount}`);
  console.log(`Client double assigns: ${doubleAssignments}`);
  console.log(`Client cap violations: ${capacityViolations}`);
  console.log(`Server double assigns: ${metrics.data.integrity?.double_assigned_orders ?? 0}`);
  console.log(`Server cap violations: ${metrics.data.integrity?.capacity_violations ?? 0}`);
  console.log(`Dispatch latency (ms): p50=${metrics.data.dispatch_latency_ms?.p50} p95=${metrics.data.dispatch_latency_ms?.p95} p99=${metrics.data.dispatch_latency_ms?.p99}`);

  if (assignedOrders.size < readyAtByOrder.size) {
    console.warn(`Warning: ${readyAtByOrder.size - assignedOrders.size} orders not yet assigned`);
  }

  if (
    doubleAssignments > 0 ||
    capacityViolations > 0 ||
    (metrics.data.integrity?.double_assigned_orders ?? 0) > 0 ||
    (metrics.data.integrity?.capacity_violations ?? 0) > 0
  ) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
