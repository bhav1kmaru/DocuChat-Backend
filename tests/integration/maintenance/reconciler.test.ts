import { Queue, UnrecoverableError, Worker } from 'bullmq';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QueueName } from '../../../src/infrastructure/queue/jobTypes.js';
import { createRedis } from '../../../src/infrastructure/redis/client.js';
import { Reconciler } from '../../../src/modules/maintenance/reconciler.js';
import { createLogger } from '../../../src/shared/logger.js';
import { createTestApp, registerUser, type TestApp } from '../../helpers/app.js';
import { uploadDoc, waitFor } from '../../helpers/ingestion.js';

const logger = createLogger({ level: 'silent', pretty: false });
const MIN = 60_000;
let t: TestApp;
let queue: Queue;
let reconciler: Reconciler;

beforeAll(async () => {
  t = await createTestApp();
  queue = new Queue(QueueName.INGESTION, { connection: t.container.redis });
  reconciler = new Reconciler(
    t.container.pool,
    t.container.ingestionQueue,
    t.container.storageCleanup,
    logger,
    {
      pendingReenqueueAfterMs: 2 * MIN,
      processingStaleAfterMs: 15 * MIN,
      processingHardLimitMs: 60 * MIN,
      streamingStaleAfterMs: 5 * MIN,
    },
  );
});
afterAll(async () => {
  await queue.close();
  await t.close();
});
beforeEach(() => t.reset());

const q = <T extends object>(sql: string, params: unknown[] = []) =>
  t.container.pool.query<T>(sql, params).then((r) => r.rows);
const backdate = (versionId: string, column: 'created_at' | 'processing_started_at', minutes: number) =>
  q(`UPDATE document_versions SET ${column} = now() - ($2::int * interval '1 minute') WHERE id = $1`, [
    versionId,
    minutes,
  ]);
const statusOf = async (id: string) =>
  (
    await q<{ status: string; error_code: string | null }>(
      `SELECT status, error_code FROM document_versions WHERE id = $1`,
      [id],
    )
  )[0];

describe('Reconciler', () => {
  it('re-enqueues pending versions whose job was lost', async () => {
    const u = await registerUser(t.app);
    const { versionId } = await uploadDoc(t, u.auth);
    await queue.remove(versionId);
    await backdate(versionId, 'created_at', 3);

    expect((await reconciler.run()).reenqueued).toBe(1);
    expect(await (await queue.getJob(versionId))?.getState()).toBe('waiting');
  });

  it('leaves recently uploaded pending versions alone', async () => {
    const u = await registerUser(t.app);
    const { versionId } = await uploadDoc(t, u.auth);
    await queue.remove(versionId);
    expect((await reconciler.run()).reenqueued).toBe(0);
    expect(await queue.getJob(versionId)).toBeUndefined();
  });

  it('replaces a finished job that would otherwise block re-enqueueing', async () => {
    const u = await registerUser(t.app);
    const { versionId } = await uploadDoc(t, u.auth);
    // A worker that fails every job, to leave a terminal job with the version's id behind.
    const conn = createRedis(process.env.REDIS_URL!, logger, 'reconciler-test-worker');
    const failer = new Worker(
      QueueName.INGESTION,
      () => {
        throw new UnrecoverableError('simulated');
      },
      { connection: conn },
    );
    await waitFor(async () =>
      (await (await queue.getJob(versionId))?.getState()) === 'failed' ? true : undefined,
    );
    await failer.close();
    await conn.quit();
    await backdate(versionId, 'created_at', 3); // version still pending (worker never claimed it)

    await reconciler.run();
    expect(await (await queue.getJob(versionId))?.getState()).toBe('waiting');
  });

  it('fails versions stuck in processing with no live job', async () => {
    const u = await registerUser(t.app);
    const { versionId } = await uploadDoc(t, u.auth);
    await queue.remove(versionId);
    await q(`UPDATE document_versions SET status = 'processing' WHERE id = $1`, [versionId]);
    await backdate(versionId, 'processing_started_at', 20);

    expect((await reconciler.run()).timedOut).toBe(1);
    expect(await statusOf(versionId)).toEqual({ status: 'failed', error_code: 'PROCESSING_TIMEOUT' });
    const s = await request(t.app)
      .get(
        `/api/v1/documents/${
          (
            await q<{ document_id: string }>(`SELECT document_id FROM document_versions WHERE id = $1`, [
              versionId,
            ])
          )[0]!.document_id
        }/status`,
      )
      .set(u.auth);
    expect(s.body.latestVersion.error.code).toBe('PROCESSING_TIMEOUT');
  });

  it('does not fail a slow version whose job is still alive (below the hard limit)', async () => {
    const u = await registerUser(t.app);
    const { versionId } = await uploadDoc(t, u.auth); // job is 'waiting'
    await q(`UPDATE document_versions SET status = 'processing' WHERE id = $1`, [versionId]);
    await backdate(versionId, 'processing_started_at', 20);

    expect((await reconciler.run()).timedOut).toBe(0);
    expect((await statusOf(versionId))!.status).toBe('processing');
  });

  it('fails a version beyond the hard limit even if its job looks alive', async () => {
    const u = await registerUser(t.app);
    const { versionId } = await uploadDoc(t, u.auth);
    await q(`UPDATE document_versions SET status = 'processing' WHERE id = $1`, [versionId]);
    await backdate(versionId, 'processing_started_at', 90);

    expect((await reconciler.run()).timedOut).toBe(1);
    expect(await queue.getJob(versionId)).toBeUndefined();
  });

  it('fails assistant messages stuck in streaming, leaving fresh ones alone', async () => {
    const u = await registerUser(t.app);
    const [c1] = await q<{ id: string }>(`INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`, [
      u.userId,
    ]);
    const [c2] = await q<{ id: string }>(`INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`, [
      u.userId,
    ]);
    await q(
      `INSERT INTO messages (conversation_id, user_id, role, status, created_at)
       VALUES ($1, $3, 'assistant', 'streaming', now() - interval '10 minutes'),
              ($2, $3, 'assistant', 'streaming', now())`,
      [c1!.id, c2!.id, u.userId],
    );
    expect((await reconciler.run()).staleStreams).toBe(1);
    const rows = await q<{ status: string }>(`SELECT status FROM messages ORDER BY created_at`);
    expect(rows.map((r) => r.status)).toEqual(['failed', 'streaming']);
  });

  it('drains the storage deletion outbox', async () => {
    const u = await registerUser(t.app);
    const { versionId } = await uploadDoc(t, u.auth);
    const [{ storage_key: key }] = (await q<{ storage_key: string }>(
      `SELECT storage_key FROM document_versions WHERE id = $1`,
      [versionId],
    )) as [{ storage_key: string }];
    await q(`INSERT INTO storage_deletions (storage_key) VALUES ($1)`, [key]);

    expect((await reconciler.run()).filesDeleted).toBe(1);
    expect(await t.container.storage.exists(key)).toBe(false);
  });

  it('is idempotent: a second run finds nothing to do', async () => {
    await reconciler.run();
    expect(await reconciler.run()).toEqual({
      reenqueued: 0,
      timedOut: 0,
      staleStreams: 0,
      filesDeleted: 0,
      filesFailed: 0,
    });
  });
});
