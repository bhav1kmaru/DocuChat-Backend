import type { Queryable } from '../../infrastructure/db/tx.js';
import type { Cursor } from '../../shared/http/pagination.js';
import type { ConversationView } from './chat.types.js';

/** Conversations sort by most recent activity; the expression matches conversations_user_recent_idx. */
const COLUMNS = `id, title, last_message_at, created_at, updated_at,
  COALESCE(last_message_at, created_at)::text AS cursor_ts`;

const INSERT_SQL = `INSERT INTO conversations (user_id, title) VALUES ($1, COALESCE($2, 'New conversation'))
  RETURNING ${COLUMNS}`;

const LIST_SQL = `SELECT ${COLUMNS} FROM conversations
  WHERE user_id = $1
    AND ($2::timestamptz IS NULL OR (COALESCE(last_message_at, created_at), id) < ($2::timestamptz, $3::uuid))
  ORDER BY COALESCE(last_message_at, created_at) DESC, id DESC
  LIMIT $4`;

const FIND_SQL = `SELECT ${COLUMNS} FROM conversations WHERE id = $1 AND user_id = $2`;

/** Serializes message sends within a conversation; also tells whether this is the first message. */
const LOCK_SQL = `SELECT c.id, c.title, EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id) AS has_messages
  FROM conversations c WHERE c.id = $1 AND c.user_id = $2 FOR UPDATE`;

const TOUCH_SQL = `UPDATE conversations SET last_message_at = now(), title = COALESCE($3, title)
  WHERE id = $1 AND user_id = $2`;

const DELETE_SQL = `DELETE FROM conversations WHERE id = $1 AND user_id = $2`;

interface ConversationRow {
  id: string;
  title: string;
  last_message_at: Date | null;
  created_at: Date;
  updated_at: Date;
  cursor_ts: string;
}

const toView = (r: ConversationRow): ConversationView => ({
  id: r.id,
  title: r.title,
  lastMessageAt: r.last_message_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  cursorTs: r.cursor_ts,
});

/** Every query is scoped by user_id; a conversation owned by someone else simply does not exist. */
export class ConversationRepository {
  constructor(private readonly db: Queryable) {}

  async insert(userId: string, title: string | null): Promise<ConversationView> {
    const { rows } = await this.db.query<ConversationRow>(INSERT_SQL, [userId, title]);
    return toView(rows[0]!);
  }

  async list(userId: string, limit: number, cursor?: Cursor): Promise<ConversationView[]> {
    const { rows } = await this.db.query<ConversationRow>(LIST_SQL, [
      userId,
      cursor?.t ?? null,
      cursor?.i ?? null,
      limit,
    ]);
    return rows.map(toView);
  }

  async find(userId: string, id: string): Promise<ConversationView | undefined> {
    const { rows } = await this.db.query<ConversationRow>(FIND_SQL, [id, userId]);
    return rows[0] ? toView(rows[0]) : undefined;
  }

  async lockForSend(userId: string, id: string) {
    const { rows } = await this.db.query<{ id: string; title: string; has_messages: boolean }>(LOCK_SQL, [
      id,
      userId,
    ]);
    return rows[0] ? { id: rows[0].id, title: rows[0].title, hasMessages: rows[0].has_messages } : undefined;
  }

  async touch(userId: string, id: string, newTitle: string | null): Promise<void> {
    await this.db.query(TOUCH_SQL, [id, userId, newTitle]);
  }

  async delete(userId: string, id: string): Promise<boolean> {
    const res = await this.db.query(DELETE_SQL, [id, userId]);
    return (res.rowCount ?? 0) > 0;
  }
}
