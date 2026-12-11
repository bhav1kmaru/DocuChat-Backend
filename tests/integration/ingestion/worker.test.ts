import { Queue, type Worker } from 'bullmq';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QueueName } from '../../../src/infrastructure/queue/jobTypes.js';
import { createRedis, type Redis } from '../../../src/infrastructure/redis/client.js';
import { IngestionErrorCode, PermanentIngestionError } from '../../../src/modules/ingestion/errors.js';
import { createIngestionWorker } from '../../../src/modules/ingestion/ingestion.worker.js';
import { createLogger } from '../../../src/shared/logger.js';
import { createTestApp, registerUser, type TestApp } from '../../helpers/app.js';
import { truncateAll } from '../../helpers/db.js';
import {
  processed,
  retrievableContents,
  ScriptedProcessor,
  uploadDoc,
  waitFor,
} from '../../helpers/ingestion.js';

const logger = createLogger({ level: 'silent', pretty: false });
const processor = new ScriptedProcessor();
let t: TestApp;
let workerConn: Redis;
let worker: Worker;
let queue: Queue;

beforeAll(async () => {
  t = await createTestApp({ INGESTION_MAX_ATTEMPTS: '2', INGESTION_BACKOFF_MS: '50' }, { processor });
  await t.reset();
  workerConn = createRedis(process.env.REDIS_URL!, logger, 'test-worker');
  worker = createIngestionWorker({
    connection: workerConn,
    pipeline: t.container.ingestionPipeline,
    logger,
    concurrency: 2,
  });
  queue = new Queue(QueueName.INGESTION, { connection: t.container.redis });
});
afterAll(async () => {
  await worker.close();
  await queue.close();
  await workerConn.quit();
  await t.close();
});
beforeEach(async () => {
  processor.calls = [];
  await truncateAll(t.container.pool); // keep Redis: the live worker holds blocking connections
});

const statusOf = async (auth: { Authorization: string }, documentId: string) =>
  (await request(t.app).get(`/api/v1/documents/${documentId}/status`).set(auth).expect(200)).body as {
    status: string;
    latestVersion: { status: string; attemptCount: number; error: { code: string } | null };
  };

const settled = (auth: { Authorization: string }, documentId: string) =>
  waitFor(async () => {
    const s = await statusOf(auth, documentId);
    return ['ready', 'failed', 'superseded'].includes(s.latestVersion.status) ? s : undefined;
  });

describe('ingestion worker (real BullMQ)', () => {
  it('processes an upload end to end: pending → processing → ready', async () => {
    processor.behaviour = () => Promise.resolve(processed(['from the worker']));
    const u = await registerUser(t.app);
    const { documentId } = await uploadDoc(t, u.auth);

    const s = await settled(u.auth, documentId);
    expect(s).toMatchObject({
      status: 'ready',
      latestVersion: { status: 'ready', attemptCount: 1, error: null },
    });
    expect(await retrievableContents(t, u.userId)).toEqual(['from the worker']);
  });

  it('fails permanently without retrying', async () => {
    processor.behaviour = () => Promise.reject(new PermanentIngestionError(IngestionErrorCode.CORRUPT_FILE));
    const u = await registerUser(t.app);
    const { documentId, versionId } = await uploadDoc(t, u.auth);

    const s = await settled(u.auth, documentId);
    expect(s).toMatchObject({
      status: 'failed',
      latestVersion: { status: 'failed', attemptCount: 1, error: { code: 'CORRUPT_FILE' } },
    });
    expect(processor.calls).toHaveLength(1);
    const job = await queue.getJob(versionId);
    expect(await job?.getState()).toBe('completed');
  });

  it('retries transient errors with backoff and succeeds on a later attempt', async () => {
    let calls = 0;
    processor.behaviour = () =>
      ++calls === 1
        ? Promise.reject(new Error('OpenAI 429'))
        : Promise.resolve(processed(['second time lucky']));
    const u = await registerUser(t.app);
    const { documentId } = await uploadDoc(t, u.auth);

    const s = await settled(u.auth, documentId);
    expect(s).toMatchObject({ status: 'ready', latestVersion: { attemptCount: 2 } });
  });

  it('exhausted retries: version failed, job kept in the failed set (dead-letter)', async () => {
    processor.behaviour = () => Promise.reject(new Error('OpenAI 500'));
    const u = await registerUser(t.app);
    const { documentId, versionId } = await uploadDoc(t, u.auth);

    const s = await settled(u.auth, documentId);
    expect(s).toMatchObject({
      status: 'failed',
      latestVersion: { attemptCount: 2, error: { code: 'PROCESSING_FAILED' } },
    });
    const job = await waitFor(async () => {
      const j = await queue.getJob(versionId);
      return j && (await j.getState()) === 'failed' ? j : undefined;
    });
    expect(job.attemptsMade).toBe(2);
    expect(job.failedReason).toBe('OpenAI 500');
  });

  it('rejects malformed job payloads without retrying', async () => {
    const job = await queue.add('ingest', { versionId: 'not-a-uuid' }, { jobId: 'bad-payload-job' });
    const state = await waitFor(async () => {
      const s = await job.getState();
      return s === 'failed' ? s : undefined;
    });
    expect(state).toBe('failed');
    expect((await queue.getJob('bad-payload-job'))?.attemptsMade).toBe(1);
  });
});
