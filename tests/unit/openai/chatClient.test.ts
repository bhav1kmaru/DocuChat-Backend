import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OpenAIChatClient } from '../../../src/infrastructure/openai/chatClient.js';

let replies: { status: number; body?: unknown; sse?: unknown[]; keepOpen?: boolean }[] = [];
const open: http.ServerResponse[] = [];
let received: Record<string, unknown>[] = [];
let server: http.Server;
let baseURL: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      received.push(JSON.parse(raw) as Record<string, unknown>);
      const r = replies.shift() ?? { status: 500, body: { error: { message: 'no reply queued' } } };
      if (r.sse) {
        res.writeHead(r.status, { 'content-type': 'text/event-stream' });
        for (const ev of r.sse) res.write(`data: ${typeof ev === 'string' ? ev : JSON.stringify(ev)}\n\n`);
        if (r.keepOpen) open.push(res);
        else res.end();
        return;
      }
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => {
  for (const r of open) r.end();
  return new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  replies = [];
  received = [];
});

const client = () => new OpenAIChatClient({ apiKey: 'sk-test', timeoutMs: 5000, maxRetries: 0, baseURL });
const req = {
  model: 'gpt-4.1-mini',
  maxTokens: 100,
  temperature: 0,
  messages: [{ role: 'user' as const, content: 'hi' }],
};

describe('OpenAIChatClient.complete', () => {
  it('sends model, messages and limits, and returns text with usage', async () => {
    replies.push({
      status: 200,
      body: {
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'gpt-4.1-mini',
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'standalone query' } },
        ],
        usage: { prompt_tokens: 42, completion_tokens: 3, total_tokens: 45 },
      },
    });
    await expect(client().complete(req)).resolves.toEqual({
      text: 'standalone query',
      usage: { promptTokens: 42, completionTokens: 3 },
    });
    expect(received[0]).toMatchObject({
      model: 'gpt-4.1-mini',
      max_completion_tokens: 100,
      temperature: 0,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(received[0]).not.toHaveProperty('tools');
  });

  it('maps upstream failures to UpstreamError', async () => {
    replies.push({ status: 400, body: { error: { message: 'bad model' } } });
    await expect(client().complete(req)).rejects.toMatchObject({ name: 'UpstreamError', kind: 'rejected' });
  });

  it('fails as auth without a request when no key is configured', async () => {
    const c = new OpenAIChatClient({ apiKey: '', timeoutMs: 1000, maxRetries: 0, baseURL });
    await expect(c.complete(req)).rejects.toMatchObject({ kind: 'auth' });
    expect(received).toHaveLength(0);
  });
});

const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage: unknown = null) => ({
  id: 'x',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'gpt-4.1-mini',
  choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }],
  usage,
});

const collect = async (it: AsyncIterable<unknown>) => {
  const out: unknown[] = [];
  for await (const ev of it) out.push(ev);
  return out;
};

describe('OpenAIChatClient.stream', () => {
  it('requests a stream with usage and yields deltas, the finish reason and usage', async () => {
    replies.push({
      status: 200,
      sse: [
        chunk({ role: 'assistant', content: '' }),
        chunk({ content: 'Meals are ' }),
        chunk({ content: '$95 [S1].' }),
        chunk({}, 'stop'),
        chunk({}, null, { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 }),
        '[DONE]',
      ],
    });
    await expect(collect(client().stream(req))).resolves.toEqual([
      { type: 'delta', text: 'Meals are ' },
      { type: 'delta', text: '$95 [S1].' },
      { type: 'finish', reason: 'stop' },
      { type: 'usage', usage: { promptTokens: 120, completionTokens: 8 } },
    ]);
    expect(received[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(received[0]).not.toHaveProperty('tools');
  });

  it('maps a failure before the stream starts to UpstreamError', async () => {
    replies.push({ status: 429, body: { error: { message: 'slow down', type: 'requests' } } });
    await expect(collect(client().stream(req))).rejects.toMatchObject({ kind: 'rate_limited' });
  });

  it('throws (not a quiet end) when aborted mid-stream, so a cut-off answer is never complete', async () => {
    replies.push({ status: 200, keepOpen: true, sse: [chunk({ content: 'Meals are' })] });
    const ac = new AbortController();
    const seen: unknown[] = [];
    const run = (async () => {
      for await (const ev of client().stream(req, ac.signal)) {
        seen.push(ev);
        ac.abort();
      }
    })();
    await expect(run).rejects.toThrow();
    expect(seen).toEqual([{ type: 'delta', text: 'Meals are' }]);
  });

  it('treats a stream that ends without a finish reason as an upstream failure', async () => {
    replies.push({ status: 200, sse: [chunk({ content: 'Meals are $95 [S1]' }), '[DONE]'] });
    await expect(collect(client().stream(req))).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('stops when aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(collect(client().stream(req, ac.signal))).rejects.toThrow();
  });
});
