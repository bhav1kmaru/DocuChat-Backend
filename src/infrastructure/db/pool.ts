import { Pool } from 'pg';
import type { Logger } from '../../shared/logger.js';

export type { Pool };

export function createPool(opts: {
  url: string;
  max: number;
  logger: Logger;
  applicationName: string;
}): Pool {
  const pool = new Pool({
    connectionString: opts.url,
    max: opts.max,
    application_name: opts.applicationName,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // Guard rail: no single statement may run away with a connection.
    statement_timeout: 30_000,
  });
  // An idle client erroring (e.g. DB restart) must not crash the process.
  pool.on('error', (err) => opts.logger.error({ err }, 'postgres idle client error'));
  return pool;
}
