import type { Queryable } from '../../infrastructure/db/tx.js';

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: Date;
}

export interface UserWithHash extends User {
  passwordHash: string;
}

interface UserRow {
  id: string;
  email: string;
  display_name: string | null;
  created_at: Date;
  password_hash: string;
}

const toUser = (r: UserRow): User => ({
  id: r.id,
  email: r.email,
  displayName: r.display_name,
  createdAt: r.created_at,
});

export class UserRepository {
  constructor(private readonly db: Queryable) {}

  async create(input: { email: string; passwordHash: string; displayName: string | null }): Promise<User> {
    const { rows } = await this.db.query<UserRow>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3)
       RETURNING id, email, display_name, created_at, password_hash`,
      [input.email, input.passwordHash, input.displayName],
    );
    return toUser(rows[0]!);
  }

  async findByEmailWithHash(email: string): Promise<UserWithHash | undefined> {
    const { rows } = await this.db.query<UserRow>(
      `SELECT id, email, display_name, created_at, password_hash FROM users WHERE email = $1`,
      [email],
    );
    const r = rows[0];
    return r ? { ...toUser(r), passwordHash: r.password_hash } : undefined;
  }

  async findById(id: string): Promise<User | undefined> {
    const { rows } = await this.db.query<UserRow>(
      `SELECT id, email, display_name, created_at, password_hash FROM users WHERE id = $1`,
      [id],
    );
    return rows[0] ? toUser(rows[0]) : undefined;
  }
}
