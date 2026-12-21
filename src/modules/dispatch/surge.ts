import { pool } from '../../db/pool.js';
import { redis, REDIS_KEYS } from '../../db/redis.js';

export interface SurgeSnapshot {
  multiplier: number;
  level: 'NORMAL' | 'ELEVATED' | 'HIGH' | 'PEAK';
  unassigned_ready_orders: number;
  active_orders: number;
  online_riders: number;
  demand_supply_ratio: number;
  computed_at: string;
}

export function computeSurgeFromCounts(
  unassignedReady: number,
  activeOrders: number,
  onlineRiders: number,
): SurgeSnapshot {
  const effectiveDemand = unassignedReady * 1.5 + activeOrders * 0.5;
  const effectiveSupply = Math.max(1, onlineRiders);
  const ratio = Number((effectiveDemand / effectiveSupply).toFixed(2));

  let multiplier = 1.0;
  let level: SurgeSnapshot['level'] = 'NORMAL';

  if (unassignedReady === 0 && activeOrders <= onlineRiders) {
    multiplier = 1.0;
    level = 'NORMAL';
  } else if (ratio >= 2.5) {
    multiplier = 2.0;
    level = 'PEAK';
  } else if (ratio >= 1.6) {
    multiplier = 1.5;
    level = 'HIGH';
  } else if (ratio >= 1.0) {
    multiplier = 1.25;
    level = 'ELEVATED';
  }

  return {
    multiplier,
    level,
    unassigned_ready_orders: unassignedReady,
    active_orders: activeOrders,
    online_riders: onlineRiders,
    demand_supply_ratio: ratio,
    computed_at: new Date().toISOString(),
  };
}

export async function getCurrentSurge(): Promise<SurgeSnapshot> {
  const [countsRes, onlineRiders] = await Promise.all([
    pool.query<{ unassigned_ready: string; active_orders: string }>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'READY' AND assigned_rider_id IS NULL) AS unassigned_ready,
         COUNT(*) FILTER (WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')) AS active_orders
       FROM orders`,
    ),
    redis.zcard(REDIS_KEYS.ridersGeo),
  ]);

  const unassignedReady = Number(countsRes.rows[0]?.unassigned_ready ?? 0);
  const activeOrders = Number(countsRes.rows[0]?.active_orders ?? 0);
  return computeSurgeFromCounts(unassignedReady, activeOrders, onlineRiders);
}
