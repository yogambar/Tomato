import crypto from 'node:crypto';
import { config } from '../../config.js';
import { pool, withTransaction } from '../../db/pool.js';
import { redis, REDIS_KEYS } from '../../db/redis.js';
import { AppError } from '../../errors.js';
import { estimateEtaMinutes, haversineDistanceKm } from '../../lib/geo.js';
import { logger } from '../../logger.js';
import { findNearbyOnlineRiders, getRiderLocation } from '../locations/service.js';
import { trackingHub } from '../tracking/hub.js';
import { evaluateBatchCompatibility } from './batching.js';
import { getCurrentSurge } from './surge.js';

export interface DispatchOfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'SUPERSEDED';
  attempt_number: number;
  distance_km: string;
  batch_order_id: string | null;
  batch_detour_km: string | null;
  surge_multiplier: string;
  offered_at: Date;
  expires_at: Date;
  responded_at: Date | null;
}

export async function enqueueOrderForDispatch(
  orderId: string,
  reason = 'order_ready',
): Promise<string> {
  const messageId = await redis.xadd(
    REDIS_KEYS.dispatchStream,
    '*',
    'order_id',
    orderId,
    'reason',
    reason,
    'enqueued_at',
    String(Date.now()),
  );
  return messageId ?? '';
}

export async function recordDispatchLatency(ms: number): Promise<void> {
  try {
    const pipeline = redis.pipeline();
    pipeline.lpush(REDIS_KEYS.metricsDispatchLatency, String(Math.round(ms)));
    pipeline.ltrim(REDIS_KEYS.metricsDispatchLatency, 0, 999);
    await pipeline.exec();
  } catch {
    // Non-critical metric
  }
}

/**
 * Core async dispatch algorithm executed strictly by the background worker.
 * Never invoked synchronously inside HTTP request handlers.
 */
export async function dispatchOrder(orderId: string): Promise<{
  outcome: 'OFFERED' | 'ALREADY_ASSIGNED' | 'PENDING_OFFER_EXISTS' | 'NO_RIDERS_AVAILABLE' | 'SKIPPED';
  offer?: { offer_id: string; rider_id: string; distance_km: number; expires_at: string; batched: boolean };
}> {
  // Fast pre-check before querying Redis GEO
  const orderRes = await pool.query<{
    id: string;
    status: string;
    assigned_rider_id: string | null;
    pickup_lat: number;
    pickup_lng: number;
    dropoff_lat: number;
    dropoff_lng: number;
    ready_at: Date | null;
    surge_multiplier: string;
  }>(
    `SELECT id, status, assigned_rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, ready_at, surge_multiplier
     FROM orders WHERE id = $1`,
    [orderId],
  );

  const order = orderRes.rows[0];
  if (!order) return { outcome: 'SKIPPED' };
  if (order.assigned_rider_id) return { outcome: 'ALREADY_ASSIGNED' };
  if (order.status !== 'READY') return { outcome: 'SKIPPED' };

  // Check if an active pending offer already exists (idempotent worker handling)
  const existingPending = await pool.query<{ id: string }>(
    `SELECT id FROM dispatch_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
    [orderId],
  );
  if (existingPending.rowCount && existingPending.rowCount > 0) {
    return { outcome: 'PENDING_OFFER_EXISTS' };
  }

  // Surge-aware search radius expansion (Bonus)
  const surge = await getCurrentSurge();
  const radiusSteps =
    surge.multiplier >= 1.5
      ? [...config.DISPATCH_RADIUS_STEPS_KM, 30]
      : config.DISPATCH_RADIUS_STEPS_KM;

  const excludedRiders = new Set(await redis.smembers(REDIS_KEYS.dispatchExcludedRiders(orderId)));

  // Gather candidate riders across expanding radii, prioritizing free riders then batch-compatible riders
  let chosen: {
    rider_id: string;
    distance_km: number;
    batch_order_id: string | null;
    batch_detour_km: number | null;
    score: number;
  } | null = null;

  for (const radiusKm of radiusSteps) {
    const nearby = await findNearbyOnlineRiders(order.pickup_lat, order.pickup_lng, radiusKm, 60);
    const eligibleIds = nearby
      .map((r) => r.rider_id)
      .filter((id) => !excludedRiders.has(id));

    if (eligibleIds.length === 0) continue;

    // Fetch DB state for capacity & active orders
    const riderRows = await pool.query<{
      id: string;
      capacity: number;
      active_orders: number;
      status: string;
    }>(
      `SELECT id, capacity, active_orders, status
       FROM riders
       WHERE id = ANY($1::uuid[])
         AND active_orders < capacity`,
      [eligibleIds],
    );

    const riderMap = new Map(riderRows.rows.map((r) => [r.id, r]));
    const busyRiderIds = riderRows.rows.filter((r) => r.active_orders > 0).map((r) => r.id);

    // Fetch pending offers count per rider to avoid spamming one rider concurrently
    const pendingRes = await pool.query<{ rider_id: string; cnt: string }>(
      `SELECT rider_id, COUNT(*) AS cnt
       FROM dispatch_offers
       WHERE rider_id = ANY($1::uuid[])
         AND status = 'PENDING'
         AND expires_at > clock_timestamp()
       GROUP BY rider_id`,
      [eligibleIds],
    );
    const pendingMap = new Map(pendingRes.rows.map((r) => [r.rider_id, Number(r.cnt)]));

    // Fetch active order routes for batching evaluation (Bonus)
    const activeRoutesMap = new Map<
      string,
      Array<{ id: string; pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number }; status: string }>
    >();
    if (busyRiderIds.length > 0) {
      const routeRes = await pool.query<{
        id: string;
        assigned_rider_id: string;
        status: string;
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
      }>(
        `SELECT id, assigned_rider_id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
         FROM orders
         WHERE assigned_rider_id = ANY($1::uuid[])
           AND status IN ('READY', 'PICKED_UP')`,
        [busyRiderIds],
      );
      for (const row of routeRes.rows) {
        const list = activeRoutesMap.get(row.assigned_rider_id) ?? [];
        list.push({
          id: row.id,
          status: row.status,
          pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
          dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
        });
        activeRoutesMap.set(row.assigned_rider_id, list);
      }
    }

    const candidates: Array<{
      rider_id: string;
      distance_km: number;
      batch_order_id: string | null;
      batch_detour_km: number | null;
      score: number;
    }> = [];

    for (const near of nearby) {
      if (excludedRiders.has(near.rider_id)) continue;
      const rider = riderMap.get(near.rider_id);
      if (!rider) continue;

      const pendingCount = pendingMap.get(rider.id) ?? 0;
      if (rider.active_orders + pendingCount >= rider.capacity) {
        continue;
      }

      if (rider.active_orders === 0) {
        // Free rider score: lower is better; slight boost during surge for closest riders
        candidates.push({
          rider_id: rider.id,
          distance_km: near.distance_km,
          batch_order_id: null,
          batch_detour_km: null,
          score: near.distance_km + pendingCount * 0.8,
        });
      } else {
        // Bonus: 2-order route batching compatibility check
        const routes = activeRoutesMap.get(rider.id) ?? [];
        if (routes.length === 1) {
          const evalResult = evaluateBatchCompatibility(
            routes[0],
            { lat: order.pickup_lat, lng: order.pickup_lng },
            { lat: order.dropoff_lat, lng: order.dropoff_lng },
            { lat: near.lat, lng: near.lng },
          );
          if (evalResult.compatible) {
            // During high surge, reduce batching penalty so throughput stays high
            const batchPenalty = surge.multiplier >= 1.5 ? 0.3 : 1.0;
            candidates.push({
              rider_id: rider.id,
              distance_km: near.distance_km,
              batch_order_id: routes[0].id,
              batch_detour_km: evalResult.detourKm,
              score: near.distance_km + evalResult.detourKm * 0.5 + batchPenalty,
            });
          }
        }
      }
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => a.score - b.score);
      chosen = candidates[0];
      break;
    }
  }

  if (!chosen) {
    // Re-schedule a retry in 3 seconds via Redis sorted-set timer (no tight loop)
    await redis.zadd(REDIS_KEYS.dispatchTimers, Date.now() + 3000, `retry:${orderId}`);
    return { outcome: 'NO_RIDERS_AVAILABLE' };
  }

  const attemptNumber = await redis.incr(REDIS_KEYS.dispatchAttempts(orderId));
  await redis.expire(REDIS_KEYS.dispatchAttempts(orderId), 3600);

  const timeoutSec = config.DISPATCH_OFFER_TIMEOUT_SECONDS;

  // Persist offer transactionally (partial unique index guarantees at most 1 pending offer per order)
  let createdOffer: DispatchOfferRow | null = null;
  try {
    createdOffer = await withTransaction(async (client) => {
      const lockedOrder = await client.query<{
        status: string;
        assigned_rider_id: string | null;
      }>('SELECT status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const o = lockedOrder.rows[0];
      if (!o || o.status !== 'READY' || o.assigned_rider_id) {
        return null;
      }

      // Expire any stale pending offers for this order before inserting a fresh one
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = clock_timestamp()
         WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`,
        [orderId],
      );

      const insertRes = await client.query<DispatchOfferRow>(
        `INSERT INTO dispatch_offers
           (order_id, rider_id, status, attempt_number, distance_km, batch_order_id, batch_detour_km, surge_multiplier, expires_at)
         VALUES ($1, $2, 'PENDING', $3, $4, $5, $6, $7, clock_timestamp() + ($8 || ' seconds')::interval)
         RETURNING *`,
        [
          orderId,
          chosen!.rider_id,
          attemptNumber,
          chosen!.distance_km,
          chosen!.batch_order_id,
          chosen!.batch_detour_km,
          surge.multiplier,
          String(timeoutSec),
        ],
      );

      await client.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_role, note, metadata)
         VALUES ($1, 'OFFER_SENT', 'READY', 'READY', 'system', $2, $3::jsonb)`,
        [
          orderId,
          chosen!.batch_order_id
            ? `Batched offer sent to rider ${chosen!.rider_id} (attempt ${attemptNumber})`
            : `Offer sent to rider ${chosen!.rider_id} (attempt ${attemptNumber})`,
          JSON.stringify({
            offer_id: insertRes.rows[0].id,
            rider_id: chosen!.rider_id,
            distance_km: chosen!.distance_km,
            batch_order_id: chosen!.batch_order_id,
            batch_detour_km: chosen!.batch_detour_km,
            surge_multiplier: surge.multiplier,
            expires_at: insertRes.rows[0].expires_at,
          }),
        ],
      );

      return insertRes.rows[0];
    });
  } catch (err: unknown) {
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === '23505') {
      // Unique partial index caught a parallel worker race cleanly!
      return { outcome: 'PENDING_OFFER_EXISTS' };
    }
    throw err;
  }

  if (!createdOffer) {
    return { outcome: 'SKIPPED' };
  }

  // Register authoritative expiry timer in Redis sorted set (survives restarts)
  await redis.zadd(
    REDIS_KEYS.dispatchTimers,
    createdOffer.expires_at.getTime(),
    `offer:${createdOffer.id}`,
  );

  if (order.ready_at) {
    await recordDispatchLatency(Date.now() - order.ready_at.getTime());
  }

  await trackingHub.publish(orderId, 'order.offer_sent', {
    offer_id: createdOffer.id,
    rider_id: createdOffer.rider_id,
    distance_km: Number(createdOffer.distance_km),
    batched: Boolean(createdOffer.batch_order_id),
    expires_at: createdOffer.expires_at.toISOString(),
  });

  logger.info(
    {
      orderId,
      offerId: createdOffer.id,
      riderId: createdOffer.rider_id,
      distanceKm: Number(createdOffer.distance_km),
      batched: Boolean(createdOffer.batch_order_id),
      attempt: attemptNumber,
    },
    'Dispatch offer created',
  );

  return {
    outcome: 'OFFERED',
    offer: {
      offer_id: createdOffer.id,
      rider_id: createdOffer.rider_id,
      distance_km: Number(createdOffer.distance_km),
      expires_at: createdOffer.expires_at.toISOString(),
      batched: Boolean(createdOffer.batch_order_id),
    },
  };
}

export async function listRiderOffers(riderId: string) {
  // Lazily expire stale offers for this rider before returning active ones
  await pool.query(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = clock_timestamp()
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`,
    [riderId],
  );

  const res = await pool.query<{
    id: string;
    order_id: string;
    rider_id: string;
    status: string;
    distance_km: string;
    batch_order_id: string | null;
    batch_detour_km: string | null;
    surge_multiplier: string;
    offered_at: Date;
    expires_at: Date;
    pickup_lat: number;
    pickup_lng: number;
    dropoff_lat: number;
    dropoff_lng: number;
    total: string;
  }>(
    `SELECT d.id, d.order_id, d.rider_id, d.status, d.distance_km, d.batch_order_id, d.batch_detour_km,
            d.surge_multiplier, d.offered_at, d.expires_at,
            o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total
     FROM dispatch_offers d
     JOIN orders o ON o.id = d.order_id
     WHERE d.rider_id = $1
       AND d.status = 'PENDING'
       AND d.expires_at > clock_timestamp()
     ORDER BY d.offered_at ASC`,
    [riderId],
  );

  return res.rows.map((row) => ({
    offer_id: row.id,
    order_id: row.order_id,
    status: row.status,
    distance_km: Number(row.distance_km),
    batched: Boolean(row.batch_order_id),
    batch_order_id: row.batch_order_id,
    batch_detour_km: row.batch_detour_km ? Number(row.batch_detour_km) : null,
    surge_multiplier: Number(row.surge_multiplier),
    order_total: Number(row.total),
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    offered_at: row.offered_at.toISOString(),
    expires_at: row.expires_at.toISOString(),
  }));
}

/**
 * Atomic, race-safe offer acceptance.
 * Lock order: orders -> riders -> dispatch_offers (deadlock-free).
 * Enforces:
 *  - Zero double assignment (assigned_rider_id IS NULL + partial unique index)
 *  - Strict rider capacity (active_orders < capacity + DB CHECK constraint)
 *  - Authoritative timeout check (expires_at > clock_timestamp())
 */
export async function acceptOffer(params: { riderId: string; offerId: string }) {
  const { riderId, offerId } = params;

  // Read order_id without locking to acquire locks in deterministic global order
  const lookup = await pool.query<{ order_id: string; rider_id: string }>(
    'SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1',
    [offerId],
  );
  const found = lookup.rows[0];
  if (!found) {
    throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
  }
  if (found.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to this rider');
  }

  let expiredShouldRequeue = false;

  const result = await withTransaction(async (client) => {
    // 1. Lock order
    const orderRes = await client.query<{
      id: string;
      status: string;
      assigned_rider_id: string | null;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
      surge_multiplier: string;
    }>(
      `SELECT id, status, assigned_rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
       FROM orders WHERE id = $1 FOR UPDATE`,
      [found.order_id],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    // 2. Lock rider
    const riderRes = await client.query<{
      id: string;
      capacity: number;
      active_orders: number;
      status: string;
    }>('SELECT id, capacity, active_orders, status FROM riders WHERE id = $1 FOR UPDATE', [
      riderId,
    ]);
    const rider = riderRes.rows[0];
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }

    // 3. Lock offer + evaluate authoritative DB clock expiry
    const offerRes = await client.query<DispatchOfferRow & { is_expired: boolean }>(
      `SELECT *, (expires_at <= clock_timestamp()) AS is_expired
       FROM dispatch_offers WHERE id = $1 FOR UPDATE`,
      [offerId],
    );
    const offer = offerRes.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }

    if (offer.status === 'ACCEPTED') {
      return { alreadyAccepted: true, order, rider, offer };
    }
    if (offer.status === 'EXPIRED') {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has already expired');
    }
    if (offer.status === 'REJECTED' || offer.status === 'SUPERSEDED') {
      throw new AppError(409, 'OFFER_NO_LONGER_ACTIVE', `Offer is ${offer.status}`);
    }

    // Late acceptance right on the timeout boundary: lazily expire and re-dispatch
    if (offer.is_expired) {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = clock_timestamp()
         WHERE id = $1`,
        [offerId],
      );
      await client.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, note)
         VALUES ($1, 'OFFER_EXPIRED', $2, $2, $3, 'rider', 'Rider attempted to accept after 30s timeout')`,
        [order.id, order.status, riderId],
      );
      expiredShouldRequeue = true;
      return { expired: true as const, order, rider, offer };
    }

    if (order.assigned_rider_id !== null) {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'SUPERSEDED', responded_at = clock_timestamp()
         WHERE id = $1`,
        [offerId],
      );
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
    }

    if (order.status !== 'READY') {
      throw new AppError(
        409,
        'INVALID_ORDER_STATE',
        `Cannot accept offer while order is in status ${order.status}`,
      );
    }

    if (rider.active_orders >= rider.capacity) {
      throw new AppError(
        409,
        'RIDER_AT_CAPACITY',
        `Rider is already at maximum capacity (${rider.active_orders}/${rider.capacity})`,
      );
    }

    // Compute batch group if rider already holds an active order
    const isBatched = Boolean(offer.batch_order_id) || rider.active_orders > 0;
    let batchGroupId: string | null = null;
    if (isBatched && offer.batch_order_id) {
      const existingBatch = await client.query<{ batch_group_id: string | null }>(
        'SELECT batch_group_id FROM orders WHERE id = $1',
        [offer.batch_order_id],
      );
      batchGroupId = existingBatch.rows[0]?.batch_group_id ?? crypto.randomUUID();
      await client.query(
        'UPDATE orders SET is_batched = TRUE, batch_group_id = $2 WHERE id = $1',
        [offer.batch_order_id, batchGroupId],
      );
    }

    // Atomic assignment
    const updatedOrder = await client.query<{ id: string }>(
      `UPDATE orders
       SET assigned_rider_id = $1,
           assigned_at = clock_timestamp(),
           is_batched = $3,
           batch_group_id = $4,
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE id = $2 AND assigned_rider_id IS NULL
       RETURNING id`,
      [riderId, order.id, isBatched, batchGroupId],
    );

    if (!updatedOrder.rowCount) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order was assigned concurrently');
    }

    await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = clock_timestamp()
       WHERE id = $1`,
      [offerId],
    );

    // Supersede any other stray pending offers for this order
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'SUPERSEDED', responded_at = clock_timestamp()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [order.id, offerId],
    );

    const updatedRider = await client.query<{ active_orders: number; capacity: number }>(
      `UPDATE riders
       SET active_orders = active_orders + 1,
           status = 'BUSY',
           updated_at = clock_timestamp()
       WHERE id = $1 AND active_orders < capacity
       RETURNING active_orders, capacity`,
      [riderId],
    );
    if (!updatedRider.rowCount) {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider capacity reached concurrently');
    }

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, note, metadata)
       VALUES ($1, 'RIDER_ASSIGNED', 'READY', 'READY', $2, 'rider', $3, $4::jsonb)`,
      [
        order.id,
        riderId,
        isBatched ? 'Rider accepted batched offer' : 'Rider accepted offer',
        JSON.stringify({
          offer_id: offerId,
          rider_id: riderId,
          is_batched: isBatched,
          batch_group_id: batchGroupId,
          active_orders: updatedRider.rows[0].active_orders,
          capacity: updatedRider.rows[0].capacity,
        }),
      ],
    );

    return {
      alreadyAccepted: false,
      expired: false as const,
      order,
      rider: { ...rider, active_orders: updatedRider.rows[0].active_orders },
      offer,
      isBatched,
      batchGroupId,
    };
  });

  if ('expired' in result && result.expired && expiredShouldRequeue) {
    await redis.sadd(REDIS_KEYS.dispatchExcludedRiders(found.order_id), riderId);
    await redis.expire(REDIS_KEYS.dispatchExcludedRiders(found.order_id), 3600);
    await redis.zrem(REDIS_KEYS.dispatchTimers, `offer:${offerId}`);
    await enqueueOrderForDispatch(found.order_id, 'offer_expired_on_accept');
    throw new AppError(
      409,
      'OFFER_EXPIRED',
      'Offer acceptance arrived after the 30-second timeout; order has been re-queued for the next rider',
    );
  }

  // Side effects after commit
  await Promise.all([
    redis.zrem(REDIS_KEYS.dispatchTimers, `offer:${offerId}`),
    redis.sadd(REDIS_KEYS.riderActiveOrders(riderId), found.order_id),
    redis.expire(REDIS_KEYS.riderActiveOrders(riderId), 6 * 3600),
  ]);

  const riderLoc = await getRiderLocation(riderId);
  const etaMinutes = estimateEtaMinutes({
    status: result.order.status,
    pickup: { lat: result.order.pickup_lat, lng: result.order.pickup_lng },
    dropoff: { lat: result.order.dropoff_lat, lng: result.order.dropoff_lng },
    riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
    riderSpeedMps: riderLoc?.speed_mps,
    surgeMultiplier: Number(result.order.surge_multiplier),
  });

  await pool.query('UPDATE orders SET eta_minutes = $2 WHERE id = $1', [found.order_id, etaMinutes]);

  await trackingHub.publish(found.order_id, 'order.assigned', {
    rider_id: riderId,
    offer_id: offerId,
    is_batched: Boolean('isBatched' in result ? result.isBatched : false),
    eta_minutes: etaMinutes,
    rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
  });

  return {
    offer_id: offerId,
    order_id: found.order_id,
    rider_id: riderId,
    status: 'ACCEPTED',
    assigned: true,
    is_batched: Boolean('isBatched' in result ? result.isBatched : false),
    eta_minutes: etaMinutes,
    rider_active_orders: result.rider.active_orders,
    rider_capacity: result.rider.capacity,
  };
}

export async function rejectOffer(params: { riderId: string; offerId: string }) {
  const { riderId, offerId } = params;

  const updated = await withTransaction(async (client) => {
    const res = await client.query<DispatchOfferRow>(
      `UPDATE dispatch_offers
       SET status = 'REJECTED', responded_at = clock_timestamp()
       WHERE id = $1 AND rider_id = $2 AND status = 'PENDING'
       RETURNING *`,
      [offerId, riderId],
    );
    if (!res.rowCount) {
      throw new AppError(409, 'OFFER_NOT_PENDING', 'Offer not found or no longer pending');
    }
    const offer = res.rows[0];
    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, note)
       VALUES ($1, 'OFFER_REJECTED', 'READY', 'READY', $2, 'rider', 'Rider rejected dispatch offer')`,
      [offer.order_id, riderId],
    );
    return offer;
  });

  await Promise.all([
    redis.zrem(REDIS_KEYS.dispatchTimers, `offer:${offerId}`),
    redis.sadd(REDIS_KEYS.dispatchExcludedRiders(updated.order_id), riderId),
    redis.expire(REDIS_KEYS.dispatchExcludedRiders(updated.order_id), 3600),
  ]);

  await enqueueOrderForDispatch(updated.order_id, 'offer_rejected');

  return {
    offer_id: offerId,
    order_id: updated.order_id,
    status: 'REJECTED',
    requeued: true,
  };
}

/**
 * Processes due offer expiry timers and dispatch retry timers from Redis ZSET.
 * Also performs a small DB safety sweep for overdue PENDING offers in case of Redis restart.
 */
export async function processDueDispatchTimers(nowMs = Date.now()): Promise<{
  expiredOffers: number;
  retriedOrders: number;
}> {
  let expiredOffers = 0;
  let retriedOrders = 0;

  const dueMembers = await redis.zrangebyscore(
    REDIS_KEYS.dispatchTimers,
    '-inf',
    nowMs,
    'LIMIT',
    0,
    100,
  );

  for (const member of dueMembers) {
    // Atomically claim member from sorted set so multiple workers don't double-process
    const removed = await redis.zrem(REDIS_KEYS.dispatchTimers, member);
    if (!removed) continue;

    if (member.startsWith('offer:')) {
      const offerId = member.slice('offer:'.length);
      const expired = await expireOfferById(offerId);
      if (expired) expiredOffers += 1;
    } else if (member.startsWith('retry:')) {
      const orderId = member.slice('retry:'.length);
      await enqueueOrderForDispatch(orderId, 'retry_no_riders');
      retriedOrders += 1;
    }
  }

  // DB safety net: catch any expired pending offers whose timer was lost
  const overdueRes = await pool.query<{ id: string }>(
    `SELECT id FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at <= clock_timestamp()
     LIMIT 50`,
  );
  for (const row of overdueRes.rows) {
    const expired = await expireOfferById(row.id);
    if (expired) expiredOffers += 1;
  }

  return { expiredOffers, retriedOrders };
}

export async function expireOfferById(offerId: string): Promise<boolean> {
  const row = await withTransaction(async (client) => {
    const res = await client.query<{ order_id: string; rider_id: string }>(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = clock_timestamp()
       WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()
       RETURNING order_id, rider_id`,
      [offerId],
    );
    if (!res.rowCount) return null;

    const expired = res.rows[0];
    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_role, note, metadata)
       VALUES ($1, 'OFFER_EXPIRED', 'READY', 'READY', 'system', 'Offer timed out after 30s; re-queuing order', $2::jsonb)`,
      [expired.order_id, JSON.stringify({ offer_id: offerId, rider_id: expired.rider_id })],
    );
    return expired;
  });

  if (!row) return false;

  await redis.sadd(REDIS_KEYS.dispatchExcludedRiders(row.order_id), row.rider_id);
  await redis.expire(REDIS_KEYS.dispatchExcludedRiders(row.order_id), 3600);
  await enqueueOrderForDispatch(row.order_id, 'offer_timeout');
  logger.info({ offerId, orderId: row.order_id, riderId: row.rider_id }, 'Offer expired, re-queued');
  return true;
}

export async function releaseRiderFromOrder(riderId: string, orderId: string): Promise<void> {
  await redis.srem(REDIS_KEYS.riderActiveOrders(riderId), orderId);
}

export function getDispatchDistanceKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  return Number(haversineDistanceKm(a, b).toFixed(3));
}
