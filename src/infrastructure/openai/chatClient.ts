import OpenAI from 'openai';
import { toUpstreamError, UpstreamError } from './errors.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatCompletion {
  text: string;
  usage: ChatUsage;
}

export type ChatStreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'finish'; reason: string | null }
  | { type: 'usage'; usage: ChatUsage };

/** Chat completions. The model is given no tools: it can only produce text. */
export interface ChatClient {
  complete(req: ChatRequest, signal?: AbortSignal): Promise<ChatCompletion>;
  /** Streams text deltas; upstream failures (before or during the stream) throw UpstreamError. */
  stream(req: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatStreamEvent>;
}

export interface OpenAIChatOptions {
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  baseURL?: string;
}

export class OpenAIChatClient implements ChatClient {
  private sdk: OpenAI | undefined;

  constructor(private readonly opts: OpenAIChatOptions) {}

  async complete(req: ChatRequest, signal?: AbortSignal): Promise<ChatCompletion> {
    try {
      const res = await this.client().chat.completions.create(
        {
          model: req.model,
          messages: req.messages,
          max_completion_tokens: req.maxTokens,
          temperature: req.temperature,
        },
        { signal, timeout: this.opts.timeoutMs, maxRetries: this.opts.maxRetries },
      );
      return {
        text: res.choices[0]?.message.content ?? '',
        usage: {
          promptTokens: res.usage?.prompt_tokens ?? 0,
          completionTokens: res.usage?.completion_tokens ?? 0,
        },
      };
    } catch (err) {
      throw toUpstreamError(err);
    }
  }

  async *stream(req: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatStreamEvent> {
    try {
      const stream = await this.client().chat.completions.create(
        {
          model: req.model,
          messages: req.messages,
          max_completion_tokens: req.maxTokens,
          temperature: req.temperature,
          stream: true,
          stream_options: { include_usage: true },
        },
        { signal, timeout: this.opts.timeoutMs, maxRetries: this.opts.maxRetries },
      );
      let finished = false;
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        const text = choice?.delta?.content;
        if (text) yield { type: 'delta', text };
        if (choice?.finish_reason) {
          finished = true;
          yield { type: 'finish', reason: choice.finish_reason };
        }
        if (chunk.usage) {
          yield {
            type: 'usage',
            usage: {
              promptTokens: chunk.usage.prompt_tokens,
              completionTokens: chunk.usage.completion_tokens,
            },
          };
        }
      }
      // The SDK ends the iteration quietly when the signal aborts mid-stream. A cut-off answer must
      // never look like a complete one, so both cases are turned into errors here.
      signal?.throwIfAborted();
      if (!finished)
        throw new UpstreamError('unavailable', undefined, 'stream ended without a finish reason');
    } catch (err) {
      throw toUpstreamError(err);
    }
  }

  /** Created on first use, so processes and tests that never call the model need no API key. */
  private client(): OpenAI {
    if (!this.opts.apiKey) throw new UpstreamError('auth', undefined, 'OPENAI_API_KEY is not configured');
    this.sdk ??= new OpenAI({
      apiKey: this.opts.apiKey,
      maxRetries: this.opts.maxRetries,
      ...(this.opts.baseURL ? { baseURL: this.opts.baseURL } : {}),
    });
    return this.sdk;
  }
}
