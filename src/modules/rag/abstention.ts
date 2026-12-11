import type { Candidate, TextMatch } from './rag.types.js';

export interface EvidenceThresholds {
  /** The best candidate must reach this similarity, unless there is a strong keyword match. */
  minSimilarity: number;
  /** Individual candidates below this similarity are dropped, unless they match strongly by keyword. */
  minChunkSimilarity: number;
}

/**
 * A keyword match is "strong" when the passage contains at least two of the question's distinct
 * terms and at least half of them. This rescues exact lookups (codes, names, figures in tables)
 * whose embeddings are weak, without letting one shared word count as evidence: a bare follow-up
 * such as "And elsewhere?" has a single term, which matching alone proves nothing. (Identifiers
 * still qualify: the parser splits "XJ-4471" into two terms.)
 */
export function isStrongTextMatch(m: TextMatch | null): boolean {
  if (!m || m.totalTerms === 0) return false;
  return m.matchedTerms >= 2 && m.matchedTerms / m.totalTerms >= 0.5;
}

export type EvidenceDecision =
  | { sufficient: true; relevant: Candidate[]; bestSimilarity: number; strongTextMatch: boolean }
  | { sufficient: false; bestSimilarity: number | null; strongTextMatch: boolean };

/**
 * Retrieval-confidence gate, applied BEFORE any model call: if nothing retrieved is close enough
 * to the question, the system abstains instead of asking the model to answer from weak evidence.
 */
export function assessEvidence(candidates: Candidate[], t: EvidenceThresholds): EvidenceDecision {
  if (candidates.length === 0) return { sufficient: false, bestSimilarity: null, strongTextMatch: false };
  const bestSimilarity = Math.max(...candidates.map((c) => c.similarity));
  const strongTextMatch = candidates.some((c) => isStrongTextMatch(c.text));
  if (bestSimilarity < t.minSimilarity && !strongTextMatch) {
    return { sufficient: false, bestSimilarity, strongTextMatch };
  }
  const relevant = candidates.filter(
    (c) => c.similarity >= t.minChunkSimilarity || isStrongTextMatch(c.text),
  );
  return relevant.length
    ? { sufficient: true, relevant, bestSimilarity, strongTextMatch }
    : { sufficient: false, bestSimilarity, strongTextMatch };
}
