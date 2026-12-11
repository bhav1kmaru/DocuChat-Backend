import { loadConfig } from './config/env.js';
import { createContainer } from './container.js';
import { loadDotEnv } from './shared/utils/loadDotEnv.js';

loadDotEnv();
const config = loadConfig();
const container = createContainer(config, 'worker');
const { logger } = container;

// Queue consumers (ingestion, maintenance) are registered here in milestone M4.
logger.info({ env: config.env }, 'worker started');

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'worker shutting down');
  await container.close();
  logger.info('worker stopped');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'unhandled rejection'));
