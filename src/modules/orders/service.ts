import crypto from 'node:crypto';
import { pool, withTransaction } from '../../db/pool.js';
import { AppError } from '../../errors.js';
import { estimateEtaMinutes, haversineDistanceKm } from '../../lib/geo.js';
import type { AuthTokenPayload } from '../../lib/jwt.js';
import { enqueueOrderForDispatch, releaseRiderFromOrder } from '../dispatch/service.js';
import { getCurrentSurge } from '../dispatch/surge.js';
import { getRiderLocation } from '../locations/service.js';
import { trackingHub } from '../tracking/hub.js';
import { getLegalNextStatuses, getTransitionRule, type OrderStatus } from './stateMachine.js';

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface OrderDTO {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';
  items: OrderItem[];
  subtotal: number;
  delivery_fee: number;
  surge_multiplier: number;
  total: number;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number; address: string | null };
  is_batched: boolean;
  batch_group_id: string | null;
  eta_minutes: number | null;
  delay_reason: string | null;
  cancellation_reason: string | null;
  promised_at: string | null;
  paid_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';
  items: OrderItem[];
  subtotal: string;
  delivery_fee: string;
  surge_multiplier: string;
  total: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_address: string | null;
  is_batched: boolean;
  batch_group_id: string | null;
  eta_minutes: string | null;
  delay_reason: string | null;
  cancellation_reason: string | null;
  promised_at: Date | null;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export function mapOrderRow(row: OrderRow): OrderDTO {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    status: row.status,
    payment_status: row.payment_status,
    items: Array.isArray(row.items) ? row.items : [],
    subtotal: Number(row.subtotal),
    delivery_fee: Number(row.delivery_fee),
    surge_multiplier: Number(row.surge_multiplier),
    total: Number(row.total),
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng, address: row.dropoff_address },
    is_batched: row.is_batched,
    batch_group_id: row.batch_group_id,
    eta_minutes: row.eta_minutes !== null ? Number(row.eta_minutes) : null,
    delay_reason: row.delay_reason,
    cancellation_reason: row.cancellation_reason,
    promised_at: row.promised_at?.toISOString() ?? null,
    paid_at: row.paid_at?.toISOString() ?? null,
    accepted_at: row.accepted_at?.toISOString() ?? null,
    ready_at: row.ready_at?.toISOString() ?? null,
    assigned_at: row.assigned_at?.toISOString() ?? null,
    picked_up_at: row.picked_up_at?.toISOString() ?? null,
    delivered_at: row.delivered_at?.toISOString() ?? null,
    cancelled_at: row.cancelled_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function hashRequestBody(body: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(body ?? {}))
    .digest('hex');
}

export interface CreateOrderInput {
  customerId: string;
  restaurantId: string;
  items: OrderItem[];
  dropoff: { lat: number; lng: number; address?: string };
  pickup?: { lat: number; lng: number };
  explicitTotal?: number;
  idempotencyKey: string;
}

export async function createOrderIdempotent(input: CreateOrderInput): Promise<{
  order: OrderDTO;
  replayed: boolean;
}> {
  const scope = `orders:create:${input.customerId}`;
  const requestHash = hashRequestBody({
    restaurant_id: input.restaurantId,
    items: input.items,
    dropoff: input.dropoff,
    pickup: input.pickup,
    total: input.explicitTotal,
  });

  // Fast check for existing idempotency key
  const existingKey = await pool.query<{
    request_hash: string;
    order_id: string | null;
    response_body: OrderDTO | null;
  }>(
    `SELECT request_hash, order_id, response_body
     FROM idempotency_keys
     WHERE scope = $1 AND key = $2 AND expires_at > NOW()`,
    [scope, input.idempotencyKey],
  );

  if (existingKey.rowCount && existingKey.rowCount > 0) {
    const rec = existingKey.rows[0];
    if (rec.request_hash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_KEY_CONFLICT',
        'Idempotency-Key was already used with a different request payload',
      );
    }
    if (rec.order_id) {
      const freshOrder = await getOrderById(rec.order_id);
      return { order: freshOrder, replayed: true };
    }
    if (rec.response_body) {
      return { order: rec.response_body, replayed: true };
    }
  }

  const surge = await getCurrentSurge();

  const txResult = await withTransaction(async (client) => {
    // Claim idempotency slot atomically (prevents concurrent duplicate order creation!)
    const claimRes = await client.query<{ key: string }>(
      `INSERT INTO idempotency_keys (key, scope, request_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (scope, key) DO NOTHING
       RETURNING key`,
      [input.idempotencyKey, scope, requestHash],
    );

    if (!claimRes.rowCount) {
      const raceRec = await client.query<{
        request_hash: string;
        order_id: string | null;
      }>(
        'SELECT request_hash, order_id FROM idempotency_keys WHERE scope = $1 AND key = $2 FOR SHARE',
        [scope, input.idempotencyKey],
      );
      const rec = raceRec.rows[0];
      if (!rec) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Concurrent order creation conflict');
      }
      if (rec.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          'Idempotency-Key was already used with a different request payload',
        );
      }
      if (rec.order_id) {
        const orderRow = await client.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [
          rec.order_id,
        ]);
        if (orderRow.rows[0]) {
          return { order: mapOrderRow(orderRow.rows[0]), replayed: true };
        }
      }
      throw new AppError(409, 'REQUEST_IN_PROGRESS', 'Order with this Idempotency-Key is in progress');
    }

    // Fetch restaurant coordinates
    const restRes = await client.query<{
      id: string;
      lat: number;
      lng: number;
      avg_prep_minutes: number;
      is_open: boolean;
    }>('SELECT id, lat, lng, avg_prep_minutes, is_open FROM restaurants WHERE id = $1', [
      input.restaurantId,
    ]);
    const restaurant = restRes.rows[0];
    if (!restaurant) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${input.restaurantId} not found`);
    }
    if (!restaurant.is_open) {
      throw new AppError(409, 'RESTAURANT_CLOSED', 'Restaurant is currently closed');
    }

    const pickup = input.pickup ?? { lat: restaurant.lat, lng: restaurant.lng };
    const subtotal = Number(
      input.items.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2),
    );
    const distKm = haversineDistanceKm(pickup, input.dropoff);
    const baseDeliveryFee = Math.max(20, Math.round(25 + distKm * 8));
    const deliveryFee = Number((baseDeliveryFee * surge.multiplier).toFixed(2));
    const total =
      input.explicitTotal !== undefined
        ? Number(input.explicitTotal.toFixed(2))
        : Number((subtotal + deliveryFee).toFixed(2));

    const etaMinutes = estimateEtaMinutes({
      status: 'PLACED',
      pickup,
      dropoff: input.dropoff,
      surgeMultiplier: surge.multiplier,
      prepMinutesRemaining: restaurant.avg_prep_minutes,
    });

    const promisedAt = new Date(Date.now() + Math.ceil(etaMinutes + 5) * 60_000);

    const insertRes = await client.query<OrderRow>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, payment_status, items,
         subtotal, delivery_fee, surge_multiplier, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, dropoff_address,
         eta_minutes, promised_at
       ) VALUES ($1,$2,'PLACED','PENDING',$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        input.customerId,
        input.restaurantId,
        JSON.stringify(input.items),
        subtotal,
        deliveryFee,
        surge.multiplier,
        total,
        pickup.lat,
        pickup.lng,
        input.dropoff.lat,
        input.dropoff.lng,
        input.dropoff.address ?? null,
        etaMinutes,
        promisedAt.toISOString(),
      ],
    );
    const order = mapOrderRow(insertRes.rows[0]);

    await client.query(
      `INSERT INTO order_events (order_id, event_type, to_status, actor_id, actor_role, note, metadata)
       VALUES ($1, 'ORDER_CREATED', 'PLACED', $2, 'customer', 'Order placed awaiting payment', $3::jsonb)`,
      [
        order.id,
        input.customerId,
        JSON.stringify({ total: order.total, surge_multiplier: surge.multiplier }),
      ],
    );

    await client.query(
      `UPDATE idempotency_keys
       SET order_id = $3, status_code = 201, response_body = $4::jsonb
       WHERE scope = $1 AND key = $2`,
      [scope, input.idempotencyKey, order.id, JSON.stringify(order)],
    );

    return { order, replayed: false };
  });

  if (!txResult.replayed) {
    await trackingHub.publish(txResult.order.id, 'order.status', {
      status: txResult.order.status,
      payment_status: txResult.order.payment_status,
      eta_minutes: txResult.order.eta_minutes,
    });
  }

  return txResult;
}

export async function getOrderById(orderId: string): Promise<OrderDTO> {
  const res = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
  }
  return mapOrderRow(row);
}

export async function listOrdersForUser(user: AuthTokenPayload, limit = 50): Promise<OrderDTO[]> {
  if (user.role === 'admin') {
    const res = await pool.query<OrderRow>(
      'SELECT * FROM orders ORDER BY created_at DESC LIMIT $1',
      [limit],
    );
    return res.rows.map(mapOrderRow);
  }
  if (user.role === 'customer') {
    const res = await pool.query<OrderRow>(
      'SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2',
      [user.sub, limit],
    );
    return res.rows.map(mapOrderRow);
  }
  if (user.role === 'restaurant' && user.restaurantId) {
    const res = await pool.query<OrderRow>(
      'SELECT * FROM orders WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT $2',
      [user.restaurantId, limit],
    );
    return res.rows.map(mapOrderRow);
  }
  if (user.role === 'rider' && user.riderId) {
    const res = await pool.query<OrderRow>(
      'SELECT * FROM orders WHERE assigned_rider_id = $1 ORDER BY created_at DESC LIMIT $2',
      [user.riderId, limit],
    );
    return res.rows.map(mapOrderRow);
  }
  return [];
}

export async function transitionOrderStatus(params: {
  orderId: string;
  targetStatus: OrderStatus;
  actor: AuthTokenPayload;
  reason?: string;
  delayReason?: string;
}): Promise<OrderDTO> {
  const { orderId, targetStatus, actor, reason, delayReason } = params;
  let shouldEnqueueDispatch = false;
  let riderToRelease: string | null = null;

  const updated = await withTransaction(async (client) => {
    const res = await client.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
      orderId,
    ]);
    const current = res.rows[0];
    if (!current) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    if (current.status === targetStatus) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Order is already in status ${current.status}`,
        { from: current.status, to: targetStatus, allowed_next: getLegalNextStatuses(current.status) },
      );
    }

    const rule = getTransitionRule(current.status, targetStatus);
    if (!rule) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Illegal transition from ${current.status} to ${targetStatus}`,
        { from: current.status, to: targetStatus, allowed_next: getLegalNextStatuses(current.status) },
      );
    }

    if (!rule.allowedRoles.includes(actor.role)) {
      throw new AppError(
        403,
        'FORBIDDEN_TRANSITION',
        `Role '${actor.role}' cannot transition order from ${current.status} to ${targetStatus}`,
        { allowed_roles: rule.allowedRoles },
      );
    }

    // Ownership checks for non-admin roles
    if (actor.role === 'customer' && current.customer_id !== actor.sub) {
      throw new AppError(403, 'FORBIDDEN', 'Customers can only act on their own orders');
    }
    if (
      actor.role === 'restaurant' &&
      actor.restaurantId &&
      current.restaurant_id !== actor.restaurantId
    ) {
      throw new AppError(403, 'FORBIDDEN', 'Restaurants can only manage their own orders');
    }
    if (actor.role === 'rider') {
      if (actor.riderId && current.assigned_rider_id !== actor.riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can update this order');
      }
    }

    // M6 enforcement: restaurant CANNOT accept an order before payment succeeds
    if (rule.requiresPayment && current.payment_status !== 'PAID') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted until payment has succeeded',
        { payment_status: current.payment_status },
      );
    }

    if (rule.requiresAssignedRider && !current.assigned_rider_id) {
      throw new AppError(
        409,
        'RIDER_NOT_ASSIGNED',
        `Cannot transition to ${targetStatus} before a rider is assigned`,
      );
    }

    // Timestamp column updates per state
    const tsCol =
      targetStatus === 'ACCEPTED'
        ? 'accepted_at'
        : targetStatus === 'READY'
          ? 'ready_at'
          : targetStatus === 'PICKED_UP'
            ? 'picked_up_at'
            : targetStatus === 'DELIVERED'
              ? 'delivered_at'
              : targetStatus === 'CANCELLED'
                ? 'cancelled_at'
                : null;

    const etaMinutes =
      targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED'
        ? 0
        : estimateEtaMinutes({
            status: targetStatus,
            pickup: { lat: current.pickup_lat, lng: current.pickup_lng },
            dropoff: { lat: current.dropoff_lat, lng: current.dropoff_lng },
            surgeMultiplier: Number(current.surge_multiplier),
          });

    const updateRes = await client.query<OrderRow>(
      `UPDATE orders
       SET status = $2,
           eta_minutes = $3,
           delay_reason = COALESCE($4, delay_reason),
           cancellation_reason = CASE WHEN $2 = 'CANCELLED' THEN COALESCE($5, cancellation_reason) ELSE cancellation_reason END,
           ${tsCol ? `${tsCol} = clock_timestamp(),` : ''}
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE id = $1
       RETURNING *`,
      [orderId, targetStatus, etaMinutes, delayReason ?? null, reason ?? null],
    );

    const next = updateRes.rows[0];

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, note, metadata)
       VALUES ($1, 'STATUS_CHANGED', $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        orderId,
        current.status,
        targetStatus,
        actor.sub,
        actor.role,
        reason ?? delayReason ?? `Transitioned ${current.status} -> ${targetStatus}`,
        JSON.stringify({ eta_minutes: etaMinutes }),
      ],
    );

    // Handle side-effects for READY, DELIVERED, and CANCELLED
    if (targetStatus === 'READY') {
      shouldEnqueueDispatch = true;
    }

    if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && current.assigned_rider_id) {
      riderToRelease = current.assigned_rider_id;
      await client.query(
        `UPDATE riders
         SET active_orders = GREATEST(0, active_orders - 1),
             status = CASE WHEN GREATEST(0, active_orders - 1) = 0 THEN 'ONLINE' ELSE 'BUSY' END,
             updated_at = clock_timestamp()
         WHERE id = $1`,
        [current.assigned_rider_id],
      );
    }

    if (targetStatus === 'CANCELLED') {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'SUPERSEDED', responded_at = clock_timestamp()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );
    }

    return mapOrderRow(next);
  });

  // Async dispatch enqueue strictly AFTER transaction commit and outside HTTP dispatch execution
  if (shouldEnqueueDispatch) {
    await enqueueOrderForDispatch(orderId, 'order_ready');
  }

  if (riderToRelease) {
    await releaseRiderFromOrder(riderToRelease, orderId);
  }

  const riderLoc = updated.assigned_rider_id
    ? await getRiderLocation(updated.assigned_rider_id)
    : null;

  await trackingHub.publish(orderId, 'order.status', {
    status: updated.status,
    payment_status: updated.payment_status,
    assigned_rider_id: updated.assigned_rider_id,
    eta_minutes: updated.eta_minutes,
    rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
  });

  return updated;
}

export async function getOrderTimeline(orderId: string) {
  const res = await pool.query<{
    id: string;
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_role: string | null;
    note: string | null;
    metadata: Record<string, unknown>;
    created_at: Date;
  }>(
    `SELECT id, event_type, from_status, to_status, actor_role, note, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [orderId],
  );
  return res.rows.map((r) => ({
    id: Number(r.id),
    event_type: r.event_type,
    from_status: r.from_status,
    to_status: r.to_status,
    actor_role: r.actor_role,
    note: r.note,
    metadata: r.metadata,
    created_at: r.created_at.toISOString(),
  }));
}
