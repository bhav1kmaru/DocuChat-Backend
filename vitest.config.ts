import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/helpers/setupEnv.ts'],
    testTimeout: 20_000,
    hookTimeout: 60_000,
    // Integration test files share one database; run files sequentially to avoid cross-talk.
    fileParallelism: false,
  },
});
