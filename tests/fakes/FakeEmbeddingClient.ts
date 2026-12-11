import type { EmbeddingClient, EmbeddingResult } from '../../src/infrastructure/openai/embeddingClient.js';

const DIMS = 1536;

function fnv1a(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Deterministic bag-of-words embedding: each word adds weight to a hashed dimension, then the
 * vector is L2-normalized. Texts that share words have positive cosine similarity, unrelated
 * texts ~0 — enough to test retrieval and thresholds without network access.
 */
export function fakeEmbedding(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) v[fnv1a(word) % DIMS]! += 1;
  const norm = Math.hypot(...v);
  if (norm === 0) {
    v[0] = 1;
    return v;
  }
  return v.map((x) => x / norm);
}

export class FakeEmbeddingClient implements EmbeddingClient {
  readonly model = 'fake-embedding';
  readonly dimensions = DIMS;
  /** Inputs of every call, in order. */
  calls: string[][] = [];
  /** If set, each call waits for this promise first (to hold a version mid-embedding). */
  gate: Promise<void> | undefined;
  /** If set, called before each call; a returned error is thrown instead of embedding. */
  failWith: ((callIndex: number) => Error | undefined) | undefined;
  /** If set, post-processes the result (to simulate malformed responses). */
  tamper: ((r: EmbeddingResult) => EmbeddingResult) | undefined;

  reset(): void {
    this.calls = [];
    this.gate = undefined;
    this.failWith = undefined;
    this.tamper = undefined;
  }

  async embed(inputs: string[], signal?: AbortSignal): Promise<EmbeddingResult> {
    const index = this.calls.length;
    this.calls.push(inputs);
    if (this.gate) await this.gate;
    signal?.throwIfAborted();
    const err = this.failWith?.(index);
    if (err) throw err;
    const result = {
      vectors: inputs.map(fakeEmbedding),
      tokens: inputs.reduce((n, s) => n + Math.ceil(s.length / 4), 0),
    };
    return this.tamper ? this.tamper(result) : result;
  }
}

/** A promise plus its resolver, for gating fakes from a test. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
