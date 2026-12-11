import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config/env.js';
import { createContainer } from './container.js';
import { createRedis } from './infrastructure/redis/client.js';
import { createIngestionWorker } from './modules/ingestion/ingestion.worker.js';
import { startMaintenance } from './modules/maintenance/maintenance.worker.js';
import { loadDotEnv } from './shared/utils/loadDotEnv.js';

loadDotEnv();
const config = loadConfig();
const container = createContainer(config, 'worker');
const { logger } = container;

// BullMQ workers use blocking commands: each gets a dedicated connection.
const ingestionConnection = createRedis(config.redis.url, logger, 'docuchat-worker-ingestion');
const maintenanceConnection = createRedis(config.redis.url, logger, 'docuchat-worker-maintenance');

const ingestion = createIngestionWorker({
  connection: ingestionConnection,
  pipeline: container.ingestionPipeline,
  logger,
  concurrency: config.ingestion.concurrency,
});
const maintenance = await startMaintenance({
  queueConnection: container.redis,
  workerConnection: maintenanceConnection,
  reconciler: container.reconciler,
  logger,
  intervalMs: config.maintenance.reconcileIntervalMs,
});

// Liveness signal for container healthchecks (the worker has no HTTP server): a stale file means
// the event loop is blocked or the process is wedged.
export const HEARTBEAT_FILE = path.join(os.tmpdir(), 'docuchat-worker-heartbeat');
const beat = () => writeFile(HEARTBEAT_FILE, new Date().toISOString()).catch(() => undefined);
void beat();
const heartbeat = setInterval(() => void beat(), 15_000);

logger.info(
  { env: config.env, concurrency: config.ingestion.concurrency, timeoutMs: config.ingestion.timeoutMs },
  'worker started',
);

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'worker shutting down (waiting for active jobs)');
  clearInterval(heartbeat);
  const force = setTimeout(() => {
    logger.warn('forcing worker shutdown; unfinished jobs will be recovered as stalled');
    process.exit(1);
  }, 60_000);
  force.unref();
  void Promise.allSettled([ingestion.close(), maintenance.close()])
    .then(() => Promise.allSettled([ingestionConnection.quit(), maintenanceConnection.quit()]))
    .then(() => container.close())
    .then(() => {
      logger.info('worker stopped');
      process.exit(0);
    });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'unhandled rejection'));
