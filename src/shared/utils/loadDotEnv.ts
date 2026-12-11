import { existsSync } from 'node:fs';

/** Local development convenience: load ./.env if present. Production injects real env vars. */
export function loadDotEnv(path = '.env'): void {
  if (process.env.NODE_ENV !== 'production' && existsSync(path)) {
    process.loadEnvFile(path);
  }
}
