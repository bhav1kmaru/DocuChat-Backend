/**
 * Usage: node dist/scripts/migrate.js [up|down] [count]
 * Used by the one-shot `migrate` compose service and by `npm run migrate`.
 */
import { runMigrations } from '../infrastructure/db/migrate.js';
import { loadDotEnv } from '../shared/utils/loadDotEnv.js';

loadDotEnv();
const direction = process.argv[2] === 'down' ? 'down' : 'up';
const countArg = process.argv[3];
const count = countArg === undefined ? undefined : countArg === 'all' ? Infinity : Number(countArg);
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}
if (count !== undefined && Number.isNaN(count)) {
  console.error(`Invalid count: ${countArg}`);
  process.exit(1);
}

try {
  const applied = await runMigrations({ databaseUrl, direction, count, log: (m) => console.log(m) });
  console.log(
    applied.length === 0
      ? `No migrations to run (${direction}).`
      : `Migrated ${direction}: ${applied.map((m) => m.name).join(', ')}`,
  );
  process.exit(0);
} catch (err) {
  console.error('Migration failed:', err instanceof Error ? err.message : err);
  process.exit(1);
}
