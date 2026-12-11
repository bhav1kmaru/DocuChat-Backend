import type { Pool } from 'pg';
import type { StorageProvider } from '../../infrastructure/storage/StorageProvider.js';
import type { Logger } from '../../shared/logger.js';

interface OutboxRow {
  id: string;
  storage_key: string;
}

/**
 * Drains the `storage_deletions` outbox. Rows are written in the same transaction that removes
 * database records, so file deletion is guaranteed to be retried until it succeeds.
 * storage.delete is idempotent, so concurrent drains (API + worker) are harmless.
 */
export class StorageCleanup {
  constructor(
    private readonly pool: Pool,
    private readonly storage: StorageProvider,
    private readonly logger: Logger,
  ) {}

  /** Immediate best-effort attempt for specific outbox rows (called right after a commit). */
  async processIds(ids: string[]): Promise<{ deleted: number; failed: number }> {
    if (ids.length === 0) return { deleted: 0, failed: 0 };
    const { rows } = await this.pool.query<OutboxRow>(
      `SELECT id, storage_key FROM storage_deletions WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return this.process(rows);
  }

  /** Periodic sweep (maintenance job). */
  async drain(limit = 100): Promise<{ deleted: number; failed: number }> {
    const { rows } = await this.pool.query<OutboxRow>(
      `SELECT id, storage_key FROM storage_deletions ORDER BY created_at LIMIT $1`,
      [limit],
    );
    return this.process(rows);
  }

  private async process(rows: OutboxRow[]) {
    let deleted = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        await this.storage.delete(row.storage_key);
        await this.pool.query(`DELETE FROM storage_deletions WHERE id = $1`, [row.id]);
        deleted++;
      } catch (err) {
        failed++;
        const message = err instanceof Error ? err.message.slice(0, 500) : 'unknown error';
        await this.pool
          .query(`UPDATE storage_deletions SET attempts = attempts + 1, last_error = $2 WHERE id = $1`, [
            row.id,
            message,
          ])
          .catch(() => undefined);
        this.logger.warn({ outboxId: row.id, err: { message } }, 'storage deletion failed; will retry');
      }
    }
    return { deleted, failed };
  }
}
