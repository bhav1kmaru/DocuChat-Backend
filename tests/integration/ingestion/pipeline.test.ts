import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IngestionPipeline } from '../../../src/modules/ingestion/ingestion.pipeline.js';
import { IngestionErrorCode, PermanentIngestionError } from '../../../src/modules/ingestion/errors.js';
import { createLogger } from '../../../src/shared/logger.js';
import { createTestApp, registerUser, type TestApp } from '../../helpers/app.js';
import {
  processed,
  retrievableContents,
  ScriptedProcessor,
  uploadDoc,
  uploadNewVersion,
} from '../../helpers/ingestion.js';

let t: TestApp;
const processor = new ScriptedProcessor();
const logger = createLogger({ level: 'silent', pretty: false });
const pipelineWith = (timeoutMs = 5_000) =>
  new IngestionPipeline(t.container.pool, processor, t.container.versionActivation, logger, { timeoutMs });

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());
beforeEach(async () => {
  processor.calls = [];
  processor.behaviour = () => Promise.resolve(processed(['default chunk']));
  await t.reset();
});

const q = <T extends object>(sql: string, params: unknown[] = []) =>
  t.container.pool.query<T>(sql, params).then((r) => r.rows);

const version = async (id: string) =>
  (
    await q<{
      status: string;
      processing_stage: string | null;
      attempt_count: number;
      chunk_count: number | null;
      error_code: string | null;
      error_message: string | null;
    }>(
      `SELECT status, processing_stage, attempt_count, chunk_count, error_code, error_message
         FROM document_versions WHERE id = $1`,
      [id],
    )
  )[0];

async function setup() {
  const u = await registerUser(t.app);
  const doc = await uploadDoc(t, u.auth);
  return { u, ...doc, job: { versionId: doc.versionId, documentId: doc.documentId, userId: u.userId } };
}

describe('IngestionPipeline: success path', () => {
  it('claims, processes and atomically activates the first version', async () => {
    const { u, documentId, versionId, job } = await setup();
    processor.behaviour = () => Promise.resolve(processed(['alpha', 'beta']));

    await expect(pipelineWith().run(job, { isFinal: false })).resolves.toBe('activated');

    expect(await version(versionId)).toMatchObject({
      status: 'ready',
      processing_stage: null,
      attempt_count: 1,
      chunk_count: 2,
      error_code: null,
    });
    const [doc] = await q<{ active_version_id: string }>(
      `SELECT active_version_id FROM documents WHERE id = $1`,
      [documentId],
    );
    expect(doc!.active_version_id).toBe(versionId);
    expect(await retrievableContents(t, u.userId)).toEqual(['alpha', 'beta']);
    expect(processor.calls[0]).toMatchObject({
      id: versionId,
      documentTitle: 'doc',
      mimeType: 'application/pdf',
    });
  });

  it('replaces v1 with v2: old chunks and file removed, never both visible', async () => {
    const { u, documentId, versionId: v1, job } = await setup();
    processor.behaviour = () => Promise.resolve(processed(['old fact']));
    await pipelineWith().run(job, { isFinal: false });
    const [{ storage_key: v1Key }] = (await q<{ storage_key: string }>(
      `SELECT storage_key FROM document_versions WHERE id = $1`,
      [v1],
    )) as [{ storage_key: string }];

    const v2 = await uploadNewVersion(t, u.auth, documentId);
    const seenDuringProcessing: string[][] = [];
    processor.behaviour = async () => {
      // While v2 is being processed, retrieval must still serve v1 only.
      seenDuringProcessing.push(await retrievableContents(t, u.userId));
      return processed(['new fact']);
    };
    await expect(pipelineWith().run({ ...job, versionId: v2 }, { isFinal: false })).resolves.toBe(
      'activated',
    );

    expect(seenDuringProcessing).toEqual([['old fact']]);
    expect(await retrievableContents(t, u.userId)).toEqual(['new fact']);
    expect(await version(v1)).toMatchObject({ status: 'superseded' });
    expect(await q(`SELECT 1 FROM document_chunks WHERE version_id = $1`, [v1])).toHaveLength(0);
    expect(await t.container.storage.exists(v1Key)).toBe(false);
    expect(await q(`SELECT 1 FROM storage_deletions`)).toHaveLength(0);
  });

  it('records the processing stage reported by the processor', async () => {
    const { versionId, job } = await setup();
    let stageSeen: string | null = null;
    processor.behaviour = async (_v, ctx) => {
      await ctx.setStage('embedding');
      stageSeen = (await version(versionId))!.processing_stage;
      return processed(['x']);
    };
    await pipelineWith().run(job, { isFinal: false });
    expect(stageSeen).toBe('embedding');
  });
});

describe('IngestionPipeline: failures never corrupt the active version', () => {
  async function withActiveV1() {
    const s = await setup();
    processor.behaviour = () => Promise.resolve(processed(['v1 content']));
    await pipelineWith().run(s.job, { isFinal: false });
    const v2 = await uploadNewVersion(t, s.u.auth, s.documentId);
    return { ...s, v2, job2: { ...s.job, versionId: v2 } };
  }

  it('permanent error: fails immediately with a user-safe message; v1 stays active', async () => {
    const { u, v2, job2 } = await withActiveV1();
    processor.behaviour = () =>
      Promise.reject(
        new PermanentIngestionError(IngestionErrorCode.NO_EXTRACTABLE_TEXT, 'internal detail /tmp/x'),
      );

    await expect(pipelineWith().run(job2, { isFinal: false })).resolves.toBe('failed');
    const v = await version(v2);
    expect(v).toMatchObject({ status: 'failed', error_code: 'NO_EXTRACTABLE_TEXT', attempt_count: 1 });
    expect(v!.error_message).not.toContain('/tmp');
    expect(await retrievableContents(t, u.userId)).toEqual(['v1 content']);
  });

  it('transient error: retried while attempts remain, failed on the final attempt', async () => {
    const { u, v2, job2 } = await withActiveV1();
    processor.behaviour = () => Promise.reject(new Error('OpenAI 503'));

    await expect(pipelineWith().run(job2, { isFinal: false })).rejects.toThrow('OpenAI 503');
    expect(await version(v2)).toMatchObject({ status: 'processing', attempt_count: 1, error_code: null });

    await expect(pipelineWith().run(job2, { isFinal: true })).rejects.toThrow('OpenAI 503');
    expect(await version(v2)).toMatchObject({
      status: 'failed',
      attempt_count: 2,
      error_code: 'PROCESSING_FAILED',
    });
    expect(await retrievableContents(t, u.userId)).toEqual(['v1 content']);
  });

  it('timeout: aborts the processor and reports PROCESSING_TIMEOUT on the final attempt', async () => {
    const { v2, job2 } = await withActiveV1();
    let aborted = false;
    processor.behaviour = (_v, ctx) =>
      new Promise((_, reject) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    await expect(pipelineWith(100).run(job2, { isFinal: true })).rejects.toThrow(/exceeded 100ms/);
    expect(aborted).toBe(true);
    expect(await version(v2)).toMatchObject({ status: 'failed', error_code: 'PROCESSING_TIMEOUT' });
  });

  it('a failing commit rolls back entirely (no partial chunks) and leaves v1 active', async () => {
    const { u, v2, job2 } = await withActiveV1();
    const bad = processed(['ok chunk', 'bad chunk']);
    bad.chunks[1]!.embedding = [1, 2, 3]; // wrong dimension → throws mid-insert
    processor.behaviour = () => Promise.resolve(bad);

    await expect(pipelineWith().run(job2, { isFinal: true })).rejects.toThrow(/dimensions/);
    expect(await q(`SELECT 1 FROM document_chunks WHERE version_id = $1`, [v2])).toHaveLength(0);
    expect(await version(v2)).toMatchObject({ status: 'failed', error_code: 'PROCESSING_FAILED' });
    expect(await retrievableContents(t, u.userId)).toEqual(['v1 content']);
  });
});

describe('IngestionPipeline: races and idempotency', () => {
  it('document deleted mid-processing: skipped, nothing written', async () => {
    const { u, documentId, job } = await setup();
    processor.behaviour = async () => {
      await t.container.deletionService.deleteDocument(u.userId, documentId);
      return processed(['should never land']);
    };
    await expect(pipelineWith().run(job, { isFinal: false })).resolves.toBe('skipped');
    expect(await q(`SELECT 1 FROM document_chunks`)).toHaveLength(0);
    expect(await q(`SELECT 1 FROM documents`)).toHaveLength(0);
  });

  it('re-running a finished job is a no-op', async () => {
    const { versionId, job } = await setup();
    await pipelineWith().run(job, { isFinal: false });
    processor.calls = [];
    await expect(pipelineWith().run(job, { isFinal: false })).resolves.toBe('skipped');
    expect(processor.calls).toHaveLength(0);
    expect(await version(versionId)).toMatchObject({ status: 'ready', attempt_count: 1 });
  });

  it('a job for another user cannot claim the version', async () => {
    const { versionId, job } = await setup();
    const other = await registerUser(t.app);
    await expect(pipelineWith().run({ ...job, userId: other.userId }, { isFinal: false })).resolves.toBe(
      'skipped',
    );
    expect(await version(versionId)).toMatchObject({ status: 'pending', attempt_count: 0 });
  });

  it('never activates an older version over a newer active one', async () => {
    const { u, documentId, versionId: v1, job } = await setup();
    processor.behaviour = () => Promise.resolve(processed(['v1']));
    await pipelineWith().run(job, { isFinal: false });
    const v2 = await uploadNewVersion(t, u.auth, documentId);
    // Simulate a newer version having been activated in the meantime.
    await q(`UPDATE document_versions SET version_number = 99 WHERE id = $1`, [v1]);

    processor.behaviour = () => Promise.resolve(processed(['v2 (stale)']));
    await expect(pipelineWith().run({ ...job, versionId: v2 }, { isFinal: false })).resolves.toBe(
      'superseded',
    );
    expect(await retrievableContents(t, u.userId)).toEqual(['v1']);
    expect(await version(v2)).toMatchObject({ status: 'superseded' });
    expect(await q(`SELECT 1 FROM document_chunks WHERE version_id = $1`, [v2])).toHaveLength(0);
  });

  it('does not activate a version the reconciler already failed', async () => {
    const { versionId, job } = await setup();
    processor.behaviour = async () => {
      await q(
        `UPDATE document_versions SET status = 'failed', error_code = 'PROCESSING_TIMEOUT' WHERE id = $1`,
        [versionId],
      );
      return processed(['late result']);
    };
    await expect(pipelineWith().run(job, { isFinal: false })).resolves.toBe('skipped');
    expect(await version(versionId)).toMatchObject({ status: 'failed', error_code: 'PROCESSING_TIMEOUT' });
    expect(await q(`SELECT 1 FROM document_chunks`)).toHaveLength(0);
  });
});
