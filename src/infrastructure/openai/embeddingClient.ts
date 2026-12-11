import OpenAI from 'openai';
import { toUpstreamError, UpstreamError } from './errors.js';

export interface EmbeddingResult {
  /** One vector per input, in input order. */
  vectors: number[][];
  /** Tokens billed for the request. */
  tokens: number;
}

/** Text → vectors. The OpenAI implementation is swapped for a deterministic fake in tests. */
export interface EmbeddingClient {
  readonly model: string;
  readonly dimensions: number;
  embed(inputs: string[], signal?: AbortSignal): Promise<EmbeddingResult>;
}

export interface OpenAIEmbeddingOptions {
  apiKey: string;
  model: string;
  dimensions: number;
  timeoutMs: number;
  maxRetries: number;
  /** Defaults to the SDK's (OPENAI_BASE_URL or api.openai.com). */
  baseURL?: string;
}

export class OpenAIEmbeddingClient implements EmbeddingClient {
  readonly model: string;
  readonly dimensions: number;
  private sdk: OpenAI | undefined;

  constructor(private readonly opts: OpenAIEmbeddingOptions) {
    this.model = opts.model;
    this.dimensions = opts.dimensions;
  }

  async embed(inputs: string[], signal?: AbortSignal): Promise<EmbeddingResult> {
    if (inputs.length === 0) return { vectors: [], tokens: 0 };
    try {
      const res = await this.client().embeddings.create(
        { model: this.model, input: inputs },
        { signal, timeout: this.opts.timeoutMs, maxRetries: this.opts.maxRetries },
      );
      const vectors = [...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
      return { vectors, tokens: res.usage.prompt_tokens };
    } catch (err) {
      throw toUpstreamError(err);
    }
  }

  /** Created on first use, so processes and tests that never embed need no API key. */
  private client(): OpenAI {
    if (!this.opts.apiKey) throw new UpstreamError('auth', undefined, 'OPENAI_API_KEY is not configured');
    // The SDK retries 408/409/429/5xx and connection errors with exponential backoff.
    this.sdk ??= new OpenAI({
      apiKey: this.opts.apiKey,
      maxRetries: this.opts.maxRetries,
      ...(this.opts.baseURL ? { baseURL: this.opts.baseURL } : {}),
    });
    return this.sdk;
  }
}
