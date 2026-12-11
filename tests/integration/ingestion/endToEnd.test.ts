import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '../../../src/infrastructure/openai/errors.js';
import { CHUNKER_VERSION } from '../../../src/modules/ingestion/chunking/chunker.js';
import { EMBEDDING_INPUT_VERSION, embeddingInput } from '../../../src/modules/ingestion/embedder.js';
import { deferred, fakeEmbedding, FakeEmbeddingClient } from '../../fakes/FakeEmbeddingClient.js';
import { createTestApp, registerUser, type TestApp } from '../../helpers/app.js';
import { retrievableContents, waitFor } from '../../helpers/ingestion.js';
import { buildPdf, encryptedPdf } from '../../helpers/pdfFactory.js';

const fake = new FakeEmbeddingClient();
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ MAX_CHUNKS_PER_VERSION: '20' }, { embeddingClient: fake });
});
afterAll(() => t.close());
beforeEach(async () => {
  fake.reset();
  await t.reset();
});

const q = <T extends object>(sql: string, params: unknown[] = []) =>
  t.container.pool.query<T>(sql, params).then((r) => r.rows);

type Auth = { Authorization: string };
type User = { auth: Auth; userId: string };

async function upload(u: User, file: Buffer | Uint8Array, name: string, documentId?: string) {
  const url = documentId ? `/api/v1/documents/${documentId}/versions` : '/api/v1/documents';
  const res = await request(t.app).post(url).set(u.auth).attach('file', Buffer.from(file), name).expect(202);
  const job = {
    documentId: res.body.document.id as string,
    versionId: res.body.version.id as string,
    userId: u.userId,
  };
  return { ...job, job };
}

const run = (job: { versionId: string; documentId: string; userId: string }, isFinal = false) =>
  t.container.ingestionPipeline.run(job, { isFinal });

const versionRow = async (id: string) =>
  (
    await q<{
      status: string;
      processing_stage: string | null;
      error_code: string | null;
      chunk_count: number | null;
      page_count: number | null;
      embedding_model: string | null;
      embedding_dimensions: number | null;
      embedding_tokens: number;
      parser_version: string | null;
      processing_config: Record<string, unknown>;
      attempt_count: number;
      storage_key: string;
    }>(`SELECT * FROM document_versions WHERE id = $1`, [id])
  )[0];

const chunksOf = (versionId: string) =>
  q<{
    chunk_index: number;
    chunk_type: string;
    content: string;
    page_start: number;
    page_end: number;
    token_count: number;
    metadata: { headingPath: string[]; tableHeader?: string[] };
  }>(
    `SELECT chunk_index, chunk_type, content, page_start, page_end, token_count, metadata
       FROM document_chunks WHERE version_id = $1 ORDER BY chunk_index`,
    [versionId],
  );

const HANDBOOK_MD = `# Employee Handbook

## Travel

Flights must be booked through the travel portal. Economy class applies to trips under six hours.

## Meals

| Meal | Limit |
| --- | --- |
| Breakfast | $20 |
| Dinner | $50 |
`;

describe('ingestion end to end (real parse → chunk → embed → commit)', () => {
  it('ingests a Markdown document into retrievable, embedded, cited-ready chunks', async () => {
    const u = await registerUser(t.app);
    const { documentId, versionId, job } = await upload(u, Buffer.from(HANDBOOK_MD), 'handbook.md');

    await expect(run(job)).resolves.toBe('activated');

    expect(await versionRow(versionId)).toMatchObject({
      status: 'ready',
      processing_stage: null,
      chunk_count: 2,
      page_count: 1,
      embedding_model: 'fake-embedding',
      embedding_dimensions: 1536,
      parser_version: 'text-1',
      processing_config: {
        chunker: CHUNKER_VERSION,
        tokenizer: 'cl100k_base',
        chunkSizeTokens: 700,
        chunkOverlapTokens: 100,
        tableMaxTokens: 1000,
        embeddingInput: EMBEDDING_INPUT_VERSION,
      },
    });
    expect((await versionRow(versionId))!.embedding_tokens).toBeGreaterThan(0);

    const chunks = await chunksOf(versionId);
    expect(chunks).toMatchObject([
      {
        chunk_index: 0,
        chunk_type: 'text',
        content:
          'Employee Handbook\n\nTravel\n\nFlights must be booked through the travel portal. Economy class applies to trips under six hours.',
        page_start: 1,
        page_end: 1,
        metadata: { headingPath: ['Employee Handbook', 'Travel'] },
      },
      {
        chunk_index: 1,
        chunk_type: 'table',
        content: 'Meals\n| Meal | Limit |\n| --- | --- |\n| Breakfast | $20 |\n| Dinner | $50 |',
        metadata: { headingPath: ['Employee Handbook', 'Meals'], tableHeader: ['Meal', 'Limit'] },
      },
    ]);
    for (const c of chunks) expect(c.token_count).toBeGreaterThan(0);

    // The embedded text carries the contextual header; the stored vector is exactly its embedding.
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]![0]).toBe(
      'Document: handbook\nSection: Employee Handbook > Travel\nPage: 1\n\n' + chunks[0]!.content,
    );
    const expected = fakeEmbedding(
      embeddingInput('handbook', {
        chunkIndex: 0,
        chunkType: 'text',
        content: chunks[0]!.content,
        tokenCount: chunks[0]!.token_count,
        pageStart: 1,
        pageEnd: 1,
        metadata: { headingPath: ['Employee Handbook', 'Travel'] },
      }),
    );
    const [dist] = await q<{ d: number }>(
      `SELECT embedding <=> $2::vector AS d FROM document_chunks WHERE version_id = $1 AND chunk_index = 0`,
      [versionId, `[${expected.join(',')}]`],
    );
    expect(dist!.d).toBeLessThan(1e-6);

    const status = await request(t.app).get(`/api/v1/documents/${documentId}/status`).set(u.auth).expect(200);
    expect(status.body).toMatchObject({
      status: 'ready',
      activeVersion: { id: versionId, versionNumber: 1 },
    });
  });

  it('ingests a multi-page PDF with correct page numbers and a reconstructed table', async () => {
    const pdf = await buildPdf([
      (p) => {
        p.text('Regional Results', 72, 60, 20);
        p.lines(['Revenue grew in every region this year, led by Asia Pacific.'], 72, 100);
      },
      (p) => {
        p.lines(['Revenue by region is shown below.'], 72, 80);
        [
          ['Region', 'Q1', 'Q2'],
          ['North America', '1,200', '1,450'],
          ['Europe', '980', '1,010'],
          ['Asia Pacific', '75', '310'],
        ].forEach((r, i) => {
          const top = 120 + i * 18;
          p.text(r[0]!, 72, top).textRight(r[1]!, 300, top).textRight(r[2]!, 400, top);
        });
      },
    ]);
    const u = await registerUser(t.app);
    const { versionId, job } = await upload(u, pdf, 'results.pdf');

    await expect(run(job)).resolves.toBe('activated');
    expect(await versionRow(versionId)).toMatchObject({ page_count: 2, parser_version: 'pdfjs-6/layout-1' });

    const chunks = await chunksOf(versionId);
    expect(chunks.map((c) => [c.chunk_type, c.page_start, c.page_end])).toEqual([
      ['text', 1, 2],
      ['table', 2, 2],
    ]);
    expect(chunks[0]!.content).toContain('Revenue grew in every region');
    expect(chunks[1]!.content).toBe(
      '| Region | Q1 | Q2 |\n| --- | --- | --- |\n| North America | 1,200 | 1,450 |\n| Europe | 980 | 1,010 |\n| Asia Pacific | 75 | 310 |',
    );
  });

  it('fails permanently, without retries, when a document exceeds the chunk limit', async () => {
    const u = await registerUser(t.app);
    const text = Array.from({ length: 30 }, (_, i) => `# Section ${i}\n\nBody text for section ${i}.`).join(
      '\n\n',
    );
    const { versionId, job } = await upload(u, Buffer.from(text), 'big.md');

    await expect(run(job)).resolves.toBe('failed');
    expect(await versionRow(versionId)).toMatchObject({
      status: 'failed',
      error_code: 'DOCUMENT_TOO_COMPLEX',
    });
    expect(fake.calls).toHaveLength(0); // never paid for embeddings
  });
});

describe('ingestion end to end: embedding failures', () => {
  it('retries a rate-limited embedding call and succeeds on the next attempt', async () => {
    const u = await registerUser(t.app);
    const { versionId, job } = await upload(u, Buffer.from(HANDBOOK_MD), 'handbook.md');

    fake.failWith = () => new UpstreamError('rate_limited', 429, 'slow down');
    await expect(run(job)).rejects.toBeInstanceOf(UpstreamError);
    expect(await versionRow(versionId)).toMatchObject({ status: 'processing', attempt_count: 1 });
    expect(await chunksOf(versionId)).toEqual([]);

    fake.failWith = undefined;
    await expect(run(job)).resolves.toBe('activated');
    expect(await versionRow(versionId)).toMatchObject({ status: 'ready', attempt_count: 2, chunk_count: 2 });
  });

  it('marks the version failed once the final attempt also hits a transient error', async () => {
    const u = await registerUser(t.app);
    const { versionId, job } = await upload(u, Buffer.from(HANDBOOK_MD), 'handbook.md');
    fake.failWith = () => new UpstreamError('unavailable', 503, 'down');
    await expect(run(job, true)).rejects.toBeInstanceOf(UpstreamError);
    expect(await versionRow(versionId)).toMatchObject({ status: 'failed', error_code: 'PROCESSING_FAILED' });
  });

  it('fails at once on a non-retryable embedding error (e.g. bad API key)', async () => {
    const u = await registerUser(t.app);
    const { versionId, job } = await upload(u, Buffer.from(HANDBOOK_MD), 'handbook.md');
    fake.failWith = () => new UpstreamError('auth', 401, 'invalid key');
    await expect(run(job)).resolves.toBe('failed');
    expect(await versionRow(versionId)).toMatchObject({ status: 'failed', error_code: 'PROCESSING_FAILED' });
  });
});

describe('ingestion end to end: versions and deletion', () => {
  const V1 = '# Policy\n\nThe meal allowance is twenty dollars per day for all staff members.';
  const V2 = '# Policy\n\nThe meal allowance is forty dollars per day for all staff members.';

  async function readyV1(u: User) {
    const v1 = await upload(u, Buffer.from(V1), 'policy.md');
    await expect(run(v1.job)).resolves.toBe('activated');
    return v1;
  }

  it('serves only v1 while v2 is processing, then only v2; v1 is purged', async () => {
    const u = await registerUser(t.app);
    const v1 = await readyV1(u);
    const v1Key = (await versionRow(v1.versionId))!.storage_key;
    const v2 = await upload(u, Buffer.from(V2), 'policy-v2.md', v1.documentId);

    const gate = deferred();
    fake.gate = gate.promise;
    const running = run(v2.job);
    await waitFor(async () => (await versionRow(v2.versionId))!.processing_stage === 'embedding');

    // Mid-processing: retrieval sees v1 only.
    const during = await retrievableContents(t, u.userId);
    expect(during).toHaveLength(1);
    expect(during[0]).toContain('twenty dollars');

    gate.resolve();
    await expect(running).resolves.toBe('activated');

    const after = await retrievableContents(t, u.userId);
    expect(after).toHaveLength(1);
    expect(after[0]).toContain('forty dollars');
    expect(await versionRow(v1.versionId)).toMatchObject({ status: 'superseded' });
    expect(await chunksOf(v1.versionId)).toEqual([]);
    await waitFor(async () => !(await t.container.storage.exists(v1Key)));
  });

  it('keeps v1 active and retrievable when v2 fails', async () => {
    const u = await registerUser(t.app);
    const v1 = await readyV1(u);
    const v2 = await upload(u, encryptedPdf(), 'policy-v2.pdf', v1.documentId);

    await expect(run(v2.job)).resolves.toBe('failed');

    expect(await versionRow(v2.versionId)).toMatchObject({
      status: 'failed',
      error_code: 'PASSWORD_PROTECTED',
    });
    expect(await chunksOf(v2.versionId)).toEqual([]);
    expect(await versionRow(v1.versionId)).toMatchObject({ status: 'ready' });
    const contents = await retrievableContents(t, u.userId);
    expect(contents).toHaveLength(1);
    expect(contents[0]).toContain('twenty dollars');

    const status = await request(t.app)
      .get(`/api/v1/documents/${v1.documentId}/status`)
      .set(u.auth)
      .expect(200);
    expect(status.body).toMatchObject({
      status: 'ready',
      activeVersion: { id: v1.versionId },
      latestVersion: { id: v2.versionId, status: 'failed', error: { code: 'PASSWORD_PROTECTED' } },
    });
  });

  it('leaves nothing behind when the document is deleted mid-processing', async () => {
    const u = await registerUser(t.app);
    const v1 = await upload(u, Buffer.from(V1), 'policy.md');
    const key = (await versionRow(v1.versionId))!.storage_key;

    const gate = deferred();
    fake.gate = gate.promise;
    const running = run(v1.job);
    await waitFor(async () => (await versionRow(v1.versionId))?.processing_stage === 'embedding');

    await request(t.app).delete(`/api/v1/documents/${v1.documentId}`).set(u.auth).expect(204);
    gate.resolve();
    await expect(running).resolves.toBe('skipped');

    expect(await q(`SELECT 1 FROM document_versions WHERE document_id = $1`, [v1.documentId])).toEqual([]);
    expect(await q(`SELECT 1 FROM document_chunks WHERE document_id = $1`, [v1.documentId])).toEqual([]);
    await waitFor(async () => !(await t.container.storage.exists(key)));
  });

  it("never mixes users' chunks", async () => {
    const a = await registerUser(t.app);
    const b = await registerUser(t.app);
    await readyV1(a);
    const vb = await upload(b, Buffer.from(V2), 'other.md');
    await run(vb.job);

    expect(await retrievableContents(t, a.userId)).toEqual([expect.stringContaining('twenty')]);
    expect(await retrievableContents(t, b.userId)).toEqual([expect.stringContaining('forty')]);
  });
});
