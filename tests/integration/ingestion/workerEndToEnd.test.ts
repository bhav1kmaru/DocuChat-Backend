import type { Worker } from 'bullmq';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedis, type Redis } from '../../../src/infrastructure/redis/client.js';
import { createIngestionWorker } from '../../../src/modules/ingestion/ingestion.worker.js';
import { createLogger } from '../../../src/shared/logger.js';
import { FakeEmbeddingClient } from '../../fakes/FakeEmbeddingClient.js';
import { createTestApp, registerUser, type TestApp } from '../../helpers/app.js';
import { retrievableContents, waitFor } from '../../helpers/ingestion.js';
import { encryptedPdf } from '../../helpers/pdfFactory.js';

const logger = createLogger({ level: 'silent', pretty: false });
const fake = new FakeEmbeddingClient();
let t: TestApp;
let workerConn: Redis;
let worker: Worker;

beforeAll(async () => {
  t = await createTestApp({ INGESTION_BACKOFF_MS: '50' }, { embeddingClient: fake });
  await t.reset();
  workerConn = createRedis(process.env.REDIS_URL!, logger, 'test-worker-e2e');
  worker = createIngestionWorker({
    connection: workerConn,
    pipeline: t.container.ingestionPipeline,
    logger,
    concurrency: 2,
  });
});
afterAll(async () => {
  await worker.close();
  await workerConn.quit();
  await t.close();
});

type Auth = { Authorization: string };

const post = (auth: Auth, url: string, body: Buffer | Uint8Array, name: string) =>
  request(t.app).post(url).set(auth).attach('file', Buffer.from(body), name).expect(202);

/** Polls the public status endpoint, as a client would, until the latest version settles. */
const settled = (auth: Auth, documentId: string) =>
  waitFor(async () => {
    const res = await request(t.app).get(`/api/v1/documents/${documentId}/status`).set(auth).expect(200);
    const s = res.body as {
      status: string;
      latestVersion: { status: string; error: { code: string } | null };
    };
    return ['ready', 'failed', 'superseded'].includes(s.latestVersion.status) && s;
  }, 20_000);

describe('upload → queue → worker → ready (real pipeline, fake embeddings)', () => {
  it('ingests a document and a replacement version through the public API', async () => {
    const u = await registerUser(t.app);
    const v1 = await post(
      u.auth,
      '/api/v1/documents',
      Buffer.from('# Leave\n\nFull-time staff get twenty days of paid annual leave per calendar year.'),
      'leave.md',
    );
    const documentId = v1.body.document.id as string;

    expect(await settled(u.auth, documentId)).toMatchObject({
      status: 'ready',
      latestVersion: { status: 'ready' },
    });
    expect(await retrievableContents(t, u.userId)).toEqual([
      'Leave\n\nFull-time staff get twenty days of paid annual leave per calendar year.',
    ]);

    await post(
      u.auth,
      `/api/v1/documents/${documentId}/versions`,
      Buffer.from('# Leave\n\nFull-time staff get twenty-five days of paid annual leave per calendar year.'),
      'leave-v2.md',
    );
    expect(await settled(u.auth, documentId)).toMatchObject({
      status: 'ready',
      activeVersion: { versionNumber: 2 },
    });
    expect(await retrievableContents(t, u.userId)).toEqual([
      'Leave\n\nFull-time staff get twenty-five days of paid annual leave per calendar year.',
    ]);
  });

  it('reports a permanent failure on the status endpoint after a single attempt', async () => {
    const u = await registerUser(t.app);
    const res = await post(u.auth, '/api/v1/documents', encryptedPdf(), 'locked.pdf');
    const s = await settled(u.auth, res.body.document.id as string);
    expect(s).toMatchObject({
      status: 'failed',
      latestVersion: { status: 'failed', error: { code: 'PASSWORD_PROTECTED' } },
    });
    const [row] = (
      await t.container.pool.query<{ attempt_count: number }>(
        `SELECT attempt_count FROM document_versions WHERE id = $1`,
        [res.body.version.id],
      )
    ).rows;
    expect(row!.attempt_count).toBe(1);
  });
});
