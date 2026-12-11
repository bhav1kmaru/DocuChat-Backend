import type { Queryable } from '../../infrastructure/db/tx.js';
import type { Cursor } from '../../shared/http/pagination.js';
import type {
  CitationView,
  MessageAbstainReason,
  MessageRole,
  MessageStatus,
  MessageView,
} from './chat.types.js';

const COLUMNS = `id, conversation_id, role, status, content, abstain_reason, error_code, created_at, completed_at,
  created_at::text AS cursor_ts`;

/* clock_timestamp(), not now(): the user message and the assistant placeholder are inserted in the
   same transaction and must still sort in insertion order. */
const INSERT_SQL = `INSERT INTO messages (conversation_id, user_id, role, status, content, model, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
  RETURNING ${COLUMNS}`;

/** Prior turns for the prompt: user questions and successful answers only (no abstentions/failures). */
const HISTORY_SQL = `SELECT role, content FROM messages
  WHERE conversation_id = $1 AND user_id = $2 AND (role = 'user' OR status = 'completed')
  ORDER BY created_at DESC, id DESC
  LIMIT $3`;

/* Only a message that is still streaming can be finalized: if the reconciler already failed it,
   or the conversation was deleted, nothing is written. */
const FINALIZE_SQL = `UPDATE messages
  SET status = $3, content = $4, abstain_reason = $5, model = $6, retrieval = $7, usage = $8,
      latency_ms = $9, error_code = $10, completed_at = now()
  WHERE id = $1 AND user_id = $2 AND status = 'streaming'
  RETURNING ${COLUMNS}`;

/** Locks cited documents against concurrent deletion until the citations are committed. */
const LOCK_DOCUMENTS_SQL = `SELECT id FROM documents WHERE user_id = $1 AND id = ANY($2::uuid[]) FOR SHARE`;

const CITATION_COLUMNS = `message_id, source_index, document_id, document_title, version_id, version_number,
  page_start, page_end, snippet, chunk_id`;

/* chunk_id is resolved by a join: if the cited chunk was purged meanwhile (version superseded),
   the citation keeps its snapshot fields with chunk_id NULL instead of failing the foreign key. */
const INSERT_CITATIONS_SQL = `INSERT INTO message_citations (message_id, user_id, document_id, version_id, chunk_id,
    source_index, document_title, version_number, page_start, page_end, snippet)
  SELECT $1, $2, x.document_id, x.version_id, c.id, x.source_index, x.document_title, x.version_number,
         x.page_start, x.page_end, x.snippet
    FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::int[], $7::text[], $8::int[], $9::int[], $10::int[],
                $11::text[])
         AS x(document_id, version_id, chunk_id, source_index, document_title, version_number, page_start,
              page_end, snippet)
    LEFT JOIN document_chunks c ON c.id = x.chunk_id AND c.user_id = $2
  RETURNING ${CITATION_COLUMNS}`;

const LIST_SQL = `SELECT ${COLUMNS} FROM messages
  WHERE conversation_id = $1 AND user_id = $2
    AND ($3::timestamptz IS NULL OR (created_at, id) > ($3::timestamptz, $4::uuid))
  ORDER BY created_at, id
  LIMIT $5`;

const CITATIONS_FOR_SQL = `SELECT ${CITATION_COLUMNS} FROM message_citations
  WHERE user_id = $1 AND message_id = ANY($2::uuid[])
  ORDER BY source_index`;

interface MessageRow {
  id: string;
  conversation_id: string;
  role: MessageRole;
  status: MessageStatus;
  content: string;
  abstain_reason: MessageAbstainReason | null;
  error_code: string | null;
  created_at: Date;
  completed_at: Date | null;
  cursor_ts: string;
}

interface CitationRow {
  message_id: string;
  source_index: number;
  document_id: string;
  document_title: string;
  version_id: string;
  version_number: number;
  page_start: number;
  page_end: number;
  snippet: string;
  chunk_id: string | null;
}

const toMessage = (r: MessageRow, citations: CitationView[] = []): MessageView => ({
  id: r.id,
  conversationId: r.conversation_id,
  role: r.role,
  status: r.status,
  content: r.content,
  abstainReason: r.abstain_reason,
  errorCode: r.error_code,
  createdAt: r.created_at,
  completedAt: r.completed_at,
  cursorTs: r.cursor_ts,
  citations,
});

const toCitation = (r: CitationRow): CitationView => ({
  sourceIndex: r.source_index,
  documentId: r.document_id,
  documentTitle: r.document_title,
  versionId: r.version_id,
  versionNumber: r.version_number,
  pageStart: r.page_start,
  pageEnd: r.page_end,
  snippet: r.snippet,
  chunkId: r.chunk_id,
});

export interface NewCitation {
  sourceIndex: number;
  documentId: string;
  versionId: string;
  chunkId: string;
  documentTitle: string;
  versionNumber: number;
  pageStart: number;
  pageEnd: number;
  snippet: string;
}

export interface FinalizeFields {
  status: Exclude<MessageStatus, 'streaming'>;
  content: string;
  abstainReason: MessageAbstainReason | null;
  model: string | null;
  retrieval: unknown;
  usage: unknown;
  latencyMs: number;
  errorCode: string | null;
}

/** Messages and their citations. Every query is scoped by user_id. */
export class MessageRepository {
  constructor(private readonly db: Queryable) {}

  async insert(args: {
    conversationId: string;
    userId: string;
    role: MessageRole;
    status: 'completed' | 'streaming';
    content: string;
    model: string | null;
  }): Promise<MessageView> {
    const { rows } = await this.db.query<MessageRow>(INSERT_SQL, [
      args.conversationId,
      args.userId,
      args.role,
      args.status,
      args.content,
      args.model,
    ]);
    return toMessage(rows[0]!);
  }

  /** The most recent `limit` turns usable as history, oldest first. */
  async recentHistory(userId: string, conversationId: string, limit: number) {
    if (limit <= 0) return [];
    const { rows } = await this.db.query<{ role: MessageRole; content: string }>(HISTORY_SQL, [
      conversationId,
      userId,
      limit,
    ]);
    return rows.reverse();
  }

  async finalize(userId: string, id: string, f: FinalizeFields): Promise<MessageView | undefined> {
    const { rows } = await this.db.query<MessageRow>(FINALIZE_SQL, [
      id,
      userId,
      f.status,
      f.content,
      f.abstainReason,
      f.model,
      f.retrieval === null ? null : JSON.stringify(f.retrieval),
      f.usage === null ? null : JSON.stringify(f.usage),
      f.latencyMs,
      f.errorCode,
    ]);
    return rows[0] ? toMessage(rows[0]) : undefined;
  }

  /** Returns the ids that still exist (and are now share-locked until commit). */
  async lockDocuments(userId: string, documentIds: string[]): Promise<Set<string>> {
    const { rows } = await this.db.query<{ id: string }>(LOCK_DOCUMENTS_SQL, [userId, documentIds]);
    return new Set(rows.map((r) => r.id));
  }

  async insertCitations(userId: string, messageId: string, cs: NewCitation[]): Promise<CitationView[]> {
    if (cs.length === 0) return [];
    const { rows } = await this.db.query<CitationRow>(INSERT_CITATIONS_SQL, [
      messageId,
      userId,
      cs.map((c) => c.documentId),
      cs.map((c) => c.versionId),
      cs.map((c) => c.chunkId),
      cs.map((c) => c.sourceIndex),
      cs.map((c) => c.documentTitle),
      cs.map((c) => c.versionNumber),
      cs.map((c) => c.pageStart),
      cs.map((c) => c.pageEnd),
      cs.map((c) => c.snippet),
    ]);
    return rows.map(toCitation).sort((a, b) => a.sourceIndex - b.sourceIndex);
  }

  /** A page of messages in chronological order, each with its citations. */
  async list(userId: string, conversationId: string, limit: number, cursor?: Cursor): Promise<MessageView[]> {
    const { rows } = await this.db.query<MessageRow>(LIST_SQL, [
      conversationId,
      userId,
      cursor?.t ?? null,
      cursor?.i ?? null,
      limit,
    ]);
    if (rows.length === 0) return [];
    const cites = await this.db.query<CitationRow>(CITATIONS_FOR_SQL, [userId, rows.map((r) => r.id)]);
    const byMessage = new Map<string, CitationView[]>();
    for (const c of cites.rows) {
      const list = byMessage.get(c.message_id) ?? [];
      list.push(toCitation(c));
      byMessage.set(c.message_id, list);
    }
    return rows.map((r) => toMessage(r, byMessage.get(r.id)));
  }
}
