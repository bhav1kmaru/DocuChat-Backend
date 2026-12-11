import type { CitationView, ConversationView, MessageView } from './chat.types.js';

export const toConversationDto = (c: ConversationView) => ({
  id: c.id,
  title: c.title,
  lastMessageAt: c.lastMessageAt,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

export const toCitationDto = (c: CitationView) => ({
  sourceIndex: c.sourceIndex,
  documentId: c.documentId,
  documentTitle: c.documentTitle,
  versionId: c.versionId,
  versionNumber: c.versionNumber,
  pageStart: c.pageStart,
  pageEnd: c.pageEnd,
  snippet: c.snippet,
  chunkId: c.chunkId,
});

export const toMessageDto = (m: MessageView) => ({
  id: m.id,
  conversationId: m.conversationId,
  role: m.role,
  status: m.status,
  content: m.content,
  abstainReason: m.abstainReason,
  error: m.errorCode ? { code: m.errorCode } : null,
  citations: m.citations.map(toCitationDto),
  createdAt: m.createdAt,
  completedAt: m.completedAt,
});
