import type { Queryable } from '../../infrastructure/db/tx.js';

export interface RefreshTokenRecord {
  id: string;
  userId: string;
  familyId: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

interface Row {
  id: string;
  user_id: string;
  family_id: string;
  expires_at: Date;
  revoked_at: Date | null;
}

const toRecord = (r: Row): RefreshTokenRecord => ({
  id: r.id,
  userId: r.user_id,
  familyId: r.family_id,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
});

export class RefreshTokenRepository {
  constructor(private readonly db: Queryable) {}

  async insert(input: {
    userId: string;
    familyId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) VALUES ($1, $2, $3, $4) RETURNING id`,
      [input.userId, input.familyId, input.tokenHash, input.expiresAt],
    );
    return rows[0]!.id;
  }

  /** Locks the row so concurrent refreshes of the same token serialize (must run inside a transaction). */
  async findByHashForUpdate(tokenHash: string): Promise<RefreshTokenRecord | undefined> {
    const { rows } = await this.db.query<Row>(
      `SELECT id, user_id, family_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`,
      [tokenHash],
    );
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async findByHash(tokenHash: string): Promise<RefreshTokenRecord | undefined> {
    const { rows } = await this.db.query<Row>(
      `SELECT id, user_id, family_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async markReplaced(id: string, replacedBy: string): Promise<void> {
    await this.db.query(`UPDATE refresh_tokens SET revoked_at = now(), replaced_by = $2 WHERE id = $1`, [
      id,
      replacedBy,
    ]);
  }

  async revokeFamily(familyId: string): Promise<number> {
    const res = await this.db.query(
      `UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`,
      [familyId],
    );
    return res.rowCount ?? 0;
  }
}
