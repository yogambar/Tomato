import { EventEmitter } from 'node:events';
import { redis, redisSub, REDIS_KEYS } from '../../db/redis.js';
import { logger } from '../../logger.js';

export type TrackingEventType =
  | 'snapshot'
  | 'order.status'
  | 'order.payment'
  | 'order.assigned'
  | 'order.offer_sent'
  | 'rider.location'
  | 'eta.updated';

export interface TrackingEvent {
  type: TrackingEventType;
  order_id: string;
  timestamp: string;
  data: Record<string, unknown>;
}

class TrackingHub {
  private readonly emitter = new EventEmitter();
  private readonly channelCounts = new Map<string, number>();
  private initialized = false;

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  public init(): void {
    if (this.initialized) return;
    this.initialized = true;

    redisSub.on('message', (channel, message) => {
      this.emitter.emit(channel, message);
    });
  }

  public async publish(orderId: string, type: TrackingEventType, data: Record<string, unknown>): Promise<void> {
    const event: TrackingEvent = {
      type,
      order_id: orderId,
      timestamp: new Date().toISOString(),
      data,
    };
    const channel = REDIS_KEYS.orderEventsChannel(orderId);
    try {
      await redis.publish(channel, JSON.stringify(event));
    } catch (err) {
      logger.warn({ err, orderId, type }, 'Failed to publish tracking event to Redis');
    }
  }

  public async subscribe(
    orderId: string,
    handler: (event: TrackingEvent) => void,
  ): Promise<() => Promise<void>> {
    this.init();
    const channel = REDIS_KEYS.orderEventsChannel(orderId);
    const listener = (raw: string) => {
      try {
        handler(JSON.parse(raw) as TrackingEvent);
      } catch (err) {
        logger.warn({ err, orderId }, 'Malformed tracking event payload');
      }
    };

    const currentCount = this.channelCounts.get(channel) ?? 0;
    this.channelCounts.set(channel, currentCount + 1);
    this.emitter.on(channel, listener);

    if (currentCount === 0) {
      await redisSub.subscribe(channel);
    }

    let closed = false;
    return async () => {
      if (closed) return;
      closed = true;
      this.emitter.off(channel, listener);
      const next = (this.channelCounts.get(channel) ?? 1) - 1;
      if (next <= 0) {
        this.channelCounts.delete(channel);
        await redisSub.unsubscribe(channel).catch(() => undefined);
      } else {
        this.channelCounts.set(channel, next);
      }
    };
  }
}

export const trackingHub = new TrackingHub();
