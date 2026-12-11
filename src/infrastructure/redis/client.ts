import { Redis } from 'ioredis';
import type { Logger } from '../../shared/logger.js';

export type { Redis };

/**
 * BullMQ requires `maxRetriesPerRequest: null` on connections used by workers; we use the same
 * settings everywhere for simplicity. Redis holds queue state and rate-limit counters only —
 * never document content.
 */
export function createRedis(url: string, logger: Logger, name: string): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectionName: name,
    lazyConnect: false,
  });
  redis.on('error', (err) => logger.error({ err: { message: err.message } }, 'redis error'));
  return redis;
}
