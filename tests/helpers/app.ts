import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import { buildApiApp } from '../../src/apiApp.js';
import { createContainer, type Container, type ContainerOverrides } from '../../src/container.js';
import { createLogger } from '../../src/shared/logger.js';
import { getTestPool, truncateAll } from './db.js';
import { testConfig } from './testConfig.js';

export interface TestApp {
  app: Express;
  container: Container;
  /** Wipes all tables and rate-limit counters. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function createTestApp(
  envOverrides: Record<string, string> = {},
  overrides: ContainerOverrides = {},
): Promise<TestApp> {
  await getTestPool(); // ensures migrations ran
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'docuchat-test-'));
  const config = testConfig({
    STORAGE_ROOT: path.join(dataDir, 'uploads'),
    UPLOAD_TMP_DIR: path.join(dataDir, 'tmp'),
    RATE_LIMIT_UPLOAD_PER_HOUR: '1000',
    RATE_LIMIT_AUTH_PER_MIN: '1000',
    RATE_LIMIT_GLOBAL_PER_MIN: '10000',
    ...envOverrides,
  });
  const container = createContainer(config, 'api', {
    logger: createLogger({ level: 'silent', pretty: false }),
    ...overrides,
  });
  const app = buildApiApp(container);
  return {
    app,
    container,
    async reset() {
      await truncateAll(container.pool);
      await container.redis.flushdb();
    },
    close: () => container.close(),
  };
}

export function refreshCookieFrom(res: { headers: Record<string, unknown> }): string | undefined {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? [raw] : [];
  const c = list.find((v) => v.startsWith('refresh_token='));
  return c?.split(';')[0];
}

export async function registerUser(
  app: Express,
  email = `user-${Math.random().toString(36).slice(2)}@test.dev`,
) {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: 'correct horse battery staple' })
    .expect(201);
  return {
    userId: res.body.user.id as string,
    email,
    accessToken: res.body.accessToken as string,
    refreshCookie: refreshCookieFrom(res)!,
    auth: { Authorization: `Bearer ${res.body.accessToken as string}` },
  };
}
