export type MessageRole = 'user' | 'assistant';
export type MessageStatus = 'streaming' | 'completed' | 'abstained' | 'failed' | 'cancelled' | 'redacted';
export type MessageAbstainReason =
  'no_documents' | 'low_similarity' | 'model_insufficient' | 'no_valid_citations';

export interface ConversationView {
  id: string;
  title: string;
  lastMessageAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** Keyset cursor component, kept as Postgres text for microsecond precision. */
  cursorTs: string;
}

/** A citation as stored: everything except sourceIndex was looked up server-side, never model output. */
export interface CitationView {
  sourceIndex: number;
  documentId: string;
  documentTitle: string;
  versionId: string;
  versionNumber: number;
  pageStart: number;
  pageEnd: number;
  snippet: string;
  /** NULL once the version is superseded and its chunks purged; the snapshot fields remain. */
  chunkId: string | null;
}

export interface MessageView {
  id: string;
  conversationId: string;
  role: MessageRole;
  status: MessageStatus;
  content: string;
  abstainReason: MessageAbstainReason | null;
  errorCode: string | null;
  createdAt: Date;
  completedAt: Date | null;
  cursorTs: string;
  citations: CitationView[];
}
