import { buildApp } from './app.js';
import { config } from './config.js';
import { runMigrations } from './db/migrate.js';
import { closePostgres } from './db/pool.js';
import { closeRedis } from './db/redis.js';
import { logger } from './logger.js';
import { dispatchWorker } from './modules/dispatch/worker.js';
import { trackingHub } from './modules/tracking/hub.js';

async function main() {
  await runMigrations();
  trackingHub.init();

  const app = await buildApp();
  await dispatchWorker.start();

  await app.listen({
    port: config.PORT,
    host: config.HOST,
  });

  logger.info(
    { port: config.PORT, host: config.HOST, docs: `http://localhost:${config.PORT}/docs` },
    'Tomato Live server listening',
  );

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down gracefully...');
    try {
      await dispatchWorker.stop();
      await app.close();
      await Promise.allSettled([closeRedis(), closePostgres()]);
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error({ err }, 'Fatal startup error');
  process.exit(1);
});
