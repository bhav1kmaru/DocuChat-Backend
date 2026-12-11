import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { translatePgError } from '../../../src/infrastructure/db/pgErrors.js';
import { withTransaction } from '../../../src/infrastructure/db/tx.js';
import {
  activate,
  closeTestPool,
  getTestPool,
  seedChunk,
  seedDocument,
  seedUser,
  seedVersion,
  truncateAll,
  unitVector,
} from '../../helpers/db.js';

let pool: Pool;

beforeAll(async () => {
  pool = await getTestPool();
});
afterAll(closeTestPool);
beforeEach(() => truncateAll(pool));

async function pgCode(p: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await p;
  } catch (err) {
    return err as { code?: string; constraint?: string };
  }
  throw new Error('expected query to fail');
}

describe('schema: tenant integrity', () => {
  it('rejects a version whose user does not own the document', async () => {
    const alice = await seedUser(pool);
    const bob = await seedUser(pool);
    const doc = await seedDocument(pool, alice);
    const err = await pgCode(seedVersion(pool, { documentId: doc, userId: bob }));
    expect(err.code).toBe('23503');
  });

  it("rejects a chunk tagged with another user's id", async () => {
    const alice = await seedUser(pool);
    const bob = await seedUser(pool);
    const doc = await seedDocument(pool, alice);
    const v = await seedVersion(pool, { documentId: doc, userId: alice });
    const err = await pgCode(seedChunk(pool, { versionId: v, documentId: doc, userId: bob }));
    expect(err.code).toBe('23503');
  });

  it('rejects a chunk pointing at a version of a different document', async () => {
    const alice = await seedUser(pool);
    const d1 = await seedDocument(pool, alice);
    const d2 = await seedDocument(pool, alice);
    const v1 = await seedVersion(pool, { documentId: d1, userId: alice });
    const err = await pgCode(seedChunk(pool, { versionId: v1, documentId: d2, userId: alice }));
    expect(err.code).toBe('23503');
  });

  it('rejects an active version that belongs to another document (checked at commit)', async () => {
    const alice = await seedUser(pool);
    const d1 = await seedDocument(pool, alice);
    const d2 = await seedDocument(pool, alice);
    const v2 = await seedVersion(pool, { documentId: d2, userId: alice });
    const err = await pgCode(activate(pool, d1, v2));
    expect(err.code).toBe('23503');
  });
});

describe('schema: versioning rules', () => {
  it('allows only one in-flight version per document and maps it to VERSION_IN_PROGRESS', async () => {
    const u = await seedUser(pool);
    const d = await seedDocument(pool, u);
    await seedVersion(pool, { documentId: d, userId: u, versionNumber: 1, status: 'ready' });
    await seedVersion(pool, { documentId: d, userId: u, versionNumber: 2, status: 'processing' });
    const err = await pgCode(
      seedVersion(pool, { documentId: d, userId: u, versionNumber: 3, status: 'pending' }),
    );
    expect(err).toMatchObject({ code: '23505', constraint: 'document_versions_one_inflight_uq' });
    expect(translatePgError(err)).toMatchObject({ status: 409, code: 'VERSION_IN_PROGRESS' });
  });

  it('allows a new pending version once the previous one finished', async () => {
    const u = await seedUser(pool);
    const d = await seedDocument(pool, u);
    await seedVersion(pool, { documentId: d, userId: u, versionNumber: 1, status: 'failed' });
    await expect(
      seedVersion(pool, { documentId: d, userId: u, versionNumber: 2, status: 'pending' }),
    ).resolves.toBeTypeOf('string');
  });

  it('rejects duplicate version numbers', async () => {
    const u = await seedUser(pool);
    const d = await seedDocument(pool, u);
    await seedVersion(pool, { documentId: d, userId: u, versionNumber: 1 });
    const err = await pgCode(seedVersion(pool, { documentId: d, userId: u, versionNumber: 1 }));
    expect(err.code).toBe('23505');
  });

  it('retrieval join returns only chunks of the active version', async () => {
    const u = await seedUser(pool);
    const d = await seedDocument(pool, u);
    const v1 = await seedVersion(pool, { documentId: d, userId: u, versionNumber: 1, status: 'superseded' });
    const v2 = await seedVersion(pool, { documentId: d, userId: u, versionNumber: 2, status: 'ready' });
    await seedChunk(pool, { versionId: v1, documentId: d, userId: u, content: 'old' });
    await seedChunk(pool, { versionId: v2, documentId: d, userId: u, content: 'new' });
    await activate(pool, d, v2);
    const { rows } = await pool.query<{ content: string }>(
      `SELECT c.content FROM document_chunks c
         JOIN documents d ON d.id = c.document_id AND d.active_version_id = c.version_id
        WHERE c.user_id = $1`,
      [u],
    );
    expect(rows.map((r) => r.content)).toEqual(['new']);
  });
});

describe('schema: chat rules', () => {
  it('allows only one streaming assistant message per conversation', async () => {
    const u = await seedUser(pool);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`,
      [u],
    );
    const conv = rows[0]!.id;
    const insert = () =>
      pool.query(
        `INSERT INTO messages (conversation_id, user_id, role, status) VALUES ($1, $2, 'assistant', 'streaming')`,
        [conv, u],
      );
    await insert();
    const err = await pgCode(insert());
    expect(translatePgError(err)).toMatchObject({ status: 409, code: 'GENERATION_IN_PROGRESS' });
  });

  it("rejects a message tagged with a user who doesn't own the conversation", async () => {
    const alice = await seedUser(pool);
    const bob = await seedUser(pool);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`,
      [alice],
    );
    const err = await pgCode(
      pool.query(`INSERT INTO messages (conversation_id, user_id, role) VALUES ($1, $2, 'user')`, [
        rows[0]!.id,
        bob,
      ]),
    );
    expect(err.code).toBe('23503');
  });
});

describe('schema: deletion cascades', () => {
  async function seedCitedDocument() {
    const u = await seedUser(pool);
    const d = await seedDocument(pool, u);
    const v = await seedVersion(pool, { documentId: d, userId: u });
    const chunk = await seedChunk(pool, { versionId: v, documentId: d, userId: u });
    await activate(pool, d, v);
    const conv = (
      await pool.query<{ id: string }>(`INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`, [u])
    ).rows[0]!.id;
    const msg = (
      await pool.query<{ id: string }>(
        `INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'assistant', 'a') RETURNING id`,
        [conv, u],
      )
    ).rows[0]!.id;
    await pool.query(
      `INSERT INTO message_citations (message_id, user_id, document_id, version_id, chunk_id, source_index,
         document_title, version_number, page_start, page_end, snippet)
       VALUES ($1, $2, $3, $4, $5, 1, 'Doc', 1, 1, 1, 'snip')`,
      [msg, u, d, v, chunk],
    );
    return { u, d, v, chunk, msg };
  }

  const TABLES = new Set([
    'documents',
    'document_versions',
    'document_chunks',
    'conversations',
    'messages',
    'message_citations',
  ]);
  const count = async (table: string) => {
    if (!TABLES.has(table)) throw new Error(`unexpected table ${table}`);
    // Identifiers can't be bind parameters; `table` is checked against a fixed allowlist above.
    // eslint-disable-next-line no-restricted-syntax
    return Number((await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`)).rows[0]!.n);
  };

  it('deleting a document removes versions, chunks and citations but keeps messages', async () => {
    const { d } = await seedCitedDocument();
    await pool.query(`DELETE FROM documents WHERE id = $1`, [d]);
    expect(await count('document_versions')).toBe(0);
    expect(await count('document_chunks')).toBe(0);
    expect(await count('message_citations')).toBe(0);
    expect(await count('messages')).toBe(1);
  });

  it('purging chunks keeps the citation snapshot with a null chunk_id', async () => {
    const { v } = await seedCitedDocument();
    await pool.query(`DELETE FROM document_chunks WHERE version_id = $1`, [v]);
    const { rows } = await pool.query<{ chunk_id: string | null; snippet: string }>(
      `SELECT chunk_id, snippet FROM message_citations`,
    );
    expect(rows).toEqual([{ chunk_id: null, snippet: 'snip' }]);
  });

  it('deleting a user removes everything they own', async () => {
    const { u } = await seedCitedDocument();
    await pool.query(`DELETE FROM users WHERE id = $1`, [u]);
    for (const t of [
      'documents',
      'document_versions',
      'document_chunks',
      'conversations',
      'messages',
      'message_citations',
    ]) {
      expect(await count(t)).toBe(0);
    }
  });
});

describe('schema: vectors', () => {
  it('rejects embeddings with the wrong dimension', async () => {
    const u = await seedUser(pool);
    const d = await seedDocument(pool, u);
    const v = await seedVersion(pool, { documentId: d, userId: u });
    const bad = `[${new Array(1535).fill(0.1).join(',')}]`;
    const err = await pgCode(
      pool.query(
        `INSERT INTO document_chunks (version_id, document_id, user_id, chunk_index, chunk_type, content, token_count,
           page_start, page_end, embedding) VALUES ($1,$2,$3,0,'text','x',1,1,1,$4::vector)`,
        [v, d, u, bad],
      ),
    );
    expect(err.code).toBe('22000');
  });

  it('orders by cosine distance', async () => {
    const u = await seedUser(pool);
    const d = await seedDocument(pool, u);
    const v = await seedVersion(pool, { documentId: d, userId: u });
    await seedChunk(pool, {
      versionId: v,
      documentId: d,
      userId: u,
      index: 0,
      content: 'far',
      embedding: unitVector(5),
    });
    await seedChunk(pool, {
      versionId: v,
      documentId: d,
      userId: u,
      index: 1,
      content: 'near',
      embedding: unitVector(0, { index: 1, weight: 0.2 }),
    });
    const { rows } = await pool.query<{ content: string; similarity: number }>(
      `SELECT content, 1 - (embedding <=> $1::vector) AS similarity FROM document_chunks ORDER BY embedding <=> $1::vector`,
      [`[${unitVector(0).join(',')}]`],
    );
    expect(rows.map((r) => r.content)).toEqual(['near', 'far']);
    expect(rows[0]!.similarity).toBeGreaterThan(0.95);
    expect(rows[1]!.similarity).toBeCloseTo(0, 5);
  });
});

describe('withTransaction', () => {
  it('rolls back on error and commits on success', async () => {
    const u = await seedUser(pool);
    await expect(
      withTransaction(pool, async (tx) => {
        await tx.query(`INSERT INTO documents (user_id, title) VALUES ($1, 'rolled back')`, [u]);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await withTransaction(pool, (tx) =>
      tx.query(`INSERT INTO documents (user_id, title) VALUES ($1, 'kept')`, [u]),
    );
    const { rows } = await pool.query<{ title: string }>(`SELECT title FROM documents`);
    expect(rows.map((r) => r.title)).toEqual(['kept']);
  });

  it('maintains updated_at via trigger', async () => {
    const u = await seedUser(pool);
    const d = await seedDocument(pool, u);
    const before = (
      await pool.query<{ updated_at: Date }>(`SELECT updated_at FROM documents WHERE id=$1`, [d])
    ).rows[0]!.updated_at;
    await new Promise((r) => setTimeout(r, 10));
    await pool.query(`UPDATE documents SET title='x' WHERE id=$1`, [d]);
    const after = (
      await pool.query<{ updated_at: Date }>(`SELECT updated_at FROM documents WHERE id=$1`, [d])
    ).rows[0]!.updated_at;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });
});
