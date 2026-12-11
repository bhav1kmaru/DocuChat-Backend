import type { AppConfig } from './config/env.js';
import { createPool, type Pool } from './infrastructure/db/pool.js';
import { createIngestionQueue, type IngestionQueue } from './infrastructure/queue/ingestionQueue.js';
import { createRedis, type Redis } from './infrastructure/redis/client.js';
import { createStorage } from './infrastructure/storage/index.js';
import type { StorageProvider } from './infrastructure/storage/StorageProvider.js';
import { AuthService } from './modules/auth/auth.service.js';
import { createArgon2Hasher, type PasswordHasher } from './modules/auth/password.js';
import { TokenService } from './modules/auth/tokens.js';
import { DeletionService } from './modules/documents/deletion.service.js';
import { DocumentsService } from './modules/documents/documents.service.js';
import { StorageCleanup } from './modules/maintenance/storageCleanup.js';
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
  storage: StorageProvider;
  ingestionQueue: IngestionQueue;
  tokens: TokenService;
  authService: AuthService;
  documentsService: DocumentsService;
  deletionService: DeletionService;
  storageCleanup: StorageCleanup;
  close(): Promise<void>;
}

/** Test seams: swap infrastructure adapters without touching wiring. */
export interface ContainerOverrides {
  logger?: Logger;
  hasher?: PasswordHasher;
  storage?: StorageProvider;
  ingestionQueue?: IngestionQueue;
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

  const storage = overrides.storage ?? createStorage(config);
  const ingestionQueue =
    overrides.ingestionQueue ?? createIngestionQueue(redis, { attempts: config.ingestion.maxAttempts });

  const tokens = new TokenService(config.auth);
  const authService = new AuthService(pool, overrides.hasher ?? createArgon2Hasher(), tokens, logger);
  const storageCleanup = new StorageCleanup(pool, storage, logger);
  const documentsService = new DocumentsService(pool, storage, ingestionQueue, logger);
  const deletionService = new DeletionService(pool, storageCleanup, ingestionQueue, logger);

  return {
    config,
    logger,
    pool,
    redis,
    storage,
    ingestionQueue,
    tokens,
    authService,
    documentsService,
    deletionService,
    storageCleanup,
    async close() {
      await ingestionQueue.close().catch(() => undefined);
      await Promise.allSettled([pool.end(), redis.quit()]);
    },
  };
}
