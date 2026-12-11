/** Default env for tests. Integration tests point at the `test` compose profile (ports 5433/6380). */
const defaults: Record<string, string> = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://docuchat:docuchat@localhost:5433/docuchat_test',
  REDIS_URL: 'redis://localhost:6380',
  JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789',
};
for (const [k, v] of Object.entries(defaults)) {
  process.env[k] ??= v;
}
