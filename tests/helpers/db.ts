import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { runMigrations } from '../../src/infrastructure/db/migrate.js';
import { toVectorParam } from '../../src/infrastructure/db/vector.js';

let pool: Pool | undefined;
let migrated = false;

/** Shared pool against the `test` compose profile database. Migrates once per test process. */
export async function getTestPool(): Promise<Pool> {
  const url = process.env.DATABASE_URL!;
  if (!migrated) {
    await runMigrations({ databaseUrl: url });
    migrated = true;
  }
  pool ??= new Pool({ connectionString: url, max: 5 });
  return pool;
}

export async function closeTestPool(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

export async function truncateAll(p: Pool): Promise<void> {
  await p.query(`TRUNCATE users, documents, document_versions, document_chunks, conversations, messages,
    message_citations, refresh_tokens, storage_deletions RESTART IDENTITY CASCADE`);
}

/** Deterministic unit vector with a spike at `hot` (so cosine similarity between seeds is controllable). */
export function unitVector(hot: number, secondary?: { index: number; weight: number }): number[] {
  const v = new Array<number>(1536).fill(0);
  v[hot] = 1;
  if (secondary) v[secondary.index] = secondary.weight;
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

export async function seedUser(p: Pool, email = `${randomUUID()}@test.dev`) {
  const { rows } = await p.query<{ id: string }>(
    `INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`,
    [email],
  );
  return rows[0]!.id;
}

export async function seedDocument(p: Pool, userId: string, title = 'Doc') {
  const { rows } = await p.query<{ id: string }>(
    `INSERT INTO documents (user_id, title) VALUES ($1, $2) RETURNING id`,
    [userId, title],
  );
  return rows[0]!.id;
}

export async function seedVersion(
  p: Pool,
  args: { documentId: string; userId: string; versionNumber?: number; status?: string },
) {
  const id = randomUUID();
  await p.query(
    `INSERT INTO document_versions (id, document_id, user_id, version_number, status, storage_key,
       original_filename, mime_type, size_bytes, sha256)
     VALUES ($1, $2, $3, $4, $5, $6, 'f.pdf', 'application/pdf', 10, $7)`,
    [
      id,
      args.documentId,
      args.userId,
      args.versionNumber ?? 1,
      args.status ?? 'ready',
      `k/${id}`,
      'a'.repeat(64),
    ],
  );
  return id;
}

export async function seedChunk(
  p: Pool,
  args: {
    versionId: string;
    documentId: string;
    userId: string;
    index?: number;
    content?: string;
    embedding?: number[];
  },
) {
  const { rows } = await p.query<{ id: string }>(
    `INSERT INTO document_chunks (version_id, document_id, user_id, chunk_index, chunk_type, content,
       token_count, page_start, page_end, embedding)
     VALUES ($1, $2, $3, $4, 'text', $5, 5, 1, 1, $6::vector) RETURNING id`,
    [
      args.versionId,
      args.documentId,
      args.userId,
      args.index ?? 0,
      args.content ?? 'hello world',
      toVectorParam(args.embedding ?? unitVector(0)),
    ],
  );
  return rows[0]!.id;
}

export async function activate(p: Pool, documentId: string, versionId: string) {
  await p.query(`UPDATE documents SET active_version_id = $2 WHERE id = $1`, [documentId, versionId]);
}
