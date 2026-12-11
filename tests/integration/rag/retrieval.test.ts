import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { toVectorParam } from '../../../src/infrastructure/db/vector.js';
import { RetrievalRepository } from '../../../src/modules/rag/retrieval.repository.js';
import type { RetrievalResult } from '../../../src/modules/rag/rag.types.js';
import { FakeChatClient } from '../../fakes/FakeChatClient.js';
import { fakeEmbedding, FakeEmbeddingClient } from '../../fakes/FakeEmbeddingClient.js';
import { createTestApp, type TestApp } from '../../helpers/app.js';
import { activate, seedDocument, seedUser, seedVersion, unitVector } from '../../helpers/db.js';

const embeddings = new FakeEmbeddingClient();
const chat = new FakeChatClient();
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({}, { embeddingClient: embeddings, chatClient: chat });
});
afterAll(() => t.close());
beforeEach(async () => {
  embeddings.reset();
  chat.reset();
  await t.reset();
});

interface ChunkSeed {
  content: string;
  index?: number;
  page?: number;
  type?: 'text' | 'table';
  embedding?: number[];
}

async function addChunks(userId: string, documentId: string, versionId: string, chunks: ChunkSeed[]) {
  const ids: string[] = [];
  for (const [i, c] of chunks.entries()) {
    const { rows } = await t.container.pool.query<{ id: string }>(
      `INSERT INTO document_chunks (version_id, document_id, user_id, chunk_index, chunk_type, content,
         token_count, page_start, page_end, metadata, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, 10, $7, $7, $8, $9::vector) RETURNING id`,
      [
        versionId,
        documentId,
        userId,
        c.index ?? i,
        c.type ?? 'text',
        c.content,
        c.page ?? 1,
        { headingPath: ['Policy'] },
        toVectorParam(c.embedding ?? fakeEmbedding(c.content)),
      ],
    );
    ids.push(rows[0]!.id);
  }
  return ids;
}

/** A document with one ready, active version holding `chunks`. */
async function readyDoc(userId: string, title: string, chunks: ChunkSeed[]) {
  const documentId = await seedDocument(t.container.pool, userId, title);
  const versionId = await seedVersion(t.container.pool, { documentId, userId, status: 'ready' });
  const chunkIds = await addChunks(userId, documentId, versionId, chunks);
  await activate(t.container.pool, documentId, versionId);
  return { documentId, versionId, chunkIds };
}

const retrieve = (
  userId: string,
  question: string,
  extra: { documentIds?: string[]; history?: never[] } = {},
) => t.container.retrievalService.retrieve({ userId, question, history: [], ...extra });

const answerable = (r: RetrievalResult) => {
  if (r.kind !== 'answerable') throw new Error(`expected answerable, got abstain:${r.reason}`);
  return r;
};

const MEALS = 'The meal allowance is ninety five dollars per day in London.';
const HOTELS = 'Hotel stays are reimbursed up to two hundred dollars per night.';

describe('retrieval: evidence gates', () => {
  it('abstains with no_documents, without calling the embedding API, when the user has no ready documents', async () => {
    const u = await seedUser(t.container.pool);
    await expect(retrieve(u, 'What is the meal allowance?')).resolves.toMatchObject({
      kind: 'abstain',
      reason: 'no_documents',
    });

    // Only processing / failed documents: still nothing searchable.
    const d1 = await seedDocument(t.container.pool, u, 'Pending');
    await seedVersion(t.container.pool, { documentId: d1, userId: u, status: 'processing' });
    const d2 = await seedDocument(t.container.pool, u, 'Broken');
    await seedVersion(t.container.pool, { documentId: d2, userId: u, status: 'failed' });
    await expect(retrieve(u, 'What is the meal allowance?')).resolves.toMatchObject({
      reason: 'no_documents',
    });
    expect(embeddings.calls).toHaveLength(0);
  });

  it('returns cited-ready sources for an answerable question', async () => {
    const u = await seedUser(t.container.pool);
    const doc = await readyDoc(u, 'Travel Handbook', [
      { content: HOTELS, page: 2 },
      { content: MEALS, page: 3, index: 7 },
    ]);

    const r = answerable(await retrieve(u, 'What is the meal allowance per day in London?'));

    expect(r.context.sources[0]).toMatchObject({
      id: 'S1',
      chunkIds: [doc.chunkIds[1]],
      documentId: doc.documentId,
      versionId: doc.versionId,
      documentTitle: 'Travel Handbook',
      pageStart: 3,
      content: MEALS,
    });
    expect(r.context.text).toContain(
      '<source id="S1" document="Travel Handbook" pages="3" type="text" section="Policy">',
    );
    expect(r.diagnostics).toMatchObject({
      rewritten: false,
      query: 'What is the meal allowance per day in London?',
    });
    expect(r.diagnostics.bestSimilarity).toBeGreaterThan(0.3);
    expect(r.diagnostics.selectedChunkIds).toContain(doc.chunkIds[1]);
    expect(r.diagnostics.usage.embeddingTokens).toBeGreaterThan(0);
    expect(JSON.stringify(r.diagnostics)).not.toContain('ninety five'); // ids and scores only
  });

  it('abstains with low_similarity when nothing is related to the question', async () => {
    const u = await seedUser(t.container.pool);
    await readyDoc(u, 'Travel Handbook', [{ content: MEALS }, { content: HOTELS }]);

    const r = await retrieve(u, 'Who painted the Mona Lisa?');
    expect(r).toMatchObject({ kind: 'abstain', reason: 'low_similarity' });
    expect(r.diagnostics.bestSimilarity).toBeLessThan(0.3);
  });

  it('does not treat one shared word as evidence (bare follow-up without history)', async () => {
    const u = await seedUser(t.container.pool);
    await readyDoc(u, 'Travel Handbook', [
      {
        content: 'Hotels are $220 per night in major cities and $150 elsewhere.',
        embedding: unitVector(1400),
      },
    ]);
    const r = await retrieve(u, 'And elsewhere?');
    expect(r).toMatchObject({
      kind: 'abstain',
      reason: 'low_similarity',
      diagnostics: { strongTextMatch: false },
    });
    expect(r.diagnostics.candidates[0]!.textRank).toBe(1); // it WAS a keyword hit, just not strong evidence
  });

  it('keyword search rescues an exact identifier lookup that embeddings miss', async () => {
    const u = await seedUser(t.container.pool);
    // Embedding deliberately unrelated to the text, as happens with codes and table figures.
    const doc = await readyDoc(u, 'Contracts', [
      { content: 'Clause XJ-4471 covers contractor overtime rates.', embedding: unitVector(1500) },
      { content: HOTELS },
    ]);

    const r = answerable(await retrieve(u, 'XJ-4471 contractor'));
    expect(r.diagnostics.strongTextMatch).toBe(true);
    expect(r.context.sources.map((s) => s.chunkIds[0])).toEqual([doc.chunkIds[0]]);
    const top = r.diagnostics.candidates.find((c) => c.chunkId === doc.chunkIds[0])!;
    expect(top.textRank).toBe(1);
    expect(top.similarity).toBeLessThan(0.3);
  });

  it('rewrites follow-ups using history, and searches with the standalone query', async () => {
    const u = await seedUser(t.container.pool);
    await readyDoc(u, 'Travel Handbook', [{ content: MEALS }, { content: HOTELS }]);
    chat.respond = () => 'hotel stay reimbursement limit per night';

    const r = answerable(
      await t.container.retrievalService.retrieve({
        userId: u,
        question: 'And for hotels?',
        history: [
          { role: 'user', content: 'What is the meal allowance?' },
          { role: 'assistant', content: 'Ninety five dollars per day [S1].' },
        ],
      }),
    );
    expect(chat.calls).toHaveLength(1);
    expect(embeddings.calls[0]).toEqual(['hotel stay reimbursement limit per night']);
    expect(r.diagnostics).toMatchObject({
      rewritten: true,
      query: 'hotel stay reimbursement limit per night',
    });
    expect(r.context.sources[0]!.content).toBe(HOTELS);
  });
});

describe('retrieval: isolation and versioning (enforced in SQL)', () => {
  it("never returns another user's chunks, even with identical content", async () => {
    const a = await seedUser(t.container.pool);
    const b = await seedUser(t.container.pool);
    const docA = await readyDoc(a, 'A handbook', [{ content: MEALS }]);
    const docB = await readyDoc(b, 'B handbook', [{ content: MEALS }]);

    const rb = answerable(await retrieve(b, 'meal allowance per day in London'));
    expect(rb.context.sources.map((s) => s.documentId)).toEqual([docB.documentId]);
    expect(rb.diagnostics.candidates.map((c) => c.documentId)).toEqual([docB.documentId]);

    // Repository level: no query path returns A's rows for B.
    const repo = new RetrievalRepository(t.container.pool);
    const args = { userId: b, embedding: fakeEmbedding(MEALS), documentIds: null, limit: 50 };
    const all = [...(await repo.vectorSearch(args)), ...(await repo.textSearch({ ...args, query: MEALS }))];
    expect(new Set(all.map((h) => h.documentId))).toEqual(new Set([docB.documentId]));
    expect(all.some((h) => h.chunkId === docA.chunkIds[0])).toBe(false);
  });

  it("rejects document filters that name another user's (or a missing) document with 404", async () => {
    const a = await seedUser(t.container.pool);
    const b = await seedUser(t.container.pool);
    const docA = await readyDoc(a, 'A', [{ content: MEALS }]);
    const docB = await readyDoc(b, 'B', [{ content: MEALS }]);

    for (const documentIds of [[docA.documentId], [docB.documentId, docA.documentId], [randomUUID()]]) {
      await expect(retrieve(b, 'meal allowance', { documentIds })).rejects.toMatchObject({
        status: 404,
        code: 'DOCUMENT_NOT_FOUND',
      });
    }
    expect(embeddings.calls).toHaveLength(0);
  });

  it('narrows the search to the requested documents', async () => {
    const u = await seedUser(t.container.pool);
    const meals = await readyDoc(u, 'Meals', [{ content: MEALS }]);
    const hotels = await readyDoc(u, 'Hotels', [{ content: `${HOTELS} Meals are not covered here.` }]);

    const r = answerable(await retrieve(u, 'meal allowance per day', { documentIds: [hotels.documentId] }));
    expect(new Set(r.diagnostics.candidates.map((c) => c.documentId))).toEqual(new Set([hotels.documentId]));
    expect(r.context.sources.every((s) => s.documentId !== meals.documentId)).toBe(true);
  });

  it('searches only the active ready version: never superseded, processing or failed versions', async () => {
    const u = await seedUser(t.container.pool);
    const pool = t.container.pool;
    const documentId = await seedDocument(pool, u, 'Policy');
    const v1 = await seedVersion(pool, { documentId, userId: u, versionNumber: 1, status: 'superseded' });
    const v2 = await seedVersion(pool, { documentId, userId: u, versionNumber: 2, status: 'ready' });
    const v3 = await seedVersion(pool, { documentId, userId: u, versionNumber: 3, status: 'processing' });
    const v4 = await seedVersion(pool, { documentId, userId: u, versionNumber: 4, status: 'failed' });
    // Defense in depth: stale chunks that should never exist are still unreachable. Their text
    // matches the question EXACTLY, so any leak would rank first.
    const question = 'What is the meal allowance in London?';
    await addChunks(u, documentId, v1, [{ content: question }]);
    const [current] = await addChunks(u, documentId, v2, [{ content: 'Meals: thirty dollars a day.' }]);
    await addChunks(u, documentId, v3, [{ content: question }]);
    await addChunks(u, documentId, v4, [{ content: question }]);
    await activate(pool, documentId, v2);

    const r = await retrieve(u, question);
    expect(r.diagnostics.candidates.map((c) => c.chunkId)).toEqual([current]);

    // And when the active pointer moves, the old version's chunks drop out in the same instant.
    await activate(pool, documentId, v1);
    await pool.query(`UPDATE document_versions SET status = 'ready' WHERE id = $1`, [v1]);
    const r2 = await retrieve(u, question);
    expect(r2.diagnostics.candidates.every((c) => c.chunkId !== current)).toBe(true);
  });
});

describe('retrieval: vector search recall with many tenants', () => {
  it("returns the user's exact nearest neighbours despite thousands of other users' chunks", async () => {
    const pool = t.container.pool;
    const rand = (seed: number) => {
      let s = seed;
      return () =>
        ((s = Math.imul(s ^ (s >>> 15), 2246822507) ^ Math.imul(s ^ (s >>> 13), 3266489909)) >>> 0) / 2 ** 32;
    };
    const vec = (r: () => number) => {
      const v = Array.from({ length: 1536 }, () => r() - 0.5);
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    };
    const r = rand(42);

    // 40 other users × 50 chunks, inserted in bulk.
    for (let u = 0; u < 40; u++) {
      const other = await seedUser(pool);
      const d = await seedDocument(pool, other, 'Other');
      const v = await seedVersion(pool, { documentId: d, userId: other });
      await pool.query(
        `INSERT INTO document_chunks (version_id, document_id, user_id, chunk_index, chunk_type, content, token_count,
           page_start, page_end, embedding)
         SELECT $1, $2, $3, i, 'text', 'other ' || i, 1, 1, 1, (e)::vector
           FROM unnest($4::text[]) WITH ORDINALITY AS t(e, i)`,
        [v, d, other, Array.from({ length: 50 }, () => toVectorParam(vec(r)))],
      );
      await activate(pool, d, v);
    }
    const me = await seedUser(pool);
    const mine = Array.from({ length: 30 }, () => vec(r));
    const doc = await readyDoc(
      me,
      'Mine',
      mine.map((embedding, i) => ({ content: `mine ${i}`, embedding })),
    );

    const query = vec(r);
    const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
    const expected = mine
      .map((e, i) => ({ id: doc.chunkIds[i]!, sim: dot(e, query) }))
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 10);

    const hits = await new RetrievalRepository(pool).vectorSearch({
      userId: me,
      embedding: query,
      documentIds: null,
      limit: 10,
    });
    expect(hits.map((h) => h.chunkId)).toEqual(expected.map((e) => e.id));
    hits.forEach((h, i) => expect(h.similarity).toBeCloseTo(expected[i]!.sim, 5));
  });
});
