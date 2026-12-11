import type { Pool, PoolClient, QueryResultRow } from 'pg';

/** Minimal query surface shared by Pool and PoolClient, so repositories work inside or outside a tx. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export type TxClient = PoolClient;

/**
 * Runs `fn` inside a transaction on a dedicated client. Commits on success, rolls back on any
 * error (and rethrows). The client is always released; a client whose ROLLBACK failed is
 * destroyed rather than returned to the pool.
 */
export async function withTransaction<T>(pool: Pool, fn: (tx: TxClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}
