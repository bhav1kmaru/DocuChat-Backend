import type { Queryable } from '../../infrastructure/db/tx.js';
import type { Cursor } from '../../shared/http/pagination.js';
import type { DocumentStatus, DocumentView, VersionStatus, VersionView } from './documents.types.js';

/** json_build_object for a version alias. Built from constant fragments only (no user input). */
const versionJson = (a: string) =>
  `json_build_object('id', ${a}.id, 'versionNumber', ${a}.version_number, 'status', ${a}.status,
    'stage', ${a}.processing_stage, 'originalFilename', ${a}.original_filename, 'mimeType', ${a}.mime_type,
    'sizeBytes', ${a}.size_bytes, 'pageCount', ${a}.page_count, 'chunkCount', ${a}.chunk_count,
    'attemptCount', ${a}.attempt_count, 'errorCode', ${a}.error_code, 'errorMessage', ${a}.error_message,
    'createdAt', ${a}.created_at, 'processedAt', ${a}.processed_at, 'activatedAt', ${a}.activated_at)`;

/**
 * Document + derived status. Status is computed, never stored, so it can't drift:
 *   ready      – an active version exists (isUpdating when a newer version is in flight)
 *   processing – no active version yet, latest version pending/processing
 *   failed     – no active version, latest version failed
 */
const DOCUMENT_SELECT = `
  SELECT d.id, d.user_id, d.title, d.created_at, d.updated_at, d.created_at::text AS cursor_ts,
         CASE WHEN d.active_version_id IS NOT NULL THEN 'ready'
              WHEN lv.status IN ('pending','processing') THEN 'processing'
              ELSE 'failed' END AS status,
         (d.active_version_id IS NOT NULL AND lv.id <> d.active_version_id
            AND lv.status IN ('pending','processing')) AS is_updating,
         CASE WHEN av.id IS NULL THEN NULL ELSE ${versionJson('av')} END AS active_version,
         ${versionJson('lv')} AS latest_version
    FROM documents d
    LEFT JOIN document_versions av ON av.id = d.active_version_id
    JOIN LATERAL (
      SELECT * FROM document_versions v WHERE v.document_id = d.id ORDER BY v.version_number DESC LIMIT 1
    ) lv ON true`;

const LIST_SQL = `
  SELECT * FROM (${DOCUMENT_SELECT} WHERE d.user_id = $1) x
   WHERE ($2::text IS NULL OR x.status = $2)
     AND ($3::timestamptz IS NULL OR (x.created_at, x.id) < ($3::timestamptz, $4::uuid))
   ORDER BY x.created_at DESC, x.id DESC
   LIMIT $5`;

const FIND_SQL = `${DOCUMENT_SELECT} WHERE d.id = $1 AND d.user_id = $2`;

const VERSION_COLUMNS = `id, version_number, status, processing_stage, original_filename, mime_type, size_bytes,
  page_count, chunk_count, attempt_count, error_code, error_message, created_at, processed_at, activated_at`;

const LIST_VERSIONS_SQL = `SELECT ${VERSION_COLUMNS} FROM document_versions
  WHERE document_id = $1 AND user_id = $2 ORDER BY version_number DESC`;

const FIND_VERSION_SQL = `SELECT ${VERSION_COLUMNS}, storage_key FROM document_versions
  WHERE id = $1 AND document_id = $2 AND user_id = $3`;

interface VersionJson {
  id: string;
  versionNumber: number;
  status: VersionStatus;
  stage: string | null;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number | string;
  pageCount: number | null;
  chunkCount: number | null;
  attemptCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  processedAt: string | null;
  activatedAt: string | null;
}

interface DocumentRow {
  id: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  cursor_ts: string;
  status: DocumentStatus;
  is_updating: boolean;
  active_version: VersionJson | null;
  latest_version: VersionJson;
}

interface VersionRow {
  id: string;
  version_number: number;
  status: VersionStatus;
  processing_stage: string | null;
  original_filename: string;
  mime_type: string;
  size_bytes: string;
  page_count: number | null;
  chunk_count: number | null;
  attempt_count: number;
  error_code: string | null;
  error_message: string | null;
  created_at: Date;
  processed_at: Date | null;
  activated_at: Date | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : new Date(v).toISOString());

const fromJson = (v: VersionJson): VersionView => ({
  ...v,
  sizeBytes: Number(v.sizeBytes),
  createdAt: iso(v.createdAt)!,
  processedAt: iso(v.processedAt),
  activatedAt: iso(v.activatedAt),
});

const fromRow = (r: VersionRow): VersionView => ({
  id: r.id,
  versionNumber: r.version_number,
  status: r.status,
  stage: r.processing_stage,
  originalFilename: r.original_filename,
  mimeType: r.mime_type,
  sizeBytes: Number(r.size_bytes),
  pageCount: r.page_count,
  chunkCount: r.chunk_count,
  attemptCount: r.attempt_count,
  errorCode: r.error_code,
  errorMessage: r.error_message,
  createdAt: r.created_at.toISOString(),
  processedAt: iso(r.processed_at),
  activatedAt: iso(r.activated_at),
});

const toDocument = (r: DocumentRow): DocumentView => ({
  id: r.id,
  title: r.title,
  status: r.status,
  isUpdating: r.is_updating,
  activeVersion: r.active_version ? fromJson(r.active_version) : null,
  latestVersion: fromJson(r.latest_version),
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  cursorTs: r.cursor_ts,
});

export interface LockedDocument {
  id: string;
  title: string;
  activeVersionId: string | null;
  latestVersionNumber: number;
}

export interface NewVersion {
  id: string;
  documentId: string;
  userId: string;
  versionNumber: number;
  storageKey: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

/** Every method that reads tenant data takes the userId and filters on it. */
export class DocumentRepository {
  constructor(private readonly db: Queryable) {}

  async list(
    userId: string,
    opts: { limit: number; cursor?: Cursor; status?: DocumentStatus },
  ): Promise<DocumentView[]> {
    const { rows } = await this.db.query<DocumentRow>(LIST_SQL, [
      userId,
      opts.status ?? null,
      opts.cursor?.t ?? null,
      opts.cursor?.i ?? null,
      opts.limit,
    ]);
    return rows.map(toDocument);
  }

  async findForUser(userId: string, documentId: string): Promise<DocumentView | undefined> {
    const { rows } = await this.db.query<DocumentRow>(FIND_SQL, [documentId, userId]);
    return rows[0] ? toDocument(rows[0]) : undefined;
  }

  async listVersions(userId: string, documentId: string): Promise<VersionView[]> {
    const { rows } = await this.db.query<VersionRow>(LIST_VERSIONS_SQL, [documentId, userId]);
    return rows.map(fromRow);
  }

  async findVersion(
    userId: string,
    documentId: string,
    versionId: string,
  ): Promise<(VersionView & { storageKey: string }) | undefined> {
    const { rows } = await this.db.query<VersionRow & { storage_key: string }>(FIND_VERSION_SQL, [
      versionId,
      documentId,
      userId,
    ]);
    const r = rows[0];
    return r ? { ...fromRow(r), storageKey: r.storage_key } : undefined;
  }

  // ── transactional writes (callers pass a TxClient) ──────────────────────────────────────────

  async insertDocument(input: { id: string; userId: string; title: string }): Promise<void> {
    await this.db.query(
      `INSERT INTO documents (id, user_id, title, latest_version_number) VALUES ($1, $2, $3, 1)`,
      [input.id, input.userId, input.title],
    );
  }

  /** Row-locks the document (serializes with new-version uploads, activation and deletion). */
  async lockForUser(userId: string, documentId: string): Promise<LockedDocument | undefined> {
    const { rows } = await this.db.query<{
      id: string;
      title: string;
      active_version_id: string | null;
      latest_version_number: number;
    }>(
      `SELECT id, title, active_version_id, latest_version_number FROM documents
        WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [documentId, userId],
    );
    const r = rows[0];
    return r
      ? {
          id: r.id,
          title: r.title,
          activeVersionId: r.active_version_id,
          latestVersionNumber: r.latest_version_number,
        }
      : undefined;
  }

  async incrementLatestVersion(documentId: string): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>(
      `UPDATE documents SET latest_version_number = latest_version_number + 1 WHERE id = $1
       RETURNING latest_version_number AS n`,
      [documentId],
    );
    return rows[0]!.n;
  }

  async versionSha(versionId: string): Promise<string | undefined> {
    const { rows } = await this.db.query<{ sha256: string }>(
      `SELECT sha256 FROM document_versions WHERE id = $1`,
      [versionId],
    );
    return rows[0]?.sha256;
  }

  async insertVersion(v: NewVersion): Promise<void> {
    await this.db.query(
      `INSERT INTO document_versions (id, document_id, user_id, version_number, status, storage_key,
         original_filename, mime_type, size_bytes, sha256)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, $9)`,
      [
        v.id,
        v.documentId,
        v.userId,
        v.versionNumber,
        v.storageKey,
        v.originalFilename,
        v.mimeType,
        v.sizeBytes,
        v.sha256,
      ],
    );
  }
}
