import { config } from '../../config.js';
import { pool } from '../../db/pool.js';
import { redis, REDIS_KEYS } from '../../db/redis.js';
import { AppError } from '../../errors.js';
import { estimateEtaMinutes } from '../../lib/geo.js';
import { logger } from '../../logger.js';
import { trackingHub } from '../tracking/hub.js';

export interface RiderLocationSnapshot {
  rider_id: string;
  lat: number;
  lng: number;
  heading?: number | null;
  speed_mps?: number | null;
  updated_at: string;
  online: boolean;
}

export interface NearbyRider {
  rider_id: string;
  lat: number;
  lng: number;
  distance_km: number;
}

export async function recordRiderLocation(params: {
  riderId: string;
  lat: number;
  lng: number;
  heading?: number;
  speed_mps?: number;
  timestampMs?: number;
}): Promise<RiderLocationSnapshot> {
  const { riderId, lat, lng, heading, speed_mps, timestampMs = Date.now() } = params;
  const updatedAtIso = new Date(timestampMs).toISOString();

  // Verify rider exists (fast PK lookup cached? For simplicity/correctness check DB only on first miss)
  const existsInRedis = await redis.exists(REDIS_KEYS.riderLocation(riderId));
  if (!existsInRedis) {
    const res = await pool.query('SELECT id FROM riders WHERE id = $1', [riderId]);
    if (!res.rowCount) {
      throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
    }
    // Mark ONLINE in Postgres when coming back from offline/cold state
    await pool.query(
      `UPDATE riders
       SET status = CASE WHEN active_orders > 0 THEN 'BUSY' ELSE 'ONLINE' END,
           last_lat = $2,
           last_lng = $3,
           last_seen_at = $4,
           updated_at = NOW()
       WHERE id = $1`,
      [riderId, lat, lng, updatedAtIso],
    );
  }

  // Hot-path write: single Redis pipeline (O(log N) GEOADD + O(1) HSET + O(log N) ZADD)
  const ttlSeconds = Math.max(config.RIDER_OFFLINE_AFTER_SECONDS * 2, 120);
  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.ridersGeo, lng, lat, riderId);
  pipeline.zadd(REDIS_KEYS.ridersLastSeen, timestampMs, riderId);
  pipeline.hset(REDIS_KEYS.riderLocation(riderId), {
    lat: String(lat),
    lng: String(lng),
    heading: heading !== undefined ? String(heading) : '',
    speed_mps: speed_mps !== undefined ? String(speed_mps) : '',
    updated_at: updatedAtIso,
  });
  pipeline.expire(REDIS_KEYS.riderLocation(riderId), ttlSeconds);
  await pipeline.exec();

  // Throttled durable persistence to Postgres (max once per 30s per rider) to prevent write amplification
  const shouldFlush = await redis.set(
    REDIS_KEYS.riderPgFlush(riderId),
    '1',
    'EX',
    30,
    'NX',
  );
  if (shouldFlush === 'OK') {
    Promise.all([
      pool.query(
        `UPDATE riders
         SET status = CASE WHEN active_orders > 0 THEN 'BUSY' ELSE 'ONLINE' END,
             last_lat = $2,
             last_lng = $3,
             last_seen_at = $4,
             updated_at = NOW()
         WHERE id = $1`,
        [riderId, lat, lng, updatedAtIso],
      ),
      pool.query(
        `INSERT INTO rider_location_history (rider_id, lat, lng, speed_mps, heading, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [riderId, lat, lng, speed_mps ?? null, heading ?? null, updatedAtIso],
      ),
    ]).catch((err) => {
      logger.warn({ err, riderId }, 'Background Postgres location flush failed');
    });
  }

  // Realtime fan-out: only publish to orders currently assigned to this rider
  const activeOrderIds = await redis.smembers(REDIS_KEYS.riderActiveOrders(riderId));
  if (activeOrderIds.length > 0) {
    const orderRows = await pool.query<{
      id: string;
      status: string;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
      surge_multiplier: string;
    }>(
      `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
       FROM orders
       WHERE id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')`,
      [activeOrderIds],
    );

    await Promise.all(
      orderRows.rows.map(async (order) => {
        const etaMinutes = estimateEtaMinutes({
          status: order.status,
          pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
          dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
          riderLocation: { lat, lng },
          riderSpeedMps: speed_mps,
          surgeMultiplier: Number(order.surge_multiplier),
        });

        await Promise.all([
          trackingHub.publish(order.id, 'rider.location', {
            rider_id: riderId,
            lat,
            lng,
            heading: heading ?? null,
            speed_mps: speed_mps ?? null,
            eta_minutes: etaMinutes,
          }),
          trackingHub.publish(order.id, 'eta.updated', {
            eta_minutes: etaMinutes,
            status: order.status,
          }),
        ]);
      }),
    );
  }

  return {
    rider_id: riderId,
    lat,
    lng,
    heading: heading ?? null,
    speed_mps: speed_mps ?? null,
    updated_at: updatedAtIso,
    online: true,
  };
}

export async function getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null> {
  const [hash, lastSeenStr] = await Promise.all([
    redis.hgetall(REDIS_KEYS.riderLocation(riderId)),
    redis.zscore(REDIS_KEYS.ridersLastSeen, riderId),
  ]);

  if (hash && hash.lat && hash.lng) {
    const lastSeenMs = lastSeenStr ? Number(lastSeenStr) : 0;
    const isFresh =
      lastSeenMs > 0 && Date.now() - lastSeenMs <= config.RIDER_OFFLINE_AFTER_SECONDS * 1000;
    return {
      rider_id: riderId,
      lat: Number(hash.lat),
      lng: Number(hash.lng),
      heading: hash.heading ? Number(hash.heading) : null,
      speed_mps: hash.speed_mps ? Number(hash.speed_mps) : null,
      updated_at: hash.updated_at,
      online: isFresh,
    };
  }

  const res = await pool.query<{
    id: string;
    last_lat: number | null;
    last_lng: number | null;
    last_seen_at: Date | null;
    status: string;
  }>('SELECT id, last_lat, last_lng, last_seen_at, status FROM riders WHERE id = $1', [riderId]);

  const row = res.rows[0];
  if (!row || row.last_lat === null || row.last_lng === null || !row.last_seen_at) {
    return null;
  }

  return {
    rider_id: row.id,
    lat: row.last_lat,
    lng: row.last_lng,
    heading: null,
    speed_mps: null,
    updated_at: row.last_seen_at.toISOString(),
    online:
      row.status !== 'OFFLINE' &&
      Date.now() - row.last_seen_at.getTime() <= config.RIDER_OFFLINE_AFTER_SECONDS * 1000,
  };
}

export async function findNearbyOnlineRiders(
  lat: number,
  lng: number,
  radiusKm: number,
  limit = 50,
): Promise<NearbyRider[]> {
  // Redis GEOSEARCH (O(N+log M)) sorted ascending by distance
  const raw = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    limit,
    'WITHCOORD',
    'WITHDIST',
  )) as Array<[string, string, [string, string]]>;

  if (!raw || raw.length === 0) return [];

  const now = Date.now();
  const maxStaleMs = config.RIDER_OFFLINE_AFTER_SECONDS * 1000;

  // Verify freshness via batched ZSCORE pipeline (guards against races with sweeper)
  const pipeline = redis.pipeline();
  for (const entry of raw) {
    pipeline.zscore(REDIS_KEYS.ridersLastSeen, entry[0]);
  }
  const scores = await pipeline.exec();

  const riders: NearbyRider[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const [riderId, distStr, coords] = raw[i];
    const scoreRaw = scores?.[i]?.[1];
    const lastSeenMs = scoreRaw ? Number(scoreRaw) : 0;
    if (lastSeenMs === 0 || now - lastSeenMs > maxStaleMs) {
      continue;
    }
    riders.push({
      rider_id: riderId,
      distance_km: Number(Number(distStr).toFixed(3)),
      lng: Number(coords[0]),
      lat: Number(coords[1]),
    });
  }

  return riders;
}

/**
 * O(log N + M) sweep of silent riders (> RIDER_OFFLINE_AFTER_SECONDS).
 * Never scans all keys with KEYS *.
 */
export async function sweepOfflineRiders(nowMs = Date.now()): Promise<string[]> {
  const cutoffMs = nowMs - config.RIDER_OFFLINE_AFTER_SECONDS * 1000;
  const staleRiderIds = await redis.zrangebyscore(
    REDIS_KEYS.ridersLastSeen,
    '-inf',
    cutoffMs,
    'LIMIT',
    0,
    500,
  );

  if (staleRiderIds.length === 0) return [];

  const pipeline = redis.pipeline();
  pipeline.zrem(REDIS_KEYS.ridersGeo, ...staleRiderIds);
  pipeline.zrem(REDIS_KEYS.ridersLastSeen, ...staleRiderIds);
  for (const id of staleRiderIds) {
    pipeline.del(REDIS_KEYS.riderLocation(id));
  }
  await pipeline.exec();

  await pool.query(
    `UPDATE riders
     SET status = 'OFFLINE', updated_at = NOW()
     WHERE id = ANY($1::uuid[]) AND status <> 'OFFLINE'`,
    [staleRiderIds],
  );

  logger.info({ count: staleRiderIds.length }, 'Marked silent riders offline');
  return staleRiderIds;
}

export async function seedRiderOnlineLocation(
  riderId: string,
  lat: number,
  lng: number,
  timestampMs = Date.now(),
): Promise<void> {
  const ttlSeconds = Math.max(config.RIDER_OFFLINE_AFTER_SECONDS * 2, 120);
  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.ridersGeo, lng, lat, riderId);
  pipeline.zadd(REDIS_KEYS.ridersLastSeen, timestampMs, riderId);
  pipeline.hset(REDIS_KEYS.riderLocation(riderId), {
    lat: String(lat),
    lng: String(lng),
    heading: '',
    speed_mps: '',
    updated_at: new Date(timestampMs).toISOString(),
  });
  pipeline.expire(REDIS_KEYS.riderLocation(riderId), ttlSeconds);
  await pipeline.exec();
}
