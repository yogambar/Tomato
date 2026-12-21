import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  findNearbyOnlineRiders,
  sweepOfflineRiders,
} from '../src/modules/locations/service.js';
import { pool } from '../src/db/pool.js';
import { createTestApp, resetState, seedEvalActors, teardownTestApp } from './helpers.js';

describe('M3: Redis GEO Rider Locations & 60s Offline Sweep', () => {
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

  it('ingests pings into Redis GEO, ranks nearest riders, and marks silent riders offline', async () => {
    const actors = await seedEvalActors(app, { riders: 2, restaurants: 1, customers: 1 });
    const [r1, r2] = actors.riders;

    // Place rider 1 closer than rider 2
    const ping1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: 12.9718, lng: 77.5948, speed_mps: 8, heading: 90 },
    });
    expect(ping1.statusCode).toBe(200);
    expect(ping1.json().online).toBe(true);

    const ping2 = await app.inject({
      method: 'POST',
      url: `/api/riders/${r2.id}/location`,
      headers: { authorization: `Bearer ${r2.token}` },
      payload: { lat: 12.9900, lng: 77.6100, speed_mps: 6 },
    });
    expect(ping2.statusCode).toBe(200);

    const nearby = await findNearbyOnlineRiders(12.9716, 77.5946, 5);
    expect(nearby.length).toBe(2);
    expect(nearby[0].rider_id).toBe(r1.id);
    expect(nearby[0].distance_km).toBeLessThan(nearby[1].distance_km);

    // Simulate rider 2 silent for 65 seconds
    const futureNow = Date.now() + 65_000;
    // Refresh rider 1 at futureNow - 5s so rider 1 stays online
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: 12.9720, lng: 77.5950, timestamp: futureNow - 5_000 },
    });

    const swept = await sweepOfflineRiders(futureNow);
    expect(swept).toContain(r2.id);
    expect(swept).not.toContain(r1.id);

    const r2Db = await pool.query<{ status: string }>('SELECT status FROM riders WHERE id = $1', [
      r2.id,
    ]);
    expect(r2Db.rows[0].status).toBe('OFFLINE');
  });
});
