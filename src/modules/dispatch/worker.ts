import crypto from 'node:crypto';
import { config } from '../../config.js';
import { redis, redisWorker, REDIS_KEYS } from '../../db/redis.js';
import { logger } from '../../logger.js';
import { sweepOfflineRiders } from '../locations/service.js';
import { dispatchOrder, processDueDispatchTimers } from './service.js';

export class DispatchWorker {
  private running = false;
  private consumerName = `worker-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  private timerHandle: NodeJS.Timeout | null = null;
  private offlineHandle: NodeJS.Timeout | null = null;
  private loopPromise: Promise<void> | null = null;

  private async ensureConsumerGroup(): Promise<void> {
    try {
      await redis.xgroup(
        'CREATE',
        REDIS_KEYS.dispatchStream,
        REDIS_KEYS.dispatchGroup,
        '0',
        'MKSTREAM',
      );
    } catch (err: unknown) {
      const message = (err as Error)?.message ?? '';
      if (!message.includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    await this.ensureConsumerGroup();

    logger.info({ consumer: this.consumerName }, 'Dispatch worker started');
    this.loopPromise = this.consumeLoop();

    // Delayed offer timeout & retry sweeper (1s cadence)
    this.timerHandle = setInterval(() => {
      if (!this.running) return;
      processDueDispatchTimers().catch((err) => {
        logger.error({ err }, 'Error in dispatch timer sweeper');
      });
    }, 1000);
    this.timerHandle.unref();

    // Silent rider offline sweeper (10s cadence, marks >60s silent riders offline)
    this.offlineHandle = setInterval(() => {
      if (!this.running) return;
      sweepOfflineRiders().catch((err) => {
        logger.error({ err }, 'Error in offline rider sweeper');
      });
    }, 10_000);
    this.offlineHandle.unref();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
    if (this.offlineHandle) {
      clearInterval(this.offlineHandle);
      this.offlineHandle = null;
    }
    if (this.loopPromise) {
      await this.loopPromise.catch(() => undefined);
      this.loopPromise = null;
    }
    logger.info({ consumer: this.consumerName }, 'Dispatch worker stopped');
  }

  private async consumeLoop(): Promise<void> {
    const blockMs = Math.max(200, Math.min(2000, config.DISPATCH_POLL_INTERVAL_MS * 4));

    while (this.running) {
      try {
        const response = (await redisWorker.xreadgroup(
          'GROUP',
          REDIS_KEYS.dispatchGroup,
          this.consumerName,
          'COUNT',
          20,
          'BLOCK',
          blockMs,
          'STREAMS',
          REDIS_KEYS.dispatchStream,
          '>',
        )) as Array<[string, Array<[string, string[]]>]> | null;

        if (!response || response.length === 0) continue;

        for (const [, messages] of response) {
          for (const [messageId, fields] of messages) {
            await this.handleStreamMessage(messageId, fields);
          }
        }
      } catch (err) {
        if (!this.running) break;
        const message = (err as Error)?.message ?? '';
        if (message.includes('NOGROUP')) {
          await this.ensureConsumerGroup().catch(() => undefined);
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        logger.error({ err }, 'Error reading from dispatch stream');
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  private async handleStreamMessage(messageId: string, fields: string[]): Promise<void> {
    const map: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) {
      map[fields[i]] = fields[i + 1];
    }

    const orderId = map.order_id;
    try {
      if (orderId) {
        await dispatchOrder(orderId);
      }
      await redis.xack(REDIS_KEYS.dispatchStream, REDIS_KEYS.dispatchGroup, messageId);
    } catch (err) {
      logger.error({ err, messageId, orderId }, 'Failed to process dispatch message');
      // Ack only if malformed; otherwise schedule retry so it isn't dropped
      if (!orderId) {
        await redis.xack(REDIS_KEYS.dispatchStream, REDIS_KEYS.dispatchGroup, messageId);
      } else {
        await redis.zadd(REDIS_KEYS.dispatchTimers, Date.now() + 2000, `retry:${orderId}`);
        await redis.xack(REDIS_KEYS.dispatchStream, REDIS_KEYS.dispatchGroup, messageId);
      }
    }
  }
}

export const dispatchWorker = new DispatchWorker();
