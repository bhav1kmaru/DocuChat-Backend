import path from 'node:path';
import { runner } from 'node-pg-migrate';

export const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

export interface MigrateOptions {
  databaseUrl: string;
  direction?: 'up' | 'down';
  /** Number of migrations to apply/revert. Defaults to all (up) or 1 (down). */
  count?: number;
  log?: (msg: string) => void;
}

/** Runs SQL migrations from ./migrations. Each migration runs in its own transaction, under an advisory lock. */
export async function runMigrations(opts: MigrateOptions) {
  const direction = opts.direction ?? 'up';
  return runner({
    databaseUrl: opts.databaseUrl,
    dir: MIGRATIONS_DIR,
    direction,
    count: opts.count ?? (direction === 'up' ? Infinity : 1),
    migrationsTable: 'pgmigrations',
    checkOrder: true,
    verbose: false,
    log: opts.log ?? (() => undefined),
  });
}
