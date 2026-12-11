import type { Pool } from 'pg';
import { withTransaction } from '../../infrastructure/db/tx.js';
import type { IngestionQueue } from '../../infrastructure/queue/ingestionQueue.js';
import { AppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';
import type { Logger } from '../../shared/logger.js';
import type { StorageCleanup } from '../maintenance/storageCleanup.js';

export const REDACTED_ANSWER = '[This answer was removed because its source document was deleted.]';

/**
 * Permanently deletes a document and everything derived from it:
 *   versions, chunks + embeddings (FK cascade), citations (FK cascade), original files (outbox),
 *   and the text of assistant answers that cited it (redacted — they are derived from the document).
 * The user's own questions are kept.
 */
export class DeletionService {
  constructor(
    private readonly pool: Pool,
    private readonly cleanup: StorageCleanup,
    private readonly queue: IngestionQueue,
    private readonly logger: Logger,
  ) {}

  async deleteDocument(userId: string, documentId: string): Promise<void> {
    const result = await withTransaction(this.pool, async (tx) => {
      // Same row lock as uploads and activation: deletion and activation can't interleave.
      const locked = await tx.query(`SELECT id FROM documents WHERE id = $1 AND user_id = $2 FOR UPDATE`, [
        documentId,
        userId,
      ]);
      if (locked.rowCount === 0) return undefined;

      const inflight = await tx.query<{ id: string }>(
        `SELECT id FROM document_versions WHERE document_id = $1 AND status IN ('pending','processing')`,
        [documentId],
      );
      const outbox = await tx.query<{ id: string }>(
        `INSERT INTO storage_deletions (storage_key)
         SELECT storage_key FROM document_versions WHERE document_id = $1
         RETURNING id`,
        [documentId],
      );
      const redacted = await tx.query(
        `UPDATE messages SET content = $3, status = 'redacted', retrieval = NULL, abstain_reason = NULL
          WHERE user_id = $2
            AND id IN (SELECT message_id FROM message_citations WHERE document_id = $1)`,
        [documentId, userId, REDACTED_ANSWER],
      );
      await tx.query(`DELETE FROM documents WHERE id = $1 AND user_id = $2`, [documentId, userId]);
      return {
        outboxIds: outbox.rows.map((r) => r.id),
        inflightVersionIds: inflight.rows.map((r) => r.id),
        redactedMessages: redacted.rowCount ?? 0,
      };
    });

    if (!result) throw AppError.notFound(ErrorCode.DOCUMENT_NOT_FOUND, 'Document not found');

    // Post-commit, best effort: the outbox + reconciler guarantee eventual completion.
    const files = await this.cleanup.processIds(result.outboxIds).catch((err: unknown) => {
      this.logger.warn({ err }, 'immediate file cleanup failed; outbox will retry');
      return { deleted: 0, failed: result.outboxIds.length };
    });
    for (const versionId of result.inflightVersionIds) {
      // An already-active job can't be removed; it no-ops itself when it finds the document gone.
      await this.queue.remove(versionId).catch(() => undefined);
    }

    this.logger.info(
      {
        documentId,
        filesDeleted: files.deleted,
        filesPending: files.failed,
        redactedMessages: result.redactedMessages,
      },
      'document deleted',
    );
  }
}
