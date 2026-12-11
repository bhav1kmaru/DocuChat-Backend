import type { AppConfig } from './config/env.js';
import { createPool, type Pool } from './infrastructure/db/pool.js';
import { createRedis, type Redis } from './infrastructure/redis/client.js';
import { createLogger, type Logger } from './shared/logger.js';

/**
 * Composition root: the single place where infrastructure, repositories and services are
 * instantiated and wired together (manual constructor injection — no DI framework).
 */
export interface Container {
  config: AppConfig;
  logger: Logger;
  pool: Pool;
  redis: Redis;
  close(): Promise<void>;
}

export function createContainer(config: AppConfig, role: 'api' | 'worker'): Container {
  const logger = createLogger({
    level: config.log.level,
    pretty: config.log.pretty,
    name: `docuchat-${role}`,
  });
  const pool = createPool({
    url: config.db.url,
    max: config.db.poolMax,
    logger,
    applicationName: `docuchat-${role}`,
  });
  const redis = createRedis(config.redis.url, logger, `docuchat-${role}`);

  return {
    config,
    logger,
    pool,
    redis,
    async close() {
      await Promise.allSettled([pool.end(), redis.quit()]);
    },
  };
}
