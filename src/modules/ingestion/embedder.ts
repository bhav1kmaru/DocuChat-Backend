import type { EmbeddingClient } from '../../infrastructure/openai/embeddingClient.js';
import { UpstreamError } from '../../infrastructure/openai/errors.js';
import type { ChunkInput } from '../documents/versionActivation.service.js';
import type { ChunkDraft } from './chunking/chunker.js';
import { IngestionErrorCode, PermanentIngestionError } from './errors.js';

/** Bump when the embedded text format changes: stored vectors were computed from the old one. */
export const EMBEDDING_INPUT_VERSION = 'ctx-header-1';

/**
 * OpenAI caps the total tokens of one embeddings request (300k). Batches stay below this with
 * margin; per-input size is estimated as the chunk's tokens plus the contextual header.
 */
const MAX_BATCH_TOKENS = 250_000;
const MAX_TITLE_CHARS = 255;

export interface EmbedderOptions {
  batchSize: number;
  maxBatchTokens?: number;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The text that is embedded for a chunk: a short contextual header plus the chunk content. The
 * header lets a chunk that never names its subject ("Limits are $75 per day") still match a
 * question about "the expense policy". Only `content` is stored and shown to the model.
 */
export function embeddingInput(title: string, chunk: ChunkDraft): string {
  const pages =
    chunk.pageStart === chunk.pageEnd ? `${chunk.pageStart}` : `${chunk.pageStart}-${chunk.pageEnd}`;
  const lines = [`Document: ${oneLine(title).slice(0, MAX_TITLE_CHARS)}`];
  if (chunk.metadata.headingPath.length)
    lines.push(`Section: ${chunk.metadata.headingPath.map(oneLine).join(' > ')}`);
  lines.push(`Page: ${pages}`);
  return `${lines.join('\n')}\n\n${chunk.content}`;
}

export class Embedder {
  constructor(
    private readonly client: EmbeddingClient,
    private readonly opts: EmbedderOptions,
  ) {}

  get model(): string {
    return this.client.model;
  }

  get dimensions(): number {
    return this.client.dimensions;
  }

  /**
   * Embeds chunks in order-preserving batches. Retryable upstream failures (rate limits, timeouts,
   * 5xx) propagate unchanged so the queue retries the job; non-retryable ones (bad key, rejected
   * input) fail the version at once. A malformed response is treated as transient.
   */
  async embedChunks(
    chunks: ChunkDraft[],
    ctx: { title: string },
    signal?: AbortSignal,
  ): Promise<{ chunks: ChunkInput[]; tokens: number }> {
    const out: ChunkInput[] = [];
    let tokens = 0;
    for (const batch of this.batches(chunks, ctx.title)) {
      signal?.throwIfAborted();
      let result;
      try {
        result = await this.client.embed(
          batch.map((b) => b.input),
          signal,
        );
      } catch (err) {
        if (err instanceof UpstreamError && !err.retryable) {
          throw new PermanentIngestionError(
            IngestionErrorCode.PROCESSING_FAILED,
            `embedding ${err.kind}: ${err.message}`,
          );
        }
        throw err;
      }
      this.validate(result.vectors, batch.length);
      batch.forEach((b, i) => out.push({ ...b.chunk, embedding: result.vectors[i]! }));
      tokens += result.tokens;
    }
    return { chunks: out, tokens };
  }

  private *batches(chunks: ChunkDraft[], title: string) {
    const maxTokens = this.opts.maxBatchTokens ?? MAX_BATCH_TOKENS;
    let batch: { chunk: ChunkDraft; input: string }[] = [];
    let batchTokens = 0;
    for (const chunk of chunks) {
      const input = embeddingInput(title, chunk);
      // Header ≤ ~300 tokens (title ≤ 255 chars + heading path); estimate generously.
      const estimate = chunk.tokenCount + Math.ceil((input.length - chunk.content.length) / 2) + 8;
      if (batch.length && (batch.length >= this.opts.batchSize || batchTokens + estimate > maxTokens)) {
        yield batch;
        batch = [];
        batchTokens = 0;
      }
      batch.push({ chunk, input });
      batchTokens += estimate;
    }
    if (batch.length) yield batch;
  }

  private validate(vectors: number[][], expected: number): void {
    if (vectors.length !== expected) {
      throw new Error(`embedding response had ${vectors.length} vectors for ${expected} inputs`);
    }
    for (const v of vectors) {
      if (v.length !== this.client.dimensions || !v.every(Number.isFinite)) {
        throw new Error(`embedding response had an invalid vector (length ${v.length})`);
      }
    }
  }
}
