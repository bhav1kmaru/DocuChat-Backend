import { beforeEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '../../../src/infrastructure/openai/errors.js';
import type { ChunkDraft } from '../../../src/modules/ingestion/chunking/chunker.js';
import { Embedder, embeddingInput } from '../../../src/modules/ingestion/embedder.js';
import { IngestionErrorCode, PermanentIngestionError } from '../../../src/modules/ingestion/errors.js';
import { fakeEmbedding, FakeEmbeddingClient } from '../../fakes/FakeEmbeddingClient.js';

const draft = (i: number, over: Partial<ChunkDraft> = {}): ChunkDraft => ({
  chunkIndex: i,
  chunkType: 'text',
  content: `chunk number ${i}`,
  tokenCount: 4,
  pageStart: 1,
  pageEnd: 1,
  metadata: { headingPath: [] },
  ...over,
});

const client = new FakeEmbeddingClient();
beforeEach(() => client.reset());

describe('embeddingInput', () => {
  it('prefixes content with document title, section path and pages', () => {
    const chunk = draft(0, {
      content: 'Meals are capped at $75.',
      pageStart: 3,
      pageEnd: 4,
      metadata: { headingPath: ['Expense Policy', 'Meals'] },
    });
    expect(embeddingInput('Handbook\n2024', chunk)).toBe(
      'Document: Handbook 2024\nSection: Expense Policy > Meals\nPage: 3-4\n\nMeals are capped at $75.',
    );
    expect(embeddingInput('T', draft(1))).toBe('Document: T\nPage: 1\n\nchunk number 1');
  });
});

describe('Embedder', () => {
  it('embeds in order-preserving batches and sums billed tokens', async () => {
    const chunks = Array.from({ length: 250 }, (_, i) => draft(i));
    const res = await new Embedder(client, { batchSize: 100 }).embedChunks(chunks, { title: 'Doc' });

    expect(client.calls.map((c) => c.length)).toEqual([100, 100, 50]);
    expect(res.chunks).toHaveLength(250);
    res.chunks.forEach((c, i) => {
      expect(c.chunkIndex).toBe(i);
      expect(c.content).toBe(`chunk number ${i}`); // stored content excludes the header
      expect(c.embedding).toEqual(fakeEmbedding(embeddingInput('Doc', chunks[i]!)));
    });
    const expectedTokens = client.calls.flat().reduce((n, s) => n + Math.ceil(s.length / 4), 0);
    expect(res.tokens).toBe(expectedTokens);
  });

  it('also caps batches by estimated tokens', async () => {
    const chunks = Array.from({ length: 10 }, (_, i) => draft(i, { tokenCount: 900 }));
    await new Embedder(client, { batchSize: 100, maxBatchTokens: 3000 }).embedChunks(chunks, { title: 'D' });
    expect(client.calls.map((c) => c.length)).toEqual([3, 3, 3, 1]);
  });

  it('does not call the API for zero chunks', async () => {
    await expect(new Embedder(client, { batchSize: 10 }).embedChunks([], { title: 'D' })).resolves.toEqual({
      chunks: [],
      tokens: 0,
    });
    expect(client.calls).toHaveLength(0);
  });

  it('rethrows retryable upstream errors unchanged (the job is retried)', async () => {
    const err = new UpstreamError('rate_limited', 429, 'slow down');
    client.failWith = () => err;
    await expect(
      new Embedder(client, { batchSize: 10 }).embedChunks([draft(0)], { title: 'D' }),
    ).rejects.toBe(err);
  });

  it('turns non-retryable upstream errors into a permanent failure', async () => {
    client.failWith = () => new UpstreamError('rejected', 400, 'bad input');
    const p = new Embedder(client, { batchSize: 10 }).embedChunks([draft(0)], { title: 'D' });
    await expect(p).rejects.toBeInstanceOf(PermanentIngestionError);
    await expect(p).rejects.toMatchObject({ code: IngestionErrorCode.PROCESSING_FAILED });
  });

  it('rejects responses with the wrong number of vectors or wrong dimensions (transient)', async () => {
    const e = new Embedder(client, { batchSize: 10 });
    client.tamper = (r) => ({ ...r, vectors: r.vectors.slice(1) });
    await expect(e.embedChunks([draft(0), draft(1)], { title: 'D' })).rejects.toThrow(
      /1 vectors for 2 inputs/,
    );

    client.tamper = (r) => ({ ...r, vectors: r.vectors.map((v) => v.slice(0, 10)) });
    await expect(e.embedChunks([draft(0)], { title: 'D' })).rejects.toThrow(/invalid vector/);

    client.tamper = (r) => ({ ...r, vectors: r.vectors.map((v) => v.map(() => Number.NaN)) });
    await expect(e.embedChunks([draft(0)], { title: 'D' })).rejects.toThrow(/invalid vector/);
  });

  it('stops between batches once aborted', async () => {
    const ac = new AbortController();
    client.failWith = (i) => {
      if (i === 0) ac.abort(new Error('timed out'));
      return undefined;
    };
    const chunks = Array.from({ length: 3 }, (_, i) => draft(i));
    await expect(
      new Embedder(client, { batchSize: 1 }).embedChunks(chunks, { title: 'D' }, ac.signal),
    ).rejects.toThrow('timed out');
    expect(client.calls).toHaveLength(1);
  });
});
