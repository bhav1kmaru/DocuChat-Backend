import OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import { toUpstreamError, UpstreamError } from '../../../src/infrastructure/openai/errors.js';

const apiError = (status: number, code?: string, message = 'upstream said no', type?: string) =>
  OpenAI.APIError.generate(status, { error: { message, code, type } }, message, new Headers());

const classify = (err: unknown) => {
  const out = toUpstreamError(err);
  expect(out).toBeInstanceOf(UpstreamError);
  const u = out as UpstreamError;
  return { kind: u.kind, retryable: u.retryable, status: u.status };
};

describe('toUpstreamError', () => {
  it.each([
    [429, undefined, 'rate_limited', true],
    [429, 'insufficient_quota', 'auth', false],
    [401, undefined, 'auth', false],
    [403, undefined, 'auth', false],
    [400, undefined, 'rejected', false],
    [404, undefined, 'rejected', false],
    [422, undefined, 'rejected', false],
    [408, undefined, 'unavailable', true],
    [409, undefined, 'unavailable', true],
    [500, undefined, 'unavailable', true],
    [503, undefined, 'unavailable', true],
  ] as const)('HTTP %i (%s) → %s', (status, code, kind, retryable) => {
    expect(classify(apiError(status, code))).toEqual({ kind, retryable, status });
  });

  it('treats an exhausted credit balance as non-retryable, whatever the code (real OpenAI body)', () => {
    const real = apiError(
      429,
      'credit_balance_exhausted',
      'You have no credits remaining. Add credits to continue using the API.',
      'insufficient_quota',
    );
    expect(classify(real)).toEqual({ kind: 'auth', retryable: false, status: 429 });
    // An unfamiliar code with the quota type is still a quota problem.
    expect(classify(apiError(429, 'some_new_code', 'x', 'insufficient_quota'))).toMatchObject({
      kind: 'auth',
    });
    // An ordinary rate limit stays retryable.
    expect(classify(apiError(429, 'rate_limit_exceeded', 'x', 'requests'))).toMatchObject({
      kind: 'rate_limited',
      retryable: true,
    });
  });

  it('classifies connection failures and timeouts as retryable', () => {
    expect(classify(new OpenAI.APIConnectionError({ message: 'ECONNRESET' }))).toMatchObject({
      kind: 'unavailable',
      retryable: true,
    });
    expect(classify(new OpenAI.APIConnectionTimeoutError())).toMatchObject({
      kind: 'timeout',
      retryable: true,
    });
  });

  it('passes aborts and non-SDK errors through unchanged', () => {
    const abort = new OpenAI.APIUserAbortError();
    expect(toUpstreamError(abort)).toBe(abort);
    const plain = new Error('boom');
    expect(toUpstreamError(plain)).toBe(plain);
  });

  it('redacts API keys echoed in upstream messages', () => {
    const out = toUpstreamError(
      apiError(401, undefined, 'Incorrect API key provided: sk-proj-abc*****wxyz.'),
    );
    expect((out as Error).message).not.toMatch(/abc|wxyz/);
    expect((out as Error).message).toContain('sk-***');
  });
});
