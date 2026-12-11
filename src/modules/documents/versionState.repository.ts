import type { Queryable } from '../../infrastructure/db/tx.js';

export type ProcessingStage = 'extracting' | 'chunking' | 'embedding' | 'committing';

export interface ClaimedVersion {
  id: string;
  documentId: string;
  userId: string;
  versionNumber: number;
  storageKey: string;
  mimeType: string;
  originalFilename: string;
  documentTitle: string;
  attempt: number;
}

/**
 * State transitions for document versions, used by the ingestion worker. Every transition is a
 * guarded UPDATE (WHERE status IN …), so a late or duplicate worker can never move a version
 * backwards or touch a version that was already finished, failed or deleted.
 */
export class VersionStateRepository {
  constructor(private readonly db: Queryable) {}

  /** pending|processing → processing. Returns undefined if the version is gone or already terminal. */
  async claim(versionId: string, userId: string): Promise<ClaimedVersion | undefined> {
    const { rows } = await this.db.query<{
      id: string;
      document_id: string;
      user_id: string;
      version_number: number;
      storage_key: string;
      mime_type: string;
      original_filename: string;
      title: string;
      attempt_count: number;
    }>(
      `UPDATE document_versions v
          SET status = 'processing', processing_stage = 'extracting', attempt_count = v.attempt_count + 1,
              processing_started_at = now(), error_code = NULL, error_message = NULL
         FROM documents d
        WHERE v.id = $1 AND v.user_id = $2 AND d.id = v.document_id
          AND v.status IN ('pending','processing')
      RETURNING v.id, v.document_id, v.user_id, v.version_number, v.storage_key, v.mime_type,
                v.original_filename, d.title, v.attempt_count`,
      [versionId, userId],
    );
    const r = rows[0];
    return r
      ? {
          id: r.id,
          documentId: r.document_id,
          userId: r.user_id,
          versionNumber: r.version_number,
          storageKey: r.storage_key,
          mimeType: r.mime_type,
          originalFilename: r.original_filename,
          documentTitle: r.title,
          attempt: r.attempt_count,
        }
      : undefined;
  }

  async setStage(versionId: string, stage: ProcessingStage): Promise<void> {
    await this.db.query(
      `UPDATE document_versions SET processing_stage = $2 WHERE id = $1 AND status = 'processing'`,
      [versionId, stage],
    );
  }

  /** pending|processing → failed. Never touches the document's active version. */
  async markFailed(versionId: string, code: string, message: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE document_versions
          SET status = 'failed', processing_stage = NULL, error_code = $2, error_message = $3, processed_at = now()
        WHERE id = $1 AND status IN ('pending','processing')`,
      [versionId, code, message],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // ── reconciler queries ──────────────────────────────────────────────────────────────────

  async findPendingOlderThan(ms: number, limit = 100) {
    const { rows } = await this.db.query<{ id: string; document_id: string; user_id: string }>(
      `SELECT id, document_id, user_id FROM document_versions
        WHERE status = 'pending' AND created_at < now() - ($1::int * interval '1 millisecond')
        ORDER BY created_at LIMIT $2`,
      [ms, limit],
    );
    return rows.map((r) => ({ versionId: r.id, documentId: r.document_id, userId: r.user_id }));
  }

  async findProcessingStartedBefore(ms: number, limit = 100) {
    const { rows } = await this.db.query<{ id: string; document_id: string; user_id: string }>(
      `SELECT id, document_id, user_id FROM document_versions
        WHERE status = 'processing' AND processing_started_at < now() - ($1::int * interval '1 millisecond')
        ORDER BY processing_started_at LIMIT $2`,
      [ms, limit],
    );
    return rows.map((r) => ({ versionId: r.id, documentId: r.document_id, userId: r.user_id }));
  }
}
