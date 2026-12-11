import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Queue } from 'bullmq';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QueueName } from '../../../src/infrastructure/queue/jobTypes.js';
import { LocalStorageProvider } from '../../../src/infrastructure/storage/LocalStorageProvider.js';
import { REDACTED_ANSWER } from '../../../src/modules/documents/deletion.service.js';
import { createTestApp, registerUser, type TestApp } from '../../helpers/app.js';
import { EXE_BYTES, PNG_BYTES, tinyPdf } from '../../helpers/fixtures.js';

/** Local storage whose deletes can be made to fail, to exercise the outbox retry path. */
class FlakyStorage extends LocalStorageProvider {
  failDeletes = false;
  override async delete(key: string) {
    if (this.failDeletes) throw new Error('simulated storage outage');
    return super.delete(key);
  }
}

let t: TestApp;
let storage: FlakyStorage;
let queue: Queue;

beforeAll(async () => {
  const root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'docuchat-docs-')), 'uploads');
  storage = new FlakyStorage(root);
  t = await createTestApp({ STORAGE_ROOT: root }, { storage });
  queue = new Queue(QueueName.INGESTION, { connection: t.container.redis });
});
afterAll(async () => {
  await queue.close();
  await t.close();
});
beforeEach(async () => {
  storage.failDeletes = false;
  await t.reset();
});

type Auth = { Authorization: string };

const upload = (auth: Auth, bytes: Buffer, filename: string, fields: Record<string, string> = {}) => {
  const req = request(t.app).post('/api/v1/documents').set(auth);
  for (const [k, v] of Object.entries(fields)) void req.field(k, v);
  return req.attach('file', bytes, { filename });
};

const uploadVersion = (auth: Auth, documentId: string, bytes: Buffer, filename = 'v.pdf') =>
  request(t.app)
    .post(`/api/v1/documents/${documentId}/versions`)
    .set(auth)
    .attach('file', bytes, { filename });

const q = <T extends object>(sql: string, params: unknown[] = []) =>
  t.container.pool.query<T>(sql, params).then((r) => r.rows);

/** Simulates the worker finishing ingestion of a version (M7 implements the real activation). */
async function markReady(documentId: string, versionId: string) {
  await q(`UPDATE document_versions SET status = 'superseded' WHERE document_id = $1 AND status = 'ready'`, [
    documentId,
  ]);
  await q(`UPDATE document_versions SET status = 'ready', activated_at = now() WHERE id = $1`, [versionId]);
  await q(`UPDATE documents SET active_version_id = $2 WHERE id = $1`, [documentId, versionId]);
}

async function tmpDirEntries() {
  return fs.readdir(t.container.config.storage.uploadTmpDir).catch(() => [] as string[]);
}

describe('POST /documents', () => {
  it('accepts a PDF: 202, pending version, file stored, job enqueued, temp file removed', async () => {
    const u = await registerUser(t.app);
    const bytes = tinyPdf();
    const res = await upload(u.auth, bytes, 'Quarterly Report.pdf').expect(202);

    expect(res.body.document).toMatchObject({
      title: 'Quarterly Report',
      status: 'processing',
      isUpdating: false,
      activeVersion: null,
    });
    expect(res.body.version).toMatchObject({
      versionNumber: 1,
      status: 'pending',
      originalFilename: 'Quarterly Report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: bytes.length,
      error: null,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/storage|sha256|users\//);

    const [row] = await q<{ storage_key: string; user_id: string }>(
      `SELECT storage_key, user_id FROM document_versions WHERE id = $1`,
      [res.body.version.id],
    );
    expect(row!.user_id).toBe(u.userId);
    expect(row!.storage_key).toBe(
      `users/${u.userId}/documents/${res.body.document.id}/versions/${res.body.version.id}/original.pdf`,
    );
    expect(await storage.exists(row!.storage_key)).toBe(true);

    const job = await queue.getJob(res.body.version.id);
    expect(job?.data).toMatchObject({
      versionId: res.body.version.id,
      documentId: res.body.document.id,
      userId: u.userId,
    });
    expect(await tmpDirEntries()).toEqual([]);
  });

  it('accepts text and markdown and honours an explicit title', async () => {
    const u = await registerUser(t.app);
    const txt = await upload(u.auth, Buffer.from('plain text'), 'notes.txt', { title: '  My Notes ' }).expect(
      202,
    );
    expect(txt.body.document.title).toBe('My Notes');
    const md = await upload(u.auth, Buffer.from('# Heading'), 'README.md').expect(202);
    expect(md.body.version.mimeType).toBe('text/markdown');
  });

  it('stores path-traversal filenames safely', async () => {
    const u = await registerUser(t.app);
    const res = await upload(u.auth, tinyPdf(), '../../../etc/evil.pdf').expect(202);
    expect(res.body.version.originalFilename).toBe('evil.pdf');
  });

  it.each([
    ['an executable renamed to .pdf', EXE_BYTES, 'invoice.pdf', 415, 'UNSUPPORTED_FILE_TYPE'],
    ['an image renamed to .txt', PNG_BYTES, 'notes.txt', 415, 'UNSUPPORTED_FILE_TYPE'],
    ['a disallowed extension', tinyPdf(), 'report.docx', 415, 'UNSUPPORTED_FILE_TYPE'],
    ['an empty file', Buffer.alloc(0), 'empty.pdf', 422, 'EMPTY_FILE'],
  ])('rejects %s', async (_name, bytes, filename, status, code) => {
    const u = await registerUser(t.app);
    const res = await upload(u.auth, bytes, filename).expect(status);
    expect(res.body.error.code).toBe(code);
    expect(await q(`SELECT 1 FROM documents`)).toHaveLength(0);
    expect(await tmpDirEntries()).toEqual([]);
  });

  it('requires a file', async () => {
    const u = await registerUser(t.app);
    const res = await request(t.app).post('/api/v1/documents').set(u.auth).field('title', 'x').expect(400);
    expect(res.body.error.code).toBe('FILE_REQUIRED');
  });

  it('rejects more than one file', async () => {
    const u = await registerUser(t.app);
    await request(t.app)
      .post('/api/v1/documents')
      .set(u.auth)
      .attach('file', tinyPdf(), 'a.pdf')
      .attach('file', tinyPdf(), 'b.pdf')
      .expect(400);
    expect(await tmpDirEntries()).toEqual([]);
  });

  it('rejects unauthenticated uploads before touching disk', async () => {
    await request(t.app).post('/api/v1/documents').attach('file', tinyPdf(), 'a.pdf').expect(401);
    expect(await tmpDirEntries()).toEqual([]);
  });

  it('rejects files above the size limit with 413', async () => {
    const small = await createTestApp({ MAX_UPLOAD_BYTES: '1024' });
    try {
      const u = await registerUser(small.app);
      const res = await request(small.app)
        .post('/api/v1/documents')
        .set(u.auth)
        .attach('file', Buffer.concat([tinyPdf(), Buffer.alloc(2048, 0x20)]), 'big.pdf')
        .expect(413);
      expect(res.body.error.code).toBe('FILE_TOO_LARGE');
    } finally {
      await small.close();
    }
  });

  it('still accepts the upload when the queue is down (version stays pending for the reconciler)', async () => {
    const down = await createTestApp(
      {},
      {
        ingestionQueue: {
          enqueue: () => Promise.reject(new Error('redis down')),
          ensureEnqueued: () => Promise.reject(new Error('redis down')),
          getState: () => Promise.resolve(undefined),
          remove: () => Promise.resolve(),
          close: () => Promise.resolve(),
        },
      },
    );
    try {
      const u = await registerUser(down.app);
      const res = await request(down.app)
        .post('/api/v1/documents')
        .set(u.auth)
        .attach('file', tinyPdf(), 'a.pdf')
        .expect(202);
      expect(res.body.version.status).toBe('pending');
    } finally {
      await down.close();
    }
  });
});

describe('GET /documents', () => {
  it("lists only the caller's documents, newest first, with keyset pagination", async () => {
    const alice = await registerUser(t.app);
    const bob = await registerUser(t.app);
    for (let i = 1; i <= 5; i++) await upload(alice.auth, tinyPdf(), `a${i}.pdf`).expect(202);
    await upload(bob.auth, tinyPdf(), 'bob.pdf').expect(202);

    const p1 = await request(t.app).get('/api/v1/documents?limit=2').set(alice.auth).expect(200);
    const p2 = await request(t.app)
      .get(`/api/v1/documents?limit=2&cursor=${p1.body.nextCursor}`)
      .set(alice.auth)
      .expect(200);
    const p3 = await request(t.app)
      .get(`/api/v1/documents?limit=2&cursor=${p2.body.nextCursor}`)
      .set(alice.auth)
      .expect(200);

    const titles = [...p1.body.items, ...p2.body.items, ...p3.body.items].map(
      (d: { title: string }) => d.title,
    );
    expect(titles).toEqual(['a5', 'a4', 'a3', 'a2', 'a1']);
    expect(p3.body.nextCursor).toBeNull();
  });

  it('filters by derived status', async () => {
    const u = await registerUser(t.app);
    const a = await upload(u.auth, tinyPdf(), 'ready.pdf').expect(202);
    await upload(u.auth, tinyPdf(), 'processing.pdf').expect(202);
    const f = await upload(u.auth, tinyPdf(), 'failed.pdf').expect(202);
    await markReady(a.body.document.id, a.body.version.id);
    await q(`UPDATE document_versions SET status = 'failed', error_code = 'CORRUPT_FILE' WHERE id = $1`, [
      f.body.version.id,
    ]);

    const titles = async (status: string) =>
      (await request(t.app).get(`/api/v1/documents?status=${status}`).set(u.auth).expect(200)).body.items.map(
        (d: { title: string }) => d.title,
      );
    expect(await titles('ready')).toEqual(['ready']);
    expect(await titles('processing')).toEqual(['processing']);
    expect(await titles('failed')).toEqual(['failed']);
  });

  it('rejects invalid query params and cursors', async () => {
    const u = await registerUser(t.app);
    await request(t.app).get('/api/v1/documents?limit=1000').set(u.auth).expect(400);
    await request(t.app).get('/api/v1/documents?status=deleted').set(u.auth).expect(400);
    await request(t.app).get('/api/v1/documents?cursor=garbage').set(u.auth).expect(400);
  });
});

describe('document details, status and versions', () => {
  it('returns details with versions and a polling-friendly status', async () => {
    const u = await registerUser(t.app);
    const up = await upload(u.auth, tinyPdf(), 'doc.pdf').expect(202);
    const id = up.body.document.id as string;

    const details = await request(t.app).get(`/api/v1/documents/${id}`).set(u.auth).expect(200);
    expect(details.body.versions).toHaveLength(1);

    const status = await request(t.app).get(`/api/v1/documents/${id}/status`).set(u.auth).expect(200);
    expect(status.headers['cache-control']).toBe('no-store');
    expect(status.body).toMatchObject({
      documentId: id,
      status: 'processing',
      activeVersion: null,
      latestVersion: { versionNumber: 1, status: 'pending', error: null },
    });

    await request(t.app)
      .get(`/api/v1/documents/${id}/versions/${up.body.version.id}`)
      .set(u.auth)
      .expect(200);
  });

  it('exposes failure details on the status endpoint', async () => {
    const u = await registerUser(t.app);
    const up = await upload(u.auth, tinyPdf(), 'doc.pdf').expect(202);
    await q(
      `UPDATE document_versions SET status = 'failed', error_code = 'NO_EXTRACTABLE_TEXT',
         error_message = 'No text found' WHERE id = $1`,
      [up.body.version.id],
    );
    const status = await request(t.app).get(`/api/v1/documents/${up.body.document.id}/status`).set(u.auth);
    expect(status.body).toMatchObject({
      status: 'failed',
      latestVersion: { status: 'failed', error: { code: 'NO_EXTRACTABLE_TEXT', message: 'No text found' } },
    });
  });

  it('returns 404 for unknown documents and 400 for malformed ids', async () => {
    const u = await registerUser(t.app);
    await request(t.app)
      .get('/api/v1/documents/00000000-0000-4000-8000-000000000000')
      .set(u.auth)
      .expect(404);
    await request(t.app).get('/api/v1/documents/not-a-uuid').set(u.auth).expect(400);
  });
});

describe('POST /documents/:id/versions', () => {
  it('adds version 2 while version 1 stays active', async () => {
    const u = await registerUser(t.app);
    const v1 = await upload(u.auth, tinyPdf(), 'doc.pdf').expect(202);
    const id = v1.body.document.id as string;
    await markReady(id, v1.body.version.id);

    const v2 = await uploadVersion(u.auth, id, tinyPdf(), 'doc-v2.pdf').expect(202);
    expect(v2.body.version).toMatchObject({ versionNumber: 2, status: 'pending' });
    expect(v2.body.document).toMatchObject({
      status: 'ready',
      isUpdating: true,
      activeVersion: { id: v1.body.version.id, versionNumber: 1 },
      latestVersion: { versionNumber: 2 },
    });
    expect(await queue.getJob(v2.body.version.id)).toBeDefined();
  });

  it('returns 409 VERSION_IN_PROGRESS while another version is processing', async () => {
    const u = await registerUser(t.app);
    const v1 = await upload(u.auth, tinyPdf(), 'doc.pdf').expect(202);
    const res = await uploadVersion(u.auth, v1.body.document.id, tinyPdf()).expect(409);
    expect(res.body.error.code).toBe('VERSION_IN_PROGRESS');
    // the rejected upload left no file and no version behind
    expect(await q(`SELECT 1 FROM document_versions`)).toHaveLength(1);
    const [{ n }] = (await q<{ n: number }>(`SELECT latest_version_number AS n FROM documents`)) as [
      { n: number },
    ];
    expect(n).toBe(1);
  });

  it('returns 409 DUPLICATE_CONTENT for a file identical to the active version', async () => {
    const u = await registerUser(t.app);
    const bytes = tinyPdf();
    const v1 = await upload(u.auth, bytes, 'doc.pdf').expect(202);
    await markReady(v1.body.document.id, v1.body.version.id);
    const res = await uploadVersion(u.auth, v1.body.document.id, bytes).expect(409);
    expect(res.body.error.code).toBe('DUPLICATE_CONTENT');
  });

  it('allows retrying the same content after a failed first version', async () => {
    const u = await registerUser(t.app);
    const bytes = tinyPdf();
    const v1 = await upload(u.auth, bytes, 'doc.pdf').expect(202);
    await q(`UPDATE document_versions SET status = 'failed' WHERE id = $1`, [v1.body.version.id]);
    await uploadVersion(u.auth, v1.body.document.id, bytes).expect(202);
  });

  it('serializes concurrent version uploads: exactly one wins', async () => {
    const u = await registerUser(t.app);
    const v1 = await upload(u.auth, tinyPdf(), 'doc.pdf').expect(202);
    await markReady(v1.body.document.id, v1.body.version.id);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => uploadVersion(u.auth, v1.body.document.id, tinyPdf())),
    );
    expect(results.map((r) => r.status).sort()).toEqual([202, 409, 409, 409]);
  });
});

describe('GET /documents/:id/versions/:versionId/file', () => {
  it('streams the original as an attachment', async () => {
    const u = await registerUser(t.app);
    const bytes = tinyPdf();
    const up = await upload(u.auth, bytes, 'report.pdf').expect(202);
    const res = await request(t.app)
      .get(`/api/v1/documents/${up.body.document.id}/versions/${up.body.version.id}/file`)
      .set(u.auth)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(Buffer.compare(res.body as Buffer, bytes)).toBe(0);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="?report\.pdf"?/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('tenant isolation', () => {
  it("returns 404 for every operation on another user's document", async () => {
    const alice = await registerUser(t.app);
    const bob = await registerUser(t.app);
    const up = await upload(alice.auth, tinyPdf(), 'secret.pdf').expect(202);
    const id = up.body.document.id as string;
    const vid = up.body.version.id as string;

    const attempts = [
      request(t.app).get(`/api/v1/documents/${id}`).set(bob.auth),
      request(t.app).get(`/api/v1/documents/${id}/status`).set(bob.auth),
      request(t.app).get(`/api/v1/documents/${id}/versions`).set(bob.auth),
      request(t.app).get(`/api/v1/documents/${id}/versions/${vid}`).set(bob.auth),
      request(t.app).get(`/api/v1/documents/${id}/versions/${vid}/file`).set(bob.auth),
      uploadVersion(bob.auth, id, tinyPdf()),
      request(t.app).delete(`/api/v1/documents/${id}`).set(bob.auth),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('secret');
    }
    const list = await request(t.app).get('/api/v1/documents').set(bob.auth).expect(200);
    expect(list.body.items).toEqual([]);
    // Alice's document is untouched
    await request(t.app).get(`/api/v1/documents/${id}`).set(alice.auth).expect(200);
    expect(await q(`SELECT 1 FROM document_versions`)).toHaveLength(1);
  });
});

describe('DELETE /documents/:id', () => {
  async function seedCitingAnswer(userId: string, documentId: string, versionId: string) {
    const [conv] = await q<{ id: string }>(`INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`, [
      userId,
    ]);
    await q(
      `INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', 'What is X?')`,
      [conv!.id, userId],
    );
    const [msg] = await q<{ id: string }>(
      `INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'assistant', 'X is 42 [S1]')
       RETURNING id`,
      [conv!.id, userId],
    );
    await q(
      `INSERT INTO message_citations (message_id, user_id, document_id, version_id, source_index, document_title,
         version_number, page_start, page_end, snippet) VALUES ($1, $2, $3, $4, 1, 'Doc', 1, 1, 1, 'X is 42')`,
      [msg!.id, userId, documentId, versionId],
    );
  }

  it('permanently removes the document, all versions, files, citations and queued jobs', async () => {
    const u = await registerUser(t.app);
    const v1 = await upload(u.auth, tinyPdf(), 'doc.pdf').expect(202);
    const id = v1.body.document.id as string;
    await markReady(id, v1.body.version.id);
    const v2 = await uploadVersion(u.auth, id, tinyPdf()).expect(202);
    await seedCitingAnswer(u.userId, id, v1.body.version.id);
    const keys = (await q<{ storage_key: string }>(`SELECT storage_key FROM document_versions`)).map(
      (r) => r.storage_key,
    );

    await request(t.app).delete(`/api/v1/documents/${id}`).set(u.auth).expect(204);

    for (const table of [
      'documents',
      'document_versions',
      'document_chunks',
      'message_citations',
      'storage_deletions',
    ]) {
      expect(await q(`SELECT 1 FROM ${table}`), table).toHaveLength(0);
    }
    for (const key of keys) expect(await storage.exists(key)).toBe(false);
    await expect(
      fs.readdir(`${t.container.config.storage.root}/users/${u.userId}/documents`),
    ).rejects.toThrow();
    expect(await queue.getJob(v2.body.version.id)).toBeUndefined();

    const messages = await q<{ role: string; content: string; status: string }>(
      `SELECT role, content, status FROM messages ORDER BY created_at`,
    );
    expect(messages).toEqual([
      { role: 'user', content: 'What is X?', status: 'completed' },
      { role: 'assistant', content: REDACTED_ANSWER, status: 'redacted' },
    ]);

    await request(t.app).get(`/api/v1/documents/${id}`).set(u.auth).expect(404);
    await request(t.app).delete(`/api/v1/documents/${id}`).set(u.auth).expect(404);
  });

  it('keeps file deletions in the outbox when storage fails, and drains them later', async () => {
    const u = await registerUser(t.app);
    const up = await upload(u.auth, tinyPdf(), 'doc.pdf').expect(202);
    const [{ storage_key: key }] = (await q<{ storage_key: string }>(
      `SELECT storage_key FROM document_versions`,
    )) as [{ storage_key: string }];

    storage.failDeletes = true;
    await request(t.app).delete(`/api/v1/documents/${up.body.document.id}`).set(u.auth).expect(204);
    expect(await q(`SELECT 1 FROM documents`)).toHaveLength(0);
    const pending = await q<{ attempts: number; last_error: string }>(
      `SELECT attempts, last_error FROM storage_deletions`,
    );
    expect(pending).toEqual([{ attempts: 1, last_error: 'simulated storage outage' }]);
    expect(await storage.exists(key)).toBe(true);

    storage.failDeletes = false;
    expect(await t.container.storageCleanup.drain()).toEqual({ deleted: 1, failed: 0 });
    expect(await storage.exists(key)).toBe(false);
    expect(await q(`SELECT 1 FROM storage_deletions`)).toHaveLength(0);
  });
});
