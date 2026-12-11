import type { Candidate, ChunkHit, TextHit } from './rag.types.js';

/** Standard RRF damping constant: rank 1 scores 1/61, rank 2 1/62, … */
export const RRF_K = 60;

/**
 * Reciprocal Rank Fusion of the vector and keyword result lists. RRF uses ranks only, so the
 * two very different score scales (cosine similarity vs ts_rank) never need calibrating against
 * each other. A chunk found by both searches outranks one found by either alone.
 *
 * `maxPerDocument` then keeps a single long document from crowding out the others.
 * Deterministic: ties break on similarity, then chunk id.
 */
export function fuse(vector: ChunkHit[], text: TextHit[], opts: { maxPerDocument: number }): Candidate[] {
  const byId = new Map<string, Candidate>();
  const entry = (hit: ChunkHit): Candidate => {
    let c = byId.get(hit.chunkId);
    if (!c) {
      c = { ...hit, vectorRank: null, textRank: null, text: null, rrf: 0 };
      byId.set(hit.chunkId, c);
    }
    return c;
  };
  vector.forEach((hit, i) => {
    const c = entry(hit);
    c.vectorRank = i + 1;
    c.rrf += 1 / (RRF_K + i + 1);
  });
  text.forEach((hit, i) => {
    const c = entry(hit);
    c.textRank = i + 1;
    c.text = hit.text;
    c.rrf += 1 / (RRF_K + i + 1);
  });

  const ranked = [...byId.values()].sort(
    (a, b) => b.rrf - a.rrf || b.similarity - a.similarity || a.chunkId.localeCompare(b.chunkId),
  );
  const perDoc = new Map<string, number>();
  return ranked.filter((c) => {
    const n = perDoc.get(c.documentId) ?? 0;
    if (n >= opts.maxPerDocument) return false;
    perDoc.set(c.documentId, n + 1);
    return true;
  });
}
