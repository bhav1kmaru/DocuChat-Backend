import type { EmbeddingClient } from '../../infrastructure/openai/embeddingClient.js';
import { AppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';
import type { Logger } from '../../shared/logger.js';
import type { Tokenizer } from '../ingestion/chunking/tokenizer.js';
import { assessEvidence } from './abstention.js';
import { buildContext } from './contextBuilder.js';
import { fuse } from './fusion.js';
import type { HistoryTurn, QueryRewriter } from './queryRewriter.js';
import type { RetrievalDiagnostics, RetrievalResult } from './rag.types.js';
import type { RetrievalRepository } from './retrieval.repository.js';

export interface RetrievalOptions {
  candidateK: number;
  maxContextChunks: number;
  contextMaxTokens: number;
  minSimilarity: number;
  minChunkSimilarity: number;
  maxChunksPerDoc: number;
}

export interface RetrieveInput {
  /** From the verified access token — never from the request body. */
  userId: string;
  question: string;
  history: HistoryTurn[];
  /** Optional narrowing to specific documents; every id must belong to the user. */
  documentIds?: string[];
}

/**
 * Question → evidence. Decides, before any answer is generated, whether there is enough
 * evidence to answer at all:
 *   scope check → (rewrite) → embed → vector + keyword search → fuse → evidence gate → context
 * Authorization lives entirely in SQL (tenant + active-version guards); nothing here depends on
 * the model behaving.
 */
export class RetrievalService {
  constructor(
    private readonly repo: RetrievalRepository,
    private readonly embeddings: EmbeddingClient,
    private readonly rewriter: QueryRewriter,
    private readonly tokenizer: Tokenizer,
    private readonly opts: RetrievalOptions,
    private readonly logger: Logger,
  ) {}

  /**
   * Verifies every requested document id belongs to the user (404 otherwise) and counts how many
   * documents in scope are searchable. Callers use it to reject a request before doing any work.
   */
  async checkScope(userId: string, documentIds?: string[] | null) {
    const ids = documentIds?.length ? [...new Set(documentIds)] : null;
    const scope = await this.repo.scope(userId, ids);
    if (ids && scope.total !== ids.length) {
      throw AppError.notFound(ErrorCode.DOCUMENT_NOT_FOUND, 'Document not found');
    }
    return scope;
  }

  async retrieve(input: RetrieveInput, signal?: AbortSignal): Promise<RetrievalResult> {
    const started = Date.now();
    const documentIds = input.documentIds?.length ? [...new Set(input.documentIds)] : null;
    const diagnostics: RetrievalDiagnostics = {
      query: input.question,
      rewritten: false,
      thresholds: {
        minSimilarity: this.opts.minSimilarity,
        minChunkSimilarity: this.opts.minChunkSimilarity,
      },
      bestSimilarity: null,
      strongTextMatch: false,
      candidates: [],
      selectedChunkIds: [],
      usage: { embeddingTokens: 0, rewritePromptTokens: 0, rewriteCompletionTokens: 0 },
      durationMs: 0,
    };
    const finish = <T extends RetrievalResult>(r: T): T => {
      diagnostics.durationMs = Date.now() - started;
      this.logger.info(
        {
          outcome: r.kind === 'abstain' ? `abstain:${r.reason}` : 'answerable',
          candidates: diagnostics.candidates.length,
          selected: diagnostics.selectedChunkIds.length,
          bestSimilarity: diagnostics.bestSimilarity,
          rewritten: diagnostics.rewritten,
          durationMs: diagnostics.durationMs,
        },
        'retrieval finished',
      );
      return r;
    };

    // 1. Scope. Unknown or foreign document ids are a 404 (existence is not revealed).
    const scope = await this.checkScope(input.userId, documentIds);
    if (scope.ready === 0) return finish({ kind: 'abstain', reason: 'no_documents', diagnostics });

    // 2. Standalone query (only when there is history), then its embedding.
    const rewrite = await this.rewriter.rewrite(input.question, input.history, signal);
    diagnostics.query = rewrite.query;
    diagnostics.rewritten = rewrite.rewritten;
    diagnostics.usage.rewritePromptTokens = rewrite.usage.promptTokens;
    diagnostics.usage.rewriteCompletionTokens = rewrite.usage.completionTokens;
    const embedded = await this.embeddings.embed([rewrite.query], signal);
    const embedding = embedded.vectors[0];
    if (!embedding) throw new Error('embedding response was empty');
    diagnostics.usage.embeddingTokens = embedded.tokens;

    // 3. Hybrid search, both under the same tenant/active-version guards.
    const search = { userId: input.userId, embedding, documentIds, limit: this.opts.candidateK };
    const [vectorHits, textHits] = await Promise.all([
      this.repo.vectorSearch(search),
      this.repo.textSearch({ ...search, query: rewrite.query }),
    ]);
    const candidates = fuse(vectorHits, textHits, { maxPerDocument: this.opts.maxChunksPerDoc });
    diagnostics.candidates = candidates.map((c) => ({
      chunkId: c.chunkId,
      documentId: c.documentId,
      similarity: round(c.similarity),
      vectorRank: c.vectorRank,
      textRank: c.textRank,
      rrf: round(c.rrf),
    }));

    // 4. Evidence gate: abstain before generation when nothing is close enough.
    const evidence = assessEvidence(candidates, this.opts);
    diagnostics.bestSimilarity = evidence.bestSimilarity === null ? null : round(evidence.bestSimilarity);
    diagnostics.strongTextMatch = evidence.strongTextMatch;
    if (!evidence.sufficient) return finish({ kind: 'abstain', reason: 'low_similarity', diagnostics });

    // 5. Context within the token budget.
    const context = buildContext(
      evidence.relevant,
      { maxChunks: this.opts.maxContextChunks, maxTokens: this.opts.contextMaxTokens },
      this.tokenizer,
    );
    if (context.sources.length === 0)
      return finish({ kind: 'abstain', reason: 'low_similarity', diagnostics });
    diagnostics.selectedChunkIds = context.sources.flatMap((s) => s.chunkIds);
    return finish({ kind: 'answerable', context, diagnostics });
  }
}

const round = (n: number) => Math.round(n * 1e4) / 1e4;
