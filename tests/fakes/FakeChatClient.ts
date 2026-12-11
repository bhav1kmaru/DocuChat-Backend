import type { ChatClient, ChatCompletion, ChatRequest } from '../../src/infrastructure/openai/chatClient.js';

/** Scripted chat model: each test sets `respond` to return text or throw. */
export class FakeChatClient implements ChatClient {
  calls: ChatRequest[] = [];
  respond: (req: ChatRequest) => string | Error = () => '';

  reset(): void {
    this.calls = [];
    this.respond = () => '';
  }

  complete(req: ChatRequest, signal?: AbortSignal): Promise<ChatCompletion> {
    this.calls.push(req);
    signal?.throwIfAborted();
    const out = this.respond(req);
    if (out instanceof Error) return Promise.reject(out);
    return Promise.resolve({ text: out, usage: { promptTokens: 50, completionTokens: 10 } });
  }
}
