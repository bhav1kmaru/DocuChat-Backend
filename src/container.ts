import type { AppConfig } from './config/env.js';
import { createPool, type Pool } from './infrastructure/db/pool.js';
import { createRedis, type Redis } from './infrastructure/redis/client.js';
import { AuthService } from './modules/auth/auth.service.js';
import { createArgon2Hasher, type PasswordHasher } from './modules/auth/password.js';
import { TokenService } from './modules/auth/tokens.js';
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
  tokens: TokenService;
  authService: AuthService;
  close(): Promise<void>;
}

/** Test seams: swap infrastructure adapters without touching wiring. */
export interface ContainerOverrides {
  logger?: Logger;
  hasher?: PasswordHasher;
}

export function createContainer(
  config: AppConfig,
  role: 'api' | 'worker',
  overrides: ContainerOverrides = {},
): Container {
  const logger =
    overrides.logger ??
    createLogger({ level: config.log.level, pretty: config.log.pretty, name: `docuchat-${role}` });
  const pool = createPool({
    url: config.db.url,
    max: config.db.poolMax,
    logger,
    applicationName: `docuchat-${role}`,
  });
  const redis = createRedis(config.redis.url, logger, `docuchat-${role}`);

  const tokens = new TokenService(config.auth);
  const authService = new AuthService(pool, overrides.hasher ?? createArgon2Hasher(), tokens, logger);

  return {
    config,
    logger,
    pool,
    redis,
    tokens,
    authService,
    async close() {
      await Promise.allSettled([pool.end(), redis.quit()]);
    },
  };
}
