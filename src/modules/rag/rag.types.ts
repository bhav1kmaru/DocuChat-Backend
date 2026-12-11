/** A chunk from the user's active, ready document versions, as returned by a search. */
export interface ChunkHit {
  chunkId: string;
  documentId: string;
  versionId: string;
  versionNumber: number;
  documentTitle: string;
  chunkIndex: number;
  chunkType: 'text' | 'table';
  content: string;
  pageStart: number;
  pageEnd: number;
  headingPath: string[];
  /** Cosine similarity between the query embedding and the chunk embedding (-1…1). */
  similarity: number;
}

/** Full-text match strength for one chunk. */
export interface TextMatch {
  /** ts_rank_cd of the chunk against the OR-query of the question's terms. */
  rank: number;
  /** Distinct question terms (stemmed, stop words removed) present in the chunk. */
  matchedTerms: number;
  totalTerms: number;
}

export interface TextHit extends ChunkHit {
  text: TextMatch;
}

/** A chunk after rank fusion: where it ranked in each search, and its fused score. */
export interface Candidate extends ChunkHit {
  /** 1-based rank in the vector search, if it appeared there. */
  vectorRank: number | null;
  /** 1-based rank in the full-text search, if it appeared there. */
  textRank: number | null;
  text: TextMatch | null;
  /** Reciprocal-rank-fusion score. */
  rrf: number;
}

/** One numbered source given to the model: one chunk, or adjacent chunks of the same version merged. */
export interface Source {
  /** "S1", "S2", … — the only identifier the model ever sees or cites. */
  id: string;
  index: number;
  chunkIds: string[];
  documentId: string;
  versionId: string;
  versionNumber: number;
  documentTitle: string;
  chunkType: 'text' | 'table';
  pageStart: number;
  pageEnd: number;
  headingPath: string[];
  content: string;
}

export interface BuiltContext {
  sources: Source[];
  /** The <sources> block placed in the prompt. */
  text: string;
  tokens: number;
}

export type AbstainReason = 'no_documents' | 'low_similarity';

/** Scores and ids only (never content); stored with the assistant message for explainability. */
export interface RetrievalDiagnostics {
  query: string;
  rewritten: boolean;
  thresholds: { minSimilarity: number; minChunkSimilarity: number };
  bestSimilarity: number | null;
  strongTextMatch: boolean;
  candidates: {
    chunkId: string;
    documentId: string;
    similarity: number;
    vectorRank: number | null;
    textRank: number | null;
    rrf: number;
  }[];
  selectedChunkIds: string[];
  usage: { embeddingTokens: number; rewritePromptTokens: number; rewriteCompletionTokens: number };
  durationMs: number;
}

export type RetrievalResult =
  | { kind: 'answerable'; context: BuiltContext; diagnostics: RetrievalDiagnostics }
  | { kind: 'abstain'; reason: AbstainReason; diagnostics: RetrievalDiagnostics };
