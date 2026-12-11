import http from 'node:http';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OpenAIEmbeddingClient } from '../../../src/infrastructure/openai/embeddingClient.js';
import { UpstreamError } from '../../../src/infrastructure/openai/errors.js';

/**
 * Exercises the real SDK over HTTP against a local stand-in for /v1/embeddings: wire format
 * (base64 vectors), response re-ordering, usage, retries and error classification.
 */
type Reply = { status: number; body: unknown; headers?: Record<string, string> };
let replies: Reply[] = [];
let received: { auth?: string; body: { model: string; input: string[]; encoding_format?: string } }[] = [];
let server: http.Server;
let baseURL: string;

const vectorFor = (i: number) => {
  const v = new Float32Array(1536);
  v[i] = 1;
  return v;
};

/** A successful response with vectors deliberately returned in reverse order. */
const ok = (n: number, tokens = 7): Reply => ({
  status: 200,
  body: {
    object: 'list',
    model: 'text-embedding-3-small',
    usage: { prompt_tokens: tokens, total_tokens: tokens },
    data: Array.from({ length: n }, (_, index) => ({
      object: 'embedding',
      index,
      embedding: Buffer.from(vectorFor(index).buffer).toString('base64'),
    })).reverse(),
  },
});

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      received.push({ auth: req.headers.authorization, body: JSON.parse(raw) as never });
      const r = replies.shift() ?? { status: 500, body: { error: { message: 'no reply queued' } } };
      res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  replies = [];
  received = [];
});

const client = (over: Partial<ConstructorParameters<typeof OpenAIEmbeddingClient>[0]> = {}) =>
  new OpenAIEmbeddingClient({
    apiKey: 'sk-test',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    timeoutMs: 5000,
    maxRetries: 0,
    baseURL,
    ...over,
  });

describe('OpenAIEmbeddingClient', () => {
  it('sends the model and key, decodes vectors and restores input order', async () => {
    replies.push(ok(3, 11));
    const res = await client().embed(['a', 'b', 'c']);

    expect(received).toHaveLength(1);
    expect(received[0]!.auth).toBe('Bearer sk-test');
    expect(received[0]!.body).toMatchObject({ model: 'text-embedding-3-small', input: ['a', 'b', 'c'] });
    expect(res.tokens).toBe(11);
    expect(res.vectors).toHaveLength(3);
    res.vectors.forEach((v, i) => {
      expect(v).toHaveLength(1536);
      expect(v[i]).toBe(1); // vector i belongs to input i despite the reversed response
      expect(v.reduce((s, x) => s + x, 0)).toBe(1);
    });
  });

  it('retries a 429 (honouring retry-after) and then succeeds', async () => {
    replies.push(
      {
        status: 429,
        body: { error: { message: 'slow down', code: 'rate_limit_exceeded' } },
        headers: { 'retry-after-ms': '10' },
      },
      ok(1),
    );
    const res = await client({ maxRetries: 2 }).embed(['x']);
    expect(received).toHaveLength(2);
    expect(res.vectors).toHaveLength(1);
  });

  it('classifies failures: retryable 429 after retries run out, non-retryable 401 at once', async () => {
    replies.push({
      status: 429,
      body: { error: { message: 'slow down' } },
      headers: { 'retry-after-ms': '10' },
    });
    const rate = await client()
      .embed(['x'])
      .catch((e: unknown) => e);
    expect(rate).toBeInstanceOf(UpstreamError);
    expect(rate).toMatchObject({ kind: 'rate_limited', retryable: true, status: 429 });

    replies.push({ status: 401, body: { error: { message: 'Incorrect API key provided: sk-abc**xyz' } } });
    const auth = await client({ maxRetries: 2 })
      .embed(['x'])
      .catch((e: unknown) => e);
    expect(auth).toMatchObject({ kind: 'auth', retryable: false });
    expect((auth as Error).message).not.toContain('abc');
    expect(received).toHaveLength(2); // 401 is not retried
  });

  it('fails as an auth error without any request when no key is configured', async () => {
    await expect(client({ apiKey: '' }).embed(['x'])).rejects.toMatchObject({ kind: 'auth' });
    expect(received).toHaveLength(0);
  });

  it('makes no request for an empty input list', async () => {
    await expect(client().embed([])).resolves.toEqual({ vectors: [], tokens: 0 });
    expect(received).toHaveLength(0);
  });

  it('surfaces a caller abort as an abort, not as an upstream failure', async () => {
    const ac = new AbortController();
    ac.abort();
    const err = await client()
      .embed(['x'], ac.signal)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenAI.APIUserAbortError);
  });
});
