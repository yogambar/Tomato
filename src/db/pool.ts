import pg from 'pg';
import { config } from '../config.js';
import { logger } from '../logger.js';

const { Pool } = pg;

export type DbClient = pg.PoolClient | pg.Pool;

export const pool = new Pool({
  connectionString: config.DATABASE_URL,
  max: 30,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected PostgreSQL pool error');
});

export async function withTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
  retries = 2,
): Promise<T> {
  let attempt = 0;
  while (true) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err: unknown) {
      await client.query('ROLLBACK').catch(() => undefined);
      const pgCode = (err as { code?: string })?.code;
      // Retry on serialization failure (40001) or deadlock (40P01)
      if ((pgCode === '40001' || pgCode === '40P01') && attempt < retries) {
        attempt += 1;
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function checkPostgresHealth(): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export async function closePostgres(): Promise<void> {
  await pool.end();
}
