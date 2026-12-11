import type { Pool } from 'pg';
import { toVectorParam } from '../../infrastructure/db/vector.js';
import { withTransaction, type TxClient } from '../../infrastructure/db/tx.js';
import type { Logger } from '../../shared/logger.js';
import type { StorageCleanup } from '../maintenance/storageCleanup.js';

export interface ChunkInput {
  chunkIndex: number;
  chunkType: 'text' | 'table';
  content: string;
  tokenCount: number;
  pageStart: number;
  pageEnd: number;
  metadata: Record<string, unknown>;
  embedding: number[];
}

export interface CommitInput {
  versionId: string;
  documentId: string;
  userId: string;
  chunks: ChunkInput[];
  pageCount: number;
  embeddingModel: string;
  embeddingDimensions: number;
  embeddingTokens: number;
  parserVersion: string;
  processingConfig: Record<string, unknown>;
}

export type CommitResult =
  | { outcome: 'activated'; supersededVersionId: string | null }
  /** A newer version is already active; this one was retired without ever becoming visible. */
  | { outcome: 'superseded' }
  /** The document was deleted or the version is no longer processing (e.g. failed by the reconciler). */
  | { outcome: 'stale' };

const COLUMNS_PER_ROW = 11;
const ROWS_PER_INSERT = 200;

/**
 * Commits a processed version's chunks AND activates it in ONE transaction. This is what makes
 * version replacement safe:
 *  - retrieval joins chunks on documents.active_version_id, and that pointer moves in the same
 *    commit that makes the new chunks exist and deletes the old ones — readers see either the old
 *    version or the new one, never a mix and never a partially-chunked version;
 *  - the document row lock serializes with uploads and deletion;
 *  - a failure anywhere rolls everything back and leaves the active version untouched.
 */
export class VersionActivationService {
  constructor(
    private readonly pool: Pool,
    private readonly cleanup: StorageCleanup,
    private readonly logger: Logger,
  ) {}

  async commitAndActivate(input: CommitInput): Promise<CommitResult> {
    const result = await withTransaction(this.pool, async (tx) => {
      const doc = await tx.query<{ active_version_id: string | null; active_number: number | null }>(
        `SELECT d.active_version_id, av.version_number AS active_number
           FROM documents d LEFT JOIN document_versions av ON av.id = d.active_version_id
          WHERE d.id = $1 AND d.user_id = $2
          FOR UPDATE OF d`,
        [input.documentId, input.userId],
      );
      const current = doc.rows[0];
      if (!current) return { outcome: 'stale' as const, outboxIds: [] };

      const ver = await tx.query<{ status: string; version_number: number }>(
        `SELECT status, version_number FROM document_versions WHERE id = $1 AND document_id = $2 FOR UPDATE`,
        [input.versionId, input.documentId],
      );
      const version = ver.rows[0];
      if (!version || version.status !== 'processing') return { outcome: 'stale' as const, outboxIds: [] };

      // Guard against out-of-order completion: never replace a newer active version.
      if (current.active_number !== null && current.active_number >= version.version_number) {
        const outboxIds = await this.retire(tx, input.versionId);
        return { outcome: 'superseded' as const, outboxIds };
      }

      await tx.query(`DELETE FROM document_chunks WHERE version_id = $1`, [input.versionId]);
      await this.insertChunks(tx, input);

      await tx.query(
        `UPDATE document_versions
            SET status = 'ready', processing_stage = NULL, chunk_count = $2, page_count = $3,
                embedding_model = $4, embedding_dimensions = $5, embedding_tokens = $6,
                parser_version = $7, processing_config = $8::jsonb, error_code = NULL, error_message = NULL,
                processed_at = now(), activated_at = now()
          WHERE id = $1`,
        [
          input.versionId,
          input.chunks.length,
          input.pageCount,
          input.embeddingModel,
          input.embeddingDimensions,
          input.embeddingTokens,
          input.parserVersion,
          JSON.stringify(input.processingConfig),
        ],
      );
      await tx.query(`UPDATE documents SET active_version_id = $2 WHERE id = $1`, [
        input.documentId,
        input.versionId,
      ]);

      const previous = current.active_version_id;
      const outboxIds = previous ? await this.retire(tx, previous) : [];
      return { outcome: 'activated' as const, supersededVersionId: previous, outboxIds };
    });

    if (result.outboxIds.length > 0) {
      await this.cleanup.processIds(result.outboxIds).catch((err: unknown) => {
        this.logger.warn({ err }, 'post-activation file cleanup failed; outbox will retry');
      });
    }
    this.logger.info(
      {
        versionId: input.versionId,
        documentId: input.documentId,
        outcome: result.outcome,
        chunks: input.chunks.length,
      },
      'version commit finished',
    );
    if (result.outcome === 'activated') {
      return { outcome: 'activated', supersededVersionId: result.supersededVersionId };
    }
    return { outcome: result.outcome };
  }

  /** Marks a version superseded, deletes its chunks/embeddings and queues its file for deletion. */
  private async retire(tx: TxClient, versionId: string): Promise<string[]> {
    await tx.query(
      `UPDATE document_versions SET status = 'superseded', superseded_at = now(), processing_stage = NULL
        WHERE id = $1`,
      [versionId],
    );
    await tx.query(`DELETE FROM document_chunks WHERE version_id = $1`, [versionId]);
    const outbox = await tx.query<{ id: string }>(
      `INSERT INTO storage_deletions (storage_key) SELECT storage_key FROM document_versions WHERE id = $1
       RETURNING id`,
      [versionId],
    );
    return outbox.rows.map((r) => r.id);
  }

  private async insertChunks(tx: TxClient, input: CommitInput): Promise<void> {
    for (let start = 0; start < input.chunks.length; start += ROWS_PER_INSERT) {
      const batch = input.chunks.slice(start, start + ROWS_PER_INSERT);
      const params: unknown[] = [];
      const tuples = batch.map((c, i) => {
        const b = i * COLUMNS_PER_ROW;
        params.push(
          input.versionId,
          input.documentId,
          input.userId,
          c.chunkIndex,
          c.chunkType,
          c.content.replaceAll('\u0000', ''), // Postgres text cannot hold NUL
          c.tokenCount,
          c.pageStart,
          c.pageEnd,
          JSON.stringify(c.metadata),
          toVectorParam(c.embedding),
        );
        const p = (n: number) => `$${b + n}`;
        return `(${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}, ${p(8)}, ${p(9)}, ${p(10)}::jsonb, ${p(11)}::vector)`;
      });
      // Only generated placeholders are interpolated; every value is a bound parameter.
      const sql = `INSERT INTO document_chunks (version_id, document_id, user_id, chunk_index, chunk_type, content,
        token_count, page_start, page_end, metadata, embedding) VALUES ${tuples.join(', ')}`;
      await tx.query(sql, params);
    }
  }
}
