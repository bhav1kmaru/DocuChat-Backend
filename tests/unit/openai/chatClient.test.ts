import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OpenAIChatClient } from '../../../src/infrastructure/openai/chatClient.js';

let replies: { status: number; body: unknown }[] = [];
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
      res.writeHead(r.status, { 'content-type': 'application/json' });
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
