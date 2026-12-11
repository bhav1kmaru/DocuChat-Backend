import type { Pool } from 'pg';
import { withTransaction } from '../../infrastructure/db/tx.js';
import type { ChatClient } from '../../infrastructure/openai/chatClient.js';
import { AppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';
import { decodeCursor, encodeCursor } from '../../shared/http/pagination.js';
import type { Logger } from '../../shared/logger.js';
import { REDACTED_ANSWER } from '../documents/deletion.service.js';
import type { Tokenizer } from '../ingestion/chunking/tokenizer.js';
import { isSentinelAnswer, SentinelGate, snippetOf, validateAnswer } from '../rag/answerValidation.js';
import { recentTurns, type HistoryTurn } from '../rag/history.js';
import { ABSTAIN_TEXT, buildAnswerMessages } from '../rag/prompts.js';
import type { RetrievalDiagnostics, Source } from '../rag/rag.types.js';
import type { RetrievalService } from '../rag/retrieval.service.js';
import { llmTimeout, toChatError } from './chat.errors.js';
import type { ConversationView, MessageAbstainReason, MessageView } from './chat.types.js';
import { ConversationRepository } from './conversation.repository.js';
import { MessageRepository, type FinalizeFields, type NewCitation } from './message.repository.js';

export interface ChatServiceOptions {
  model: string;
  maxOutputTokens: number;
  temperature: number;
  historyMaxTurns: number;
  historyMaxTokens: number;
  /** Hard cap on one generation (retrieval + streaming), whatever the upstream does. */
  generationTimeoutMs: number;
}

export interface SendMessageInput {
  content: string;
  documentIds?: string[];
}

/** A message accepted for answering: the question is stored and an assistant placeholder exists. */
export interface PendingGeneration {
  userId: string;
  conversationId: string;
  question: string;
  documentIds: string[] | null;
  history: HistoryTurn[];
  userMessage: MessageView;
  assistantMessage: MessageView;
  startedAt: number;
}

interface Usage {
  embeddingTokens: number;
  rewritePromptTokens: number;
  rewriteCompletionTokens: number;
  promptTokens: number;
  completionTokens: number;
}

interface Outcome {
  status: FinalizeFields['status'];
  content: string;
  abstainReason: MessageAbstainReason | null;
  cited: Source[];
  errorCode: string | null;
  model: string | null;
}

const conversationNotFound = () =>
  AppError.notFound(ErrorCode.CONVERSATION_NOT_FOUND, 'Conversation not found');

const TITLE_MAX_CHARS = 80;
const titleFrom = (question: string) => {
  const line = question.replace(/\s+/g, ' ').trim();
  const chars = Array.from(line);
  return chars.length <= TITLE_MAX_CHARS ? line : `${chars.slice(0, TITLE_MAX_CHARS - 1).join('')}…`;
};

/**
 * Conversations and grounded answering.
 *
 * Sending a message is split in two so the HTTP layer can report request errors (404, 409) as
 * ordinary JSON before it commits to a streamed response:
 *   beginMessage – ownership checks, stores the question and a 'streaming' assistant placeholder
 *                  (the partial unique index makes a second concurrent send a 409)
 *   generate     – retrieval → evidence gate → streamed answer → citation validation → persist
 * Whatever happens in generate, the placeholder is finalized (completed / abstained / failed /
 * cancelled); the reconciler fails any placeholder orphaned by a crash.
 */
export class ChatService {
  constructor(
    private readonly pool: Pool,
    private readonly retrieval: RetrievalService,
    private readonly chat: ChatClient,
    private readonly tokenizer: Tokenizer,
    private readonly opts: ChatServiceOptions,
    private readonly logger: Logger,
  ) {}

  // ---------------------------------------------------------------- conversations

  createConversation(userId: string, title?: string): Promise<ConversationView> {
    return new ConversationRepository(this.pool).insert(userId, title ?? null);
  }

  async listConversations(userId: string, q: { limit: number; cursor?: string }) {
    const items = await new ConversationRepository(this.pool).list(
      userId,
      q.limit + 1,
      decodeCursor(q.cursor),
    );
    return this.page(items, q.limit);
  }

  async getConversation(userId: string, id: string): Promise<ConversationView> {
    const c = await new ConversationRepository(this.pool).find(userId, id);
    if (!c) throw conversationNotFound();
    return c;
  }

  /** Messages and citations go with it (FK cascade). */
  async deleteConversation(userId: string, id: string): Promise<void> {
    if (!(await new ConversationRepository(this.pool).delete(userId, id))) throw conversationNotFound();
    this.logger.info({ conversationId: id }, 'conversation deleted');
  }

  async listMessages(userId: string, conversationId: string, q: { limit: number; cursor?: string }) {
    await this.getConversation(userId, conversationId);
    const items = await new MessageRepository(this.pool).list(
      userId,
      conversationId,
      q.limit + 1,
      decodeCursor(q.cursor),
    );
    return this.page(items, q.limit);
  }

  // ---------------------------------------------------------------- answering

  async beginMessage(
    userId: string,
    conversationId: string,
    input: SendMessageInput,
  ): Promise<PendingGeneration> {
    const documentIds = input.documentIds?.length ? [...new Set(input.documentIds)] : null;
    // Foreign or unknown document ids are rejected before anything is written.
    await this.retrieval.checkScope(userId, documentIds);

    return withTransaction(this.pool, async (tx) => {
      const conversations = new ConversationRepository(tx);
      const messages = new MessageRepository(tx);
      const conversation = await conversations.lockForSend(userId, conversationId);
      if (!conversation) throw conversationNotFound();

      const history = await messages.recentHistory(userId, conversationId, this.opts.historyMaxTurns);
      const userMessage = await messages.insert({
        conversationId,
        userId,
        role: 'user',
        status: 'completed',
        content: input.content,
        model: null,
      });
      // Unique partial index: a second in-flight answer in this conversation → 409.
      const assistantMessage = await messages.insert({
        conversationId,
        userId,
        role: 'assistant',
        status: 'streaming',
        content: '',
        model: this.opts.model,
      });
      await conversations.touch(
        userId,
        conversationId,
        conversation.hasMessages ? null : titleFrom(input.content),
      );
      return {
        userId,
        conversationId,
        question: input.content,
        documentIds,
        history,
        userMessage,
        assistantMessage,
        startedAt: Date.now(),
      };
    });
  }

  /**
   * Produces and stores the answer. Deltas are forwarded through `onDelta` as they arrive (the
   * INSUFFICIENT_CONTEXT sentinel is held back); the returned message is authoritative — its
   * content may differ from the streamed text after citation validation.
   *
   * Client disconnect (clientSignal) → stored as 'cancelled' and returned, not thrown.
   * Any other failure → stored as 'failed' and thrown as a client-safe AppError.
   */
  async generate(
    p: PendingGeneration,
    onDelta: (text: string) => void,
    clientSignal: AbortSignal,
  ): Promise<MessageView> {
    const deadline = AbortSignal.timeout(this.opts.generationTimeoutMs);
    const signal = AbortSignal.any([clientSignal, deadline]);
    const usage: Usage = {
      embeddingTokens: 0,
      rewritePromptTokens: 0,
      rewriteCompletionTokens: 0,
      promptTokens: 0,
      completionTokens: 0,
    };
    let diagnostics: RetrievalDiagnostics | null = null;
    let finishReason: string | null = null;
    let invalidMarkers = 0;

    const finish = (o: Outcome) => this.finish(p, o, { diagnostics, usage, finishReason, invalidMarkers });

    try {
      const retrieval = await this.retrieval.retrieve(
        {
          userId: p.userId,
          question: p.question,
          history: p.history,
          documentIds: p.documentIds ?? undefined,
        },
        signal,
      );
      diagnostics = retrieval.diagnostics;
      Object.assign(usage, retrieval.diagnostics.usage);

      // Gate 1/2: nothing to search, or nothing close enough — no model call at all.
      if (retrieval.kind === 'abstain') {
        return await finish(this.abstention(retrieval.reason));
      }

      const sources = retrieval.context.sources;
      const messages = buildAnswerMessages({
        question: p.question,
        context: retrieval.context,
        history: recentTurns(p.history, this.tokenizer, {
          maxTurns: this.opts.historyMaxTurns,
          maxTokens: this.opts.historyMaxTokens,
        }),
      });

      const gate = new SentinelGate();
      let raw = '';
      const stream = this.chat.stream(
        {
          model: this.opts.model,
          messages,
          maxTokens: this.opts.maxOutputTokens,
          temperature: this.opts.temperature,
        },
        signal,
      );
      for await (const ev of stream) {
        if (ev.type === 'delta') {
          raw += ev.text;
          const visible = gate.push(ev.text);
          if (visible) onDelta(visible);
        } else if (ev.type === 'usage') {
          usage.promptTokens = ev.usage.promptTokens;
          usage.completionTokens = ev.usage.completionTokens;
        } else {
          finishReason = ev.reason;
        }
      }
      // Defence in depth: a stream cut short by cancellation/timeout is never validated as an answer.
      signal.throwIfAborted();
      const held = gate.flush();
      if (held && !isSentinelAnswer(held)) onDelta(held);

      // Gate 3: the model itself says the sources don't answer the question.
      if (gate.isSentinel || isSentinelAnswer(raw)) {
        return await finish(this.abstention('model_insufficient'));
      }
      // Gate 4: an answer that cites nothing real is not grounded — discard it.
      const answer = validateAnswer(raw, sources);
      invalidMarkers = answer.invalidMarkers;
      if (answer.cited.length === 0 || !answer.text) {
        return await finish(this.abstention('no_valid_citations'));
      }
      return await finish({
        status: 'completed',
        content: answer.text,
        abstainReason: null,
        cited: answer.cited,
        errorCode: null,
        model: this.opts.model,
      });
    } catch (err) {
      if (clientSignal.aborted) {
        // Partial text was never validated, so none of it is kept.
        return finish({
          status: 'cancelled',
          content: '',
          abstainReason: null,
          cited: [],
          errorCode: null,
          model: this.opts.model,
        });
      }
      const appErr = deadline.aborted ? llmTimeout() : toChatError(err);
      await finish({
        status: 'failed',
        content: '',
        abstainReason: null,
        cited: [],
        errorCode: appErr.code,
        model: this.opts.model,
      }).catch((finishErr: unknown) => {
        this.logger.error({ err: finishErr, messageId: p.assistantMessage.id }, 'could not record failure');
      });
      throw appErr;
    }
  }

  private abstention(reason: MessageAbstainReason): Outcome {
    return {
      status: 'abstained',
      content: reason === 'no_documents' ? ABSTAIN_TEXT.no_documents : ABSTAIN_TEXT.insufficient,
      abstainReason: reason,
      cited: [],
      errorCode: null,
      model: reason === 'no_documents' || reason === 'low_similarity' ? null : this.opts.model,
    };
  }

  /**
   * Stores the outcome and its citations in one transaction. Cited documents are share-locked
   * first: a concurrent deletion either finished before (→ the answer is stored redacted, with no
   * citations) or waits for this commit and then redacts it itself. Either way no answer derived
   * from a deleted document survives.
   */
  private async finish(
    p: PendingGeneration,
    outcome: Outcome,
    meta: {
      diagnostics: RetrievalDiagnostics | null;
      usage: Usage;
      finishReason: string | null;
      invalidMarkers: number;
    },
  ): Promise<MessageView> {
    const latencyMs = Date.now() - p.startedAt;
    const stored = await withTransaction(this.pool, async (tx) => {
      const messages = new MessageRepository(tx);
      let final = outcome;
      if (final.cited.length > 0) {
        const documentIds = [...new Set(final.cited.map((s) => s.documentId))];
        const present = await messages.lockDocuments(p.userId, documentIds);
        if (present.size !== documentIds.length) {
          final = { ...final, status: 'redacted', content: REDACTED_ANSWER, cited: [] };
        }
      }
      const fields: FinalizeFields = {
        status: final.status,
        content: final.content,
        abstainReason: final.abstainReason,
        model: final.model,
        retrieval: meta.diagnostics,
        usage: meta.usage,
        latencyMs,
        errorCode: final.errorCode,
      };
      const message = await messages.finalize(p.userId, p.assistantMessage.id, fields);
      if (!message) return undefined;
      const citations = await messages.insertCitations(p.userId, message.id, final.cited.map(toNewCitation));
      return { ...message, citations };
    });

    this.logger.info(
      {
        conversationId: p.conversationId,
        messageId: p.assistantMessage.id,
        status: stored?.status ?? outcome.status,
        abstainReason: outcome.abstainReason,
        citations: stored?.citations.length ?? 0,
        invalidMarkers: meta.invalidMarkers,
        finishReason: meta.finishReason,
        usage: meta.usage,
        latencyMs,
      },
      'answer finished',
    );

    if (stored) return stored;
    // The conversation was deleted (or the placeholder failed by the reconciler) meanwhile.
    this.logger.warn(
      { messageId: p.assistantMessage.id },
      'assistant message no longer streaming; not stored',
    );
    return {
      ...p.assistantMessage,
      status: outcome.status,
      content: outcome.content,
      abstainReason: outcome.abstainReason,
      errorCode: outcome.errorCode,
      completedAt: new Date(),
      citations: [],
    };
  }

  private page<T extends { id: string; cursorTs: string }>(items: T[], limit: number) {
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    const last = page.at(-1);
    return {
      items: page,
      nextCursor: hasMore && last ? encodeCursor({ t: last.cursorTs, i: last.id }) : null,
    };
  }
}

/** Every field except sourceIndex comes from retrieval (the database), never from the model. */
function toNewCitation(s: Source): NewCitation {
  return {
    sourceIndex: s.index,
    documentId: s.documentId,
    versionId: s.versionId,
    chunkId: s.chunkIds[0]!,
    documentTitle: s.documentTitle,
    versionNumber: s.versionNumber,
    pageStart: s.pageStart,
    pageEnd: s.pageEnd,
    snippet: snippetOf(s.content),
  };
}
