import { pool } from '../../db/pool.js';
import { estimateEtaMinutes, haversineDistanceKm } from '../../lib/geo.js';
import { getRiderLocation } from '../locations/service.js';
import { getOrderById, getOrderTimeline } from '../orders/service.js';

export type DelayCategory =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_OFFER_TIMEOUT'
  | 'RIDER_PICKUP_DELAY'
  | 'RIDER_TRANSIT_DELAY'
  | 'SURGE_DEMAND'
  | 'CANCELLED';

export interface DelayClassification {
  category: DelayCategory;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  is_late: boolean;
  minutes_overdue: number;
  summary: string;
  evidence: string[];
}

export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

export async function toolGetOrderStatus(orderId: string) {
  const order = await getOrderById(orderId);
  return {
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    assigned_rider_id: order.assigned_rider_id,
    total: order.total,
    surge_multiplier: order.surge_multiplier,
    is_batched: order.is_batched,
    eta_minutes: order.eta_minutes,
    promised_at: order.promised_at,
    delay_reason: order.delay_reason,
    created_at: order.created_at,
    paid_at: order.paid_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
  };
}

export async function toolGetOrderTimeline(orderId: string) {
  const events = await getOrderTimeline(orderId);
  const offersRes = await pool.query<{
    id: string;
    rider_id: string;
    status: string;
    attempt_number: number;
    distance_km: string;
    offered_at: Date;
    expires_at: Date;
    responded_at: Date | null;
  }>(
    `SELECT id, rider_id, status, attempt_number, distance_km, offered_at, expires_at, responded_at
     FROM dispatch_offers
     WHERE order_id = $1
     ORDER BY attempt_number ASC, offered_at ASC`,
    [orderId],
  );
  return {
    events,
    dispatch_offers: offersRes.rows.map((o) => ({
      offer_id: o.id,
      rider_id: o.rider_id,
      status: o.status,
      attempt_number: o.attempt_number,
      distance_km: Number(o.distance_km),
      offered_at: o.offered_at.toISOString(),
      expires_at: o.expires_at.toISOString(),
      responded_at: o.responded_at?.toISOString() ?? null,
    })),
  };
}

export async function toolGetRiderEta(orderId: string) {
  const order = await getOrderById(orderId);
  if (!order.assigned_rider_id) {
    return {
      assigned: false,
      rider_id: null,
      rider_location: null,
      eta_minutes: order.eta_minutes,
      distance_remaining_km: null,
    };
  }

  const riderLoc = await getRiderLocation(order.assigned_rider_id);
  const etaMinutes = estimateEtaMinutes({
    status: order.status,
    pickup: order.pickup,
    dropoff: order.dropoff,
    riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
    riderSpeedMps: riderLoc?.speed_mps,
    surgeMultiplier: order.surge_multiplier,
  });

  let distanceRemainingKm: number | null = null;
  if (riderLoc) {
    if (order.status === 'READY') {
      distanceRemainingKm = Number(
        (
          haversineDistanceKm(riderLoc, order.pickup) +
          haversineDistanceKm(order.pickup, order.dropoff)
        ).toFixed(2),
      );
    } else if (order.status === 'PICKED_UP') {
      distanceRemainingKm = Number(haversineDistanceKm(riderLoc, order.dropoff).toFixed(2));
    }
  }

  return {
    assigned: true,
    rider_id: order.assigned_rider_id,
    rider_online: riderLoc?.online ?? false,
    rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.updated_at } : null,
    eta_minutes: etaMinutes,
    distance_remaining_km: distanceRemainingKm,
  };
}

export async function toolClassifyDelayReason(orderId: string): Promise<DelayClassification> {
  const [order, timeline] = await Promise.all([
    toolGetOrderStatus(orderId),
    toolGetOrderTimeline(orderId),
  ]);

  const now = Date.now();
  const evidence: string[] = [];

  if (order.status === 'CANCELLED') {
    return {
      category: 'CANCELLED',
      severity: 'LOW',
      is_late: false,
      minutes_overdue: 0,
      summary: 'Order was cancelled before delivery.',
      evidence: [`Current status is CANCELLED.`],
    };
  }

  const promisedMs = order.promised_at ? new Date(order.promised_at).getTime() : null;
  const referenceEndMs = order.delivered_at ? new Date(order.delivered_at).getTime() : now;
  const minutesOverdue =
    promisedMs && referenceEndMs > promisedMs
      ? Number(((referenceEndMs - promisedMs) / 60_000).toFixed(1))
      : 0;

  if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
    evidence.push(`payment_status is ${order.payment_status}`);
    return {
      category: 'PAYMENT_PENDING',
      severity: minutesOverdue > 5 ? 'MEDIUM' : 'LOW',
      is_late: minutesOverdue > 0,
      minutes_overdue: minutesOverdue,
      summary: 'Order is waiting for payment confirmation before the restaurant can accept it.',
      evidence,
    };
  }

  const expiredOffers = timeline.dispatch_offers.filter((o) => o.status === 'EXPIRED').length;
  const rejectedOffers = timeline.dispatch_offers.filter((o) => o.status === 'REJECTED').length;

  // Check dispatch wait when READY and unassigned
  if (order.status === 'READY' && !order.assigned_rider_id) {
    const readyWaitMin = order.ready_at
      ? Number(((now - new Date(order.ready_at).getTime()) / 60_000).toFixed(1))
      : 0;
    if (expiredOffers > 0 || rejectedOffers > 0) {
      evidence.push(`${expiredOffers} expired offer(s), ${rejectedOffers} rejected offer(s)`);
      return {
        category: 'RIDER_OFFER_TIMEOUT',
        severity: readyWaitMin > 5 || expiredOffers >= 2 ? 'HIGH' : 'MEDIUM',
        is_late: readyWaitMin > 2 || minutesOverdue > 0,
        minutes_overdue: Math.max(minutesOverdue, readyWaitMin),
        summary: `Order has been READY for ${readyWaitMin} min; ${expiredOffers} offer(s) timed out and ${rejectedOffers} were rejected.`,
        evidence,
      };
    }
    if (readyWaitMin > 2 || order.surge_multiplier >= 1.5) {
      evidence.push(`Unassigned in READY for ${readyWaitMin} min`, `surge_multiplier=${order.surge_multiplier}`);
      return {
        category: order.surge_multiplier >= 1.5 ? 'SURGE_DEMAND' : 'NO_RIDER_AVAILABLE',
        severity: readyWaitMin > 5 ? 'HIGH' : 'MEDIUM',
        is_late: readyWaitMin > 2 || minutesOverdue > 0,
        minutes_overdue: Math.max(minutesOverdue, readyWaitMin),
        summary:
          order.surge_multiplier >= 1.5
            ? `High demand (${order.surge_multiplier}x surge) is slowing rider matching.`
            : `No available rider has accepted the order yet after ${readyWaitMin} min in READY.`,
        evidence,
      };
    }
  }

  // Check restaurant preparation time
  if (order.accepted_at && !order.ready_at) {
    const prepMin = Number(((now - new Date(order.accepted_at).getTime()) / 60_000).toFixed(1));
    if (prepMin > 20 || minutesOverdue > 0) {
      evidence.push(`In kitchen preparation for ${prepMin} min`);
      return {
        category: 'RESTAURANT_PREP_DELAY',
        severity: prepMin > 30 ? 'HIGH' : 'MEDIUM',
        is_late: true,
        minutes_overdue: Math.max(minutesOverdue, Number((prepMin - 20).toFixed(1))),
        summary: `Restaurant has been preparing this order for ${prepMin} min.`,
        evidence,
      };
    }
  }

  if (order.ready_at && order.accepted_at) {
    const prepDurationMin = Number(
      ((new Date(order.ready_at).getTime() - new Date(order.accepted_at).getTime()) / 60_000).toFixed(1),
    );
    if (prepDurationMin > 22 && minutesOverdue > 0) {
      evidence.push(`Restaurant prep took ${prepDurationMin} min`);
      return {
        category: 'RESTAURANT_PREP_DELAY',
        severity: 'MEDIUM',
        is_late: true,
        minutes_overdue: minutesOverdue,
        summary: `Order was delayed by extended restaurant preparation (${prepDurationMin} min).`,
        evidence,
      };
    }
  }

  // Check rider pickup delay
  if (order.status === 'READY' && order.assigned_rider_id && order.assigned_at) {
    const pickupWaitMin = Number(((now - new Date(order.assigned_at).getTime()) / 60_000).toFixed(1));
    if (pickupWaitMin > 10) {
      evidence.push(`Rider assigned ${pickupWaitMin} min ago, not yet picked up`);
      return {
        category: 'RIDER_PICKUP_DELAY',
        severity: pickupWaitMin > 18 ? 'HIGH' : 'MEDIUM',
        is_late: true,
        minutes_overdue: Math.max(minutesOverdue, Number((pickupWaitMin - 10).toFixed(1))),
        summary: `Assigned rider has not picked up the order after ${pickupWaitMin} min.`,
        evidence,
      };
    }
  }

  // Check rider transit delay
  if (order.status === 'PICKED_UP' && minutesOverdue > 0) {
    evidence.push(`Order is ${minutesOverdue} min past promised time while in PICKED_UP transit`);
    if (order.surge_multiplier >= 1.5) {
      evidence.push(`City surge multiplier is ${order.surge_multiplier}x`);
    }
    return {
      category: 'RIDER_TRANSIT_DELAY',
      severity: minutesOverdue > 10 ? 'HIGH' : 'MEDIUM',
      is_late: true,
      minutes_overdue: minutesOverdue,
      summary: `Rider is currently en route but running approximately ${minutesOverdue} min behind the promised time.`,
      evidence,
    };
  }

  if (order.delay_reason) {
    evidence.push(`Explicit delay_reason recorded: ${order.delay_reason}`);
    return {
      category: 'RIDER_TRANSIT_DELAY',
      severity: 'MEDIUM',
      is_late: minutesOverdue > 0,
      minutes_overdue: minutesOverdue,
      summary: `Recorded delay reason: ${order.delay_reason}`,
      evidence,
    };
  }

  if (expiredOffers > 0 && minutesOverdue > 0) {
    evidence.push(`${expiredOffers} prior dispatch offer(s) expired`);
    return {
      category: 'RIDER_OFFER_TIMEOUT',
      severity: 'MEDIUM',
      is_late: true,
      minutes_overdue: minutesOverdue,
      summary: `Delay caused by ${expiredOffers} rider offer timeout(s) before assignment.`,
      evidence,
    };
  }

  return {
    category: 'ON_TIME',
    severity: 'LOW',
    is_late: false,
    minutes_overdue: 0,
    summary:
      order.status === 'DELIVERED'
        ? 'Order was delivered on time.'
        : `Order is currently ${order.status} and progressing normally.`,
    evidence: [`Current status: ${order.status}`, `Payment status: ${order.payment_status}`],
  };
}

export const SUPPORT_TOOL_DEFINITIONS = [
  {
    name: 'get_order_status',
    description: 'Fetch the exact current status, payment status, assigned rider, timestamps, and ETA of an order from PostgreSQL.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch the chronological audit trail of status transitions and dispatch offers for an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_eta',
    description: 'Fetch the live rider location from Redis GEO and calculate remaining distance and ETA.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay_reason',
    description: 'Classify why an order is late or delayed using real timestamps, dispatch attempts, and surge state.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
] as const;

export async function executeSupportTool(
  name: string,
  orderId: string,
): Promise<unknown> {
  switch (name) {
    case 'get_order_status':
      return toolGetOrderStatus(orderId);
    case 'get_order_timeline':
      return toolGetOrderTimeline(orderId);
    case 'get_rider_eta':
      return toolGetRiderEta(orderId);
    case 'classify_delay_reason':
      return toolClassifyDelayReason(orderId);
    default:
      throw new Error(`Unknown support tool: ${name}`);
  }
}
