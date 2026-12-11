import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { toVectorParam } from '../../../src/infrastructure/db/vector.js';
import { UpstreamError } from '../../../src/infrastructure/openai/errors.js';
import { REDACTED_ANSWER } from '../../../src/modules/documents/deletion.service.js';
import { ABSTAIN_TEXT, ANSWER_SYSTEM_PROMPT } from '../../../src/modules/rag/prompts.js';
import { FakeChatClient } from '../../fakes/FakeChatClient.js';
import { deferred, fakeEmbedding, FakeEmbeddingClient } from '../../fakes/FakeEmbeddingClient.js';
import { createTestApp, registerUser, type TestApp } from '../../helpers/app.js';
import { activate, seedDocument, seedVersion } from '../../helpers/db.js';

const embeddings = new FakeEmbeddingClient();
const chat = new FakeChatClient();
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp(
    { RATE_LIMIT_CHAT_PER_MIN: '1000' },
    { embeddingClient: embeddings, chatClient: chat },
  );
});
afterAll(() => t.close());
beforeEach(async () => {
  embeddings.reset();
  chat.reset();
  await t.reset();
});

type User = Awaited<ReturnType<typeof registerUser>>;

const MEALS = 'The meal allowance is ninety five dollars per day in London.';
const HOTELS = 'Hotel stays are reimbursed up to two hundred dollars per night.';
const QUESTION = 'What is the meal allowance per day in London?';

/** A document with one ready, active version whose chunks are embedded like the fake embeds queries. */
async function readyDoc(userId: string, title: string, contents: string[], pages?: number[]) {
  const pool = t.container.pool;
  const documentId = await seedDocument(pool, userId, title);
  const versionId = await seedVersion(pool, { documentId, userId, status: 'ready' });
  const chunkIds: string[] = [];
  for (const [i, content] of contents.entries()) {
    const page = pages?.[i] ?? i + 1;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO document_chunks (version_id, document_id, user_id, chunk_index, chunk_type, content,
         token_count, page_start, page_end, metadata, embedding)
       VALUES ($1, $2, $3, $4, 'text', $5, 10, $6, $6, '{}', $7::vector) RETURNING id`,
      // Non-adjacent indexes, so each chunk stays its own source.
      [versionId, documentId, userId, i * 10, content, page, toVectorParam(fakeEmbedding(content))],
    );
    chunkIds.push(rows[0]!.id);
  }
  await activate(pool, documentId, versionId);
  return { documentId, versionId, chunkIds };
}

async function newConversation(u: User, title?: string): Promise<string> {
  const res = await request(t.app)
    .post('/api/v1/conversations')
    .set(u.auth)
    .send(title ? { title } : {})
    .expect(201);
  return res.body.conversation.id as string;
}

const send = (u: User, conversationId: string, body: Record<string, unknown>) =>
  request(t.app).post(`/api/v1/conversations/${conversationId}/messages`).set(u.auth).send(body);

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(raw: string): SseEvent[] {
  return raw
    .split('\n\n')
    .filter((f) => f.startsWith('event:'))
    .map((frame) => {
      const [eventLine, dataLine] = frame.split('\n');
      return {
        event: eventLine!.slice('event: '.length),
        data: JSON.parse(dataLine!.slice('data: '.length)) as Record<string, unknown>,
      };
    });
}

async function sendSse(u: User, conversationId: string, body: Record<string, unknown>) {
  const res = await request(t.app)
    .post(`/api/v1/conversations/${conversationId}/messages`)
    .set(u.auth)
    .set('Accept', 'text/event-stream')
    .send(body)
    .buffer(true)
    .parse((r, cb) => {
      let raw = '';
      r.setEncoding('utf8');
      r.on('data', (c: string) => (raw += c));
      r.on('end', () => cb(null, raw));
    });
  return { res, events: parseSse(res.body as string) };
}

interface ListedMessage {
  role: string;
  status: string;
  content: string;
  error: { code: string } | null;
  citations: Record<string, unknown>[];
}

async function messages(u: User, conversationId: string) {
  const res = await request(t.app)
    .get(`/api/v1/conversations/${conversationId}/messages`)
    .set(u.auth)
    .expect(200);
  return res.body.items as ListedMessage[];
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000) {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const assistantStatus = async (id: string) =>
  (await t.container.pool.query<{ status: string }>(`SELECT status FROM messages WHERE id = $1`, [id]))
    .rows[0]?.status;

describe('conversations', () => {
  it('creates, lists (most recent first, paginated), gets and deletes', async () => {
    const u = await registerUser(t.app);
    const a = await newConversation(u, 'First');
    const b = await newConversation(u);

    const page1 = await request(t.app).get('/api/v1/conversations?limit=1').set(u.auth).expect(200);
    expect(page1.body.items.map((c: { id: string }) => c.id)).toEqual([b]);
    expect(page1.body.items[0].title).toBe('New conversation');
    const page2 = await request(t.app)
      .get(`/api/v1/conversations?limit=1&cursor=${page1.body.nextCursor as string}`)
      .set(u.auth)
      .expect(200);
    expect(page2.body.items.map((c: { id: string }) => c.id)).toEqual([a]);
    expect(page2.body.nextCursor).toBeNull();

    const got = await request(t.app).get(`/api/v1/conversations/${a}`).set(u.auth).expect(200);
    expect(got.body.conversation).toMatchObject({ id: a, title: 'First', lastMessageAt: null });

    await request(t.app).delete(`/api/v1/conversations/${a}`).set(u.auth).expect(204);
    await request(t.app).get(`/api/v1/conversations/${a}`).set(u.auth).expect(404);
  });

  it("returns 404 for every operation on another user's conversation", async () => {
    const owner = await registerUser(t.app);
    const other = await registerUser(t.app);
    await readyDoc(owner.userId, 'Travel', [MEALS]);
    const id = await newConversation(owner);
    chat.answer = () => 'Ninety five dollars [S1].';
    await send(owner, id, { content: QUESTION }).expect(200);

    const base = `/api/v1/conversations/${id}`;
    for (const res of [
      await request(t.app).get(base).set(other.auth),
      await request(t.app).get(`${base}/messages`).set(other.auth),
      await send(other, id, { content: QUESTION }),
      await request(t.app).delete(base).set(other.auth),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('CONVERSATION_NOT_FOUND');
    }
    const list = await request(t.app).get('/api/v1/conversations').set(other.auth).expect(200);
    expect(list.body.items).toEqual([]);
    expect(await messages(owner, id)).toHaveLength(2);
  });

  it('requires authentication and validates input', async () => {
    await request(t.app).get('/api/v1/conversations').expect(401);
    const u = await registerUser(t.app);
    const id = await newConversation(u);
    await send(u, id, { content: '   ' }).expect(400);
    await send(u, id, { content: 'x'.repeat(4001) }).expect(400);
    await send(u, id, { content: 'q', documentIds: ['not-a-uuid'] }).expect(400);
    await request(t.app).get('/api/v1/conversations/not-a-uuid').set(u.auth).expect(400);
  });

  it('deleting a conversation deletes its messages and citations', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => 'Ninety five dollars [S1].';
    await send(u, id, { content: QUESTION }).expect(200);
    await request(t.app).delete(`/api/v1/conversations/${id}`).set(u.auth).expect(204);
    const counts = await t.container.pool.query<{ m: number; c: number }>(
      `SELECT (SELECT count(*)::int FROM messages) AS m, (SELECT count(*)::int FROM message_citations) AS c`,
    );
    expect(counts.rows[0]).toEqual({ m: 0, c: 0 });
  });
});

describe('answering (JSON mode)', () => {
  it('answers with citations built from the database, never from model text', async () => {
    const u = await registerUser(t.app);
    const travel = await readyDoc(u.userId, 'Travel Handbook', [MEALS, HOTELS], [3, 4]);
    const id = await newConversation(u);
    chat.answer = () => 'The allowance is ninety five dollars per day [S1].';

    const res = await send(u, id, { content: QUESTION, userId: 'ignored-client-value' }).expect(200);
    const { userMessage, assistantMessage } = res.body;
    expect(userMessage).toMatchObject({ role: 'user', status: 'completed', content: QUESTION });
    expect(assistantMessage).toMatchObject({
      role: 'assistant',
      status: 'completed',
      content: 'The allowance is ninety five dollars per day [S1].',
      abstainReason: null,
    });
    expect(assistantMessage.citations).toEqual([
      {
        sourceIndex: 1,
        documentId: travel.documentId,
        documentTitle: 'Travel Handbook',
        versionId: travel.versionId,
        versionNumber: 1,
        pageStart: 3,
        pageEnd: 3,
        snippet: MEALS,
        chunkId: travel.chunkIds[0],
      },
    ]);

    // The prompt: system rules, then the sources inside <source> blocks with the question.
    const prompt = chat.streamCalls[0]!;
    expect(prompt.messages[0]).toEqual({ role: 'system', content: ANSWER_SYSTEM_PROMPT });
    expect(prompt.messages.at(-1)!.content).toContain(`<source id="S1" document="Travel Handbook" pages="3"`);
    expect(prompt.messages.at(-1)!.content).toContain(`Question: ${QUESTION}`);

    // Stored, listed in order, conversation titled from the first question.
    const listed = await messages(u, id);
    expect(listed.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(listed[1]!.citations).toEqual(assistantMessage.citations);
    const conv = await request(t.app).get(`/api/v1/conversations/${id}`).set(u.auth).expect(200);
    expect(conv.body.conversation.title).toBe(QUESTION);
    expect(conv.body.conversation.lastMessageAt).not.toBeNull();

    // Diagnostics and usage are stored (ids and scores only).
    const row = await t.container.pool.query<{
      retrieval: { selectedChunkIds: string[] };
      usage: Record<string, number>;
      latency_ms: number;
      model: string;
    }>(`SELECT retrieval, usage, latency_ms, model FROM messages WHERE id = $1`, [assistantMessage.id]);
    expect(row.rows[0]!.retrieval.selectedChunkIds).toContain(travel.chunkIds[0]);
    expect(JSON.stringify(row.rows[0]!.retrieval)).not.toContain('ninety five');
    expect(row.rows[0]!.usage).toMatchObject({ promptTokens: 300, completionTokens: 40 });
    expect(row.rows[0]!.usage.embeddingTokens).toBeGreaterThan(0);
    expect(row.rows[0]!.model).toBe(t.container.config.openai.chatModel);
  });

  it('strips markers for sources that were never given to the model', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => 'Ninety five dollars [S1][S7]. See also [S12].';
    const res = await send(u, id, { content: QUESTION }).expect(200);
    expect(res.body.assistantMessage.content).toBe('Ninety five dollars [S1]. See also.');
    expect(res.body.assistantMessage.citations.map((c: { sourceIndex: number }) => c.sourceIndex)).toEqual([
      1,
    ]);
  });

  it('abstains without calling the model when nothing relevant is retrieved', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS, HOTELS]);
    const id = await newConversation(u);
    const res = await send(u, id, { content: 'How do I reset my wifi router password?' }).expect(200);
    expect(res.body.assistantMessage).toMatchObject({
      status: 'abstained',
      abstainReason: 'low_similarity',
      content: ABSTAIN_TEXT.insufficient,
      citations: [],
    });
    expect(chat.streamCalls).toHaveLength(0);
  });

  it('abstains with no_documents when the user has nothing processed', async () => {
    const u = await registerUser(t.app);
    const id = await newConversation(u);
    const res = await send(u, id, { content: QUESTION }).expect(200);
    expect(res.body.assistantMessage).toMatchObject({
      status: 'abstained',
      abstainReason: 'no_documents',
      content: ABSTAIN_TEXT.no_documents,
    });
    expect(embeddings.calls).toHaveLength(0);
    expect(chat.streamCalls).toHaveLength(0);
  });

  it('abstains when the model reports INSUFFICIENT_CONTEXT', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => ['INSUFF', 'ICIENT_CON', 'TEXT'];
    const res = await send(u, id, { content: QUESTION }).expect(200);
    expect(res.body.assistantMessage).toMatchObject({
      status: 'abstained',
      abstainReason: 'model_insufficient',
      content: ABSTAIN_TEXT.insufficient,
      citations: [],
    });
  });

  it('discards an answer that cites nothing valid', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => 'It is probably about 100 dollars, see [S4].';
    const res = await send(u, id, { content: QUESTION }).expect(200);
    expect(res.body.assistantMessage).toMatchObject({
      status: 'abstained',
      abstainReason: 'no_valid_citations',
      content: ABSTAIN_TEXT.insufficient,
    });
    const stored = await t.container.pool.query(`SELECT content FROM messages WHERE role = 'assistant'`);
    expect(stored.rows[0].content).not.toContain('100 dollars');
  });

  it('rejects document ids the user does not own before storing anything', async () => {
    const u = await registerUser(t.app);
    const other = await registerUser(t.app);
    const foreign = await readyDoc(other.userId, 'Secret', [MEALS]);
    const id = await newConversation(u);
    const res = await send(u, id, { content: QUESTION, documentIds: [foreign.documentId] }).expect(404);
    expect(res.body.error.code).toBe('DOCUMENT_NOT_FOUND');
    expect(await messages(u, id)).toEqual([]);
    expect(embeddings.calls).toHaveLength(0);
  });

  it('only answers from the requested documents', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Meals', [MEALS]);
    const hotels = await readyDoc(u.userId, 'Hotels', [HOTELS]);
    const id = await newConversation(u);
    const res = await send(u, id, { content: QUESTION, documentIds: [hotels.documentId] }).expect(200);
    // The only in-scope document doesn't cover meals.
    expect(res.body.assistantMessage.status).toBe('abstained');
  });

  it('never retrieves another user’s chunks', async () => {
    const owner = await registerUser(t.app);
    const intruder = await registerUser(t.app);
    await readyDoc(owner.userId, 'Travel', [MEALS]);
    await readyDoc(intruder.userId, 'Unrelated', ['Parking permits are issued by the facilities team.']);
    const id = await newConversation(intruder);
    chat.answer = () => 'Ninety five dollars [S1].';
    const res = await send(intruder, id, { content: QUESTION }).expect(200);
    expect(res.body.assistantMessage.status).toBe('abstained');
    for (const call of chat.streamCalls) expect(JSON.stringify(call.messages)).not.toContain('ninety five');
  });

  it('uses history: earlier turns reach the rewriter and the prompt without old markers', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS, HOTELS]);
    const id = await newConversation(u);
    chat.answer = () => 'Ninety five dollars per day [S1].';
    await send(u, id, { content: QUESTION }).expect(200);

    chat.respond = () => 'hotel stays reimbursed per night limit';
    chat.answer = () => 'Up to two hundred dollars per night [S1].';
    const res = await send(u, id, { content: 'And for hotels?' }).expect(200);
    expect(res.body.assistantMessage.status).toBe('completed');
    expect(res.body.assistantMessage.citations[0].snippet).toBe(HOTELS);

    expect(chat.calls).toHaveLength(1); // rewriter only runs once there is history
    const answerPrompt = chat.streamCalls[1]!.messages;
    expect(answerPrompt.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(answerPrompt[2]!.content).toBe('Ninety five dollars per day.');
    // Title is kept from the first question.
    const conv = await request(t.app).get(`/api/v1/conversations/${id}`).set(u.auth);
    expect(conv.body.conversation.title).toBe(QUESTION);
  });

  it('records an upstream failure and returns a client-safe 502', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => new UpstreamError('unavailable', 500, 'upstream exploded: sk-secret');
    const res = await send(u, id, { content: QUESTION }).expect(502);
    expect(res.body.error.code).toBe('LLM_UPSTREAM_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('exploded');
    const listed = await messages(u, id);
    expect(listed.map((m) => [m.role, m.status])).toEqual([
      ['user', 'completed'],
      ['assistant', 'failed'],
    ]);
    expect(listed[1]!.error).toEqual({ code: 'LLM_UPSTREAM_ERROR' });
    // A failed turn doesn't block the next one.
    chat.answer = () => 'Ninety five dollars [S1].';
    await send(u, id, { content: QUESTION }).expect(200);
  });

  it('maps upstream rate limiting to 503', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => new UpstreamError('rate_limited', 429, 'slow down');
    const res = await send(u, id, { content: QUESTION }).expect(503);
    expect(res.body.error.code).toBe('LLM_RATE_LIMITED');
  });
});

describe('answering (SSE)', () => {
  it('streams meta → delta… → citations → done, and done.content is authoritative', async () => {
    const u = await registerUser(t.app);
    const travel = await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => ['Ninety five ', 'dollars [S1]', '[S5].'];

    const { res, events } = await sendSse(u, id, { content: QUESTION });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.headers['cache-control']).toContain('no-cache');

    const names = events.map((e) => e.event);
    expect(names[0]).toBe('meta');
    expect(names.slice(-2)).toEqual(['citations', 'done']);
    expect(names.slice(1, -2).every((n) => n === 'delta')).toBe(true);

    const streamed = events
      .filter((e) => e.event === 'delta')
      .map((e) => e.data.text)
      .join('');
    expect(streamed).toBe('Ninety five dollars [S1][S5].');
    const done = events.at(-1)!.data;
    expect(done).toMatchObject({
      status: 'completed',
      content: 'Ninety five dollars [S1].',
      abstainReason: null,
    });
    const citations = events.at(-2)!.data.citations as Record<string, unknown>[];
    expect(citations).toHaveLength(1);
    expect(citations[0]).toMatchObject({ sourceIndex: 1, documentId: travel.documentId, snippet: MEALS });

    const meta = events[0]!.data;
    expect(meta.conversationId).toBe(id);
    expect(done.messageId).toBe(meta.assistantMessageId);
    expect(await assistantStatus(meta.assistantMessageId as string)).toBe('completed');
  });

  it('never streams the INSUFFICIENT_CONTEXT sentinel', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => ['INSUFFICIENT', '_CONTEXT'];
    const { events } = await sendSse(u, id, { content: QUESTION });
    expect(events.map((e) => e.event)).toEqual(['meta', 'citations', 'done']);
    expect(events.at(-1)!.data).toMatchObject({ status: 'abstained', abstainReason: 'model_insufficient' });
  });

  it('streams an abstention without deltas when retrieval finds nothing', async () => {
    const u = await registerUser(t.app);
    const id = await newConversation(u);
    const { events } = await sendSse(u, id, { content: QUESTION });
    expect(events.map((e) => e.event)).toEqual(['meta', 'citations', 'done']);
    expect(events.at(-1)!.data).toMatchObject({ status: 'abstained', content: ABSTAIN_TEXT.no_documents });
  });

  it('ends with an error event when the model fails mid-stream', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => ['Ninety ', 'five'];
    chat.failMidStream = new UpstreamError('unavailable', undefined, 'connection reset');
    const { res, events } = await sendSse(u, id, { content: QUESTION });
    expect(res.status).toBe(200);
    expect(events.map((e) => e.event)).toEqual(['meta', 'delta', 'error']);
    expect(events.at(-1)!.data).toMatchObject({ code: 'LLM_UPSTREAM_ERROR' });
    expect(await assistantStatus(events[0]!.data.assistantMessageId as string)).toBe('failed');
  });

  it('request errors are plain JSON, before any stream is opened', async () => {
    const u = await registerUser(t.app);
    const { res } = await sendSse(u, '00000000-0000-4000-8000-000000000000', { content: QUESTION });
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
  });
});

describe('concurrency and cancellation', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = t.app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('rejects a second message while an answer is being generated (409), then accepts again', async () => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    const gate = deferred();
    chat.hold = gate.promise;
    chat.answer = () => 'Ninety five dollars [S1].';

    const first = send(u, id, { content: QUESTION }).then((r) => r);
    await waitFor(() => chat.streamCalls.length === 1);
    const second = await send(u, id, { content: 'Another question?' }).expect(409);
    expect(second.body.error.code).toBe('GENERATION_IN_PROGRESS');

    // Other conversations are not blocked.
    const otherConv = await newConversation(u);
    chat.hold = undefined;
    await send(u, otherConv, { content: QUESTION }).expect(200);

    gate.resolve();
    expect((await first).status).toBe(200);
    await send(u, id, { content: QUESTION }).expect(200);
    // The rejected message left nothing behind.
    expect((await messages(u, id)).map((m) => m.content)).not.toContain('Another question?');
  });

  it.each([
    ['throws on abort', false],
    ['ends quietly on abort, like the OpenAI SDK', true],
  ])('cancels generation when the client disconnects (model %s)', async (_label, quiet) => {
    const u = await registerUser(t.app);
    await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.hold = new Promise<void>(() => undefined); // the model never finishes on its own
    chat.endQuietlyOnAbort = quiet;
    // Already cited before the cut: must still not be stored as an answer.
    chat.answer = () => ['Ninety five dollars [S1]', ' and more.'];

    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/conversations/${id}/messages`, {
      method: 'POST',
      headers: { ...u.auth, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ content: QUESTION }),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    let raw = '';
    while (!raw.includes('event: delta')) raw += new TextDecoder().decode((await reader.read()).value);
    const meta = parseSse(raw)[0]!.data;
    ac.abort();

    await waitFor(async () => (await assistantStatus(meta.assistantMessageId as string)) === 'cancelled');
    expect(chat.aborted).toBe(1);
    const stored = await t.container.pool.query(`SELECT content FROM messages WHERE id = $1`, [
      meta.assistantMessageId,
    ]);
    expect(stored.rows[0].content).toBe(''); // unvalidated partial text is not kept
    // The conversation is free again.
    chat.hold = undefined;
    chat.answer = () => 'Ninety five dollars [S1].';
    await send(u, id, { content: QUESTION }).expect(200);
  });
});

describe('deletion', () => {
  it('deleting a cited document redacts the answer and removes its citations', async () => {
    const u = await registerUser(t.app);
    const travel = await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => 'Ninety five dollars [S1].';
    await send(u, id, { content: QUESTION }).expect(200);

    await request(t.app).delete(`/api/v1/documents/${travel.documentId}`).set(u.auth).expect(204);
    const listed = await messages(u, id);
    expect(listed[0]).toMatchObject({ role: 'user', content: QUESTION });
    expect(listed[1]).toMatchObject({ status: 'redacted', content: REDACTED_ANSWER, citations: [] });
  });

  it('an answer finishing after its source was deleted is stored redacted', async () => {
    const u = await registerUser(t.app);
    const travel = await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    const gate = deferred();
    chat.hold = gate.promise;
    chat.answer = () => ['Ninety five ', 'dollars [S1].'];

    const pending = send(u, id, { content: QUESTION }).then((r) => r);
    await waitFor(() => chat.streamCalls.length === 1);
    await request(t.app).delete(`/api/v1/documents/${travel.documentId}`).set(u.auth).expect(204);
    gate.resolve();

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.assistantMessage).toMatchObject({
      status: 'redacted',
      content: REDACTED_ANSWER,
      citations: [],
    });
    const cites = await t.container.pool.query(`SELECT count(*)::int AS n FROM message_citations`);
    expect(cites.rows[0].n).toBe(0);
  });

  it('a superseded source keeps its citation snapshot with chunkId null', async () => {
    const u = await registerUser(t.app);
    const travel = await readyDoc(u.userId, 'Travel', [MEALS]);
    const id = await newConversation(u);
    chat.answer = () => 'Ninety five dollars [S1].';
    await send(u, id, { content: QUESTION }).expect(200);

    // Simulate supersede: the old version's chunks are purged.
    await t.container.pool.query(`DELETE FROM document_chunks WHERE version_id = $1`, [travel.versionId]);
    const listed = await messages(u, id);
    expect(listed[1]!.citations[0]).toMatchObject({ chunkId: null, snippet: MEALS, versionNumber: 1 });
  });
});

describe('generation timeout', () => {
  let slow: TestApp;
  const slowChat = new FakeChatClient();
  beforeAll(async () => {
    slow = await createTestApp(
      { OPENAI_CHAT_TIMEOUT_MS: '1000' }, // hard cap = 2s
      { embeddingClient: new FakeEmbeddingClient(), chatClient: slowChat },
    );
  });
  afterAll(() => slow.close());

  it.each([false, true])(
    'fails a generation that exceeds the hard cap with 504 (quiet end: %s)',
    async (quiet) => {
      const u = await registerUser(slow.app);
      const pool = slow.container.pool;
      const documentId = await seedDocument(pool, u.userId, 'Travel');
      const versionId = await seedVersion(pool, { documentId, userId: u.userId });
      await pool.query(
        `INSERT INTO document_chunks (version_id, document_id, user_id, chunk_index, chunk_type, content,
         token_count, page_start, page_end, embedding) VALUES ($1, $2, $3, 0, 'text', $4, 10, 1, 1, $5::vector)`,
        [versionId, documentId, u.userId, MEALS, toVectorParam(fakeEmbedding(MEALS))],
      );
      await activate(pool, documentId, versionId);
      const conv = await request(slow.app).post('/api/v1/conversations').set(u.auth).send({}).expect(201);
      slowChat.reset();
      slowChat.hold = new Promise<void>(() => undefined);
      slowChat.endQuietlyOnAbort = quiet;
      slowChat.answer = () => ['Ninety five dollars [S1]', '.'];

      const res = await request(slow.app)
        .post(`/api/v1/conversations/${conv.body.conversation.id as string}/messages`)
        .set(u.auth)
        .send({ content: QUESTION })
        .expect(504);
      expect(res.body.error.code).toBe('LLM_TIMEOUT');
      const row = await pool.query(`SELECT status, error_code FROM messages WHERE role = 'assistant'`);
      expect(row.rows[0]).toEqual({ status: 'failed', error_code: 'LLM_TIMEOUT' });
    },
    10_000,
  );
});
