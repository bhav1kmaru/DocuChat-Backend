import { describe, expect, it } from 'vitest';
import { assessEvidence, isStrongTextMatch } from '../../../src/modules/rag/abstention.js';
import { fuse, RRF_K } from '../../../src/modules/rag/fusion.js';
import type { Candidate, ChunkHit, TextHit, TextMatch } from '../../../src/modules/rag/rag.types.js';

const hit = (id: string, similarity: number, documentId = 'd1'): ChunkHit => ({
  chunkId: id,
  documentId,
  versionId: `v-${documentId}`,
  versionNumber: 1,
  documentTitle: 'Doc',
  chunkIndex: 0,
  chunkType: 'text',
  content: `content ${id}`,
  pageStart: 1,
  pageEnd: 1,
  headingPath: [],
  similarity,
});
const match = (matchedTerms: number, totalTerms: number): TextMatch => ({
  rank: 0.1,
  matchedTerms,
  totalTerms,
});
const textHit = (id: string, similarity: number, m = match(2, 3), documentId = 'd1'): TextHit => ({
  ...hit(id, similarity, documentId),
  text: m,
});

describe('fuse (reciprocal rank fusion)', () => {
  it('scores by rank in each list and favours chunks found by both searches', () => {
    const out = fuse([hit('a', 0.9), hit('b', 0.8), hit('c', 0.7)], [textHit('c', 0.7), textHit('d', 0.1)], {
      maxPerDocument: 10,
    });
    // b and d tie on RRF (both rank 2 in their list); b wins on similarity.
    expect(out.map((c) => c.chunkId)).toEqual(['c', 'a', 'b', 'd']);
    const c = out[0]!;
    expect(c).toMatchObject({ vectorRank: 3, textRank: 1, text: match(2, 3) });
    expect(c.rrf).toBeCloseTo(1 / (RRF_K + 3) + 1 / (RRF_K + 1));
    expect(out.find((x) => x.chunkId === 'b')).toMatchObject({ vectorRank: 2, textRank: null, text: null });
  });

  it('caps chunks per document so one long document cannot crowd out the others', () => {
    const vector = [hit('a1', 0.9, 'A'), hit('a2', 0.89, 'A'), hit('a3', 0.88, 'A'), hit('b1', 0.5, 'B')];
    expect(fuse(vector, [], { maxPerDocument: 2 }).map((c) => c.chunkId)).toEqual(['a1', 'a2', 'b1']);
  });

  it('breaks ties deterministically (similarity, then id)', () => {
    const out = fuse([hit('x', 0.5)], [textHit('y', 0.6)], { maxPerDocument: 10 });
    expect(out.map((c) => c.chunkId)).toEqual(['y', 'x']); // same rrf, higher similarity first
    expect(fuse([hit('x', 0.5)], [textHit('y', 0.6)], { maxPerDocument: 10 })).toEqual(out);
  });
});

describe('isStrongTextMatch', () => {
  it.each([
    [match(0, 2), false],
    [match(1, 2), false], // one shared word out of two is not evidence
    [match(2, 2), true],
    [match(2, 4), true],
    [match(2, 5), false], // under half
    [match(1, 1), false], // a single shared word ("And elsewhere?") is not evidence
    [match(0, 0), false],
    [null, false],
  ])('%o → %s', (m, expected) => {
    expect(isStrongTextMatch(m)).toBe(expected);
  });
});

describe('assessEvidence', () => {
  const T = { minSimilarity: 0.3, minChunkSimilarity: 0.2 };
  const cand = (id: string, similarity: number, text: TextMatch | null = null): Candidate => ({
    ...hit(id, similarity),
    vectorRank: 1,
    textRank: text ? 1 : null,
    text,
    rrf: 0.01,
  });

  it('abstains when there are no candidates', () => {
    expect(assessEvidence([], T)).toEqual({
      sufficient: false,
      bestSimilarity: null,
      strongTextMatch: false,
    });
  });

  it('abstains when the best similarity is below the threshold and no keyword match is strong', () => {
    const d = assessEvidence([cand('a', 0.29), cand('b', 0.1, match(1, 3))], T);
    expect(d).toMatchObject({ sufficient: false, bestSimilarity: 0.29, strongTextMatch: false });
  });

  it('answers at exactly the threshold and drops individual weak chunks', () => {
    const d = assessEvidence([cand('a', 0.3), cand('b', 0.2), cand('c', 0.19)], T);
    expect(d.sufficient).toBe(true);
    if (d.sufficient) expect(d.relevant.map((c) => c.chunkId)).toEqual(['a', 'b']);
  });

  it('a strong keyword match rescues an exact lookup with weak similarity, and only that chunk is kept', () => {
    const d = assessEvidence([cand('weak', 0.05), cand('code', 0.12, match(2, 2))], T);
    expect(d).toMatchObject({ sufficient: true, strongTextMatch: true });
    if (d.sufficient) expect(d.relevant.map((c) => c.chunkId)).toEqual(['code']);
  });
});
