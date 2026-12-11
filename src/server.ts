import { createApp } from './app.js';
import { loadConfig } from './config/env.js';
import { createContainer } from './container.js';
import { translatePgError } from './infrastructure/db/pgErrors.js';
import { loadDotEnv } from './shared/utils/loadDotEnv.js';

loadDotEnv();
const config = loadConfig();
const container = createContainer(config, 'api');
const { logger } = container;

const app = createApp({
  config,
  logger,
  readinessChecks: {
    db: () => container.pool.query('SELECT 1'),
    redis: () => container.redis.ping(),
  },
  errorTranslators: [translatePgError],
});

const server = app.listen(config.port, () => {
  logger.info({ port: config.port, env: config.env }, 'api listening');
});
// SSE responses can be long-lived; rely on our own per-request timeouts instead.
server.requestTimeout = 0;
server.headersTimeout = 65_000;
server.keepAliveTimeout = 61_000;

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'api shutting down');
  const force = setTimeout(() => {
    logger.warn('forcing shutdown after timeout');
    process.exit(1);
  }, 30_000);
  force.unref();
  server.close(() => {
    void container.close().then(() => {
      logger.info('api stopped');
      process.exit(0);
    });
  });
  server.closeIdleConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'unhandled rejection'));
