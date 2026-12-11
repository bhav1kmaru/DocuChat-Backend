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

/** Chat completions. The model is given no tools: it can only produce text. */
export interface ChatClient {
  complete(req: ChatRequest, signal?: AbortSignal): Promise<ChatCompletion>;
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
