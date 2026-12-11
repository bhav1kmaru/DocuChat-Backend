import request from 'supertest';
import type { ChunkInput } from '../../src/modules/documents/versionActivation.service.js';
import type { ClaimedVersion } from '../../src/modules/documents/versionState.repository.js';
import type {
  ProcessContext,
  ProcessedVersion,
  VersionProcessor,
} from '../../src/modules/ingestion/processor.js';
import type { TestApp } from './app.js';
import { unitVector } from './db.js';
import { tinyPdf } from './fixtures.js';

export function fakeChunks(contents: string[], hot = 0): ChunkInput[] {
  return contents.map((content, i) => ({
    chunkIndex: i,
    chunkType: 'text',
    content,
    tokenCount: Math.max(1, content.split(/\s+/).length),
    pageStart: i + 1,
    pageEnd: i + 1,
    metadata: { headingPath: [] },
    embedding: unitVector((hot + i) % 1536),
  }));
}

export function processed(contents: string[], overrides: Partial<ProcessedVersion> = {}): ProcessedVersion {
  return {
    chunks: fakeChunks(contents),
    pageCount: contents.length,
    embeddingModel: 'fake-embedding',
    embeddingDimensions: 1536,
    embeddingTokens: 42,
    parserVersion: 'test-1',
    processingConfig: { chunkSizeTokens: 700 },
    ...overrides,
  };
}

/** A processor whose behaviour each test swaps in. */
export class ScriptedProcessor implements VersionProcessor {
  calls: ClaimedVersion[] = [];
  behaviour: (v: ClaimedVersion, ctx: ProcessContext) => Promise<ProcessedVersion> = () =>
    Promise.resolve(processed(['default chunk']));

  process(v: ClaimedVersion, ctx: ProcessContext) {
    this.calls.push(v);
    return this.behaviour(v, ctx);
  }
}

export async function uploadDoc(t: TestApp, auth: { Authorization: string }, name = 'doc.pdf') {
  const res = await request(t.app)
    .post('/api/v1/documents')
    .set(auth)
    .attach('file', tinyPdf(), name)
    .expect(202);
  return { documentId: res.body.document.id as string, versionId: res.body.version.id as string };
}

export async function uploadNewVersion(t: TestApp, auth: { Authorization: string }, documentId: string) {
  const res = await request(t.app)
    .post(`/api/v1/documents/${documentId}/versions`)
    .set(auth)
    .attach('file', tinyPdf(), 'v.pdf')
    .expect(202);
  return res.body.version.id as string;
}

/** Content of chunks visible to retrieval for a user (the active-version join used by RAG). */
export async function retrievableContents(t: TestApp, userId: string): Promise<string[]> {
  const { rows } = await t.container.pool.query<{ content: string }>(
    `SELECT c.content FROM document_chunks c
       JOIN documents d ON d.id = c.document_id AND d.active_version_id = c.version_id
       JOIN document_versions v ON v.id = c.version_id AND v.status = 'ready'
      WHERE c.user_id = $1 AND d.user_id = $1 ORDER BY c.content`,
    [userId],
  );
  return rows.map((r) => r.content);
}

export async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}
