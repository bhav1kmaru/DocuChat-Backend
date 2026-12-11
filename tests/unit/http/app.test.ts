import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp, type AppDeps } from '../../../src/app.js';
import { AppError } from '../../../src/shared/errors/AppError.js';
import { ErrorCode } from '../../../src/shared/errors/errorCodes.js';
import { parse } from '../../../src/shared/http/validate.js';
import { createLogger } from '../../../src/shared/logger.js';
import { testConfig } from '../../helpers/testConfig.js';

function build(overrides: Partial<AppDeps> = {}) {
  const router = Router();
  router.post('/echo', (req, res) => {
    const body = parse(z.object({ name: z.string().min(1) }), req.body);
    res.json(body);
  });
  router.get('/conflict', () => {
    throw AppError.conflict(ErrorCode.VERSION_IN_PROGRESS, 'A version is already processing');
  });
  router.get('/boom', async () => {
    await Promise.resolve();
    throw new Error('SELECT secret FROM internals');
  });
  return createApp({
    config: testConfig(),
    logger: createLogger({ level: 'silent', pretty: false }),
    readinessChecks: { db: async () => 1, redis: async () => 'PONG' },
    apiRouters: [{ path: '/test', router }],
    ...overrides,
  });
}

describe('app', () => {
  it('GET /health returns ok with a request id', async () => {
    const res = await request(build()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('echoes a well-formed inbound X-Request-Id and replaces a malformed one', async () => {
    const ok = await request(build()).get('/health').set('X-Request-Id', 'lb-123');
    expect(ok.headers['x-request-id']).toBe('lb-123');
    const bad = await request(build()).get('/health').set('X-Request-Id', 'bad id <script>');
    expect(bad.headers['x-request-id']).not.toBe('bad id <script>');
  });

  it('GET /ready is 200 when all checks pass and 503 when one fails', async () => {
    expect((await request(build()).get('/ready')).status).toBe(200);
    const res = await request(
      build({ readinessChecks: { db: async () => 1, redis: () => Promise.reject(new Error('down')) } }),
    ).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ db: 'ok', redis: 'unavailable' });
  });

  it('returns the error envelope for unknown routes', async () => {
    const res = await request(build()).get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', requestId: res.headers['x-request-id'] });
  });

  it('maps zod errors to 400 VALIDATION_ERROR with details', async () => {
    const res = await request(build()).post('/api/v1/test/echo').send({ name: '' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details[0].path).toBe('name');
  });

  it('maps malformed JSON to 400 INVALID_JSON', async () => {
    const res = await request(build())
      .post('/api/v1/test/echo')
      .set('Content-Type', 'application/json')
      .send('{"name":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('passes AppError status and code through', async () => {
    const res = await request(build()).get('/api/v1/test/conflict');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_IN_PROGRESS');
  });

  it('hides internal error messages from async handlers', async () => {
    const res = await request(build()).get('/api/v1/test/boom');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('sets security headers and no x-powered-by', async () => {
    const res = await request(build()).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
