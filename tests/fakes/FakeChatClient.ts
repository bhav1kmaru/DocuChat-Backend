import type {
  ChatClient,
  ChatCompletion,
  ChatRequest,
  ChatStreamEvent,
} from '../../src/infrastructure/openai/chatClient.js';

/** Resolves when `p` does, rejects as soon as `signal` aborts (like a real network call). */
function abortable(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, reject);
  });
}

/**
 * Scripted chat model.
 *  - `respond` answers complete() (the query rewriter)
 *  - `answer` answers stream() (the grounded answer): a string (streamed in small pieces), an
 *    explicit list of deltas, or an Error thrown before the first delta
 *  - `hold` pauses the stream after its first delta until resolved (concurrency / cancellation)
 *  - `failMidStream` is thrown after the first delta
 *  - `endQuietlyOnAbort` ends the iteration without throwing when aborted — what the OpenAI SDK
 *    itself does — to prove callers never mistake a cut-off stream for a complete answer
 */
export class FakeChatClient implements ChatClient {
  calls: ChatRequest[] = [];
  streamCalls: ChatRequest[] = [];
  respond: (req: ChatRequest) => string | Error = () => '';
  answer: (req: ChatRequest) => string | string[] | Error = () => '';
  hold: Promise<void> | undefined;
  failMidStream: Error | undefined;
  endQuietlyOnAbort = false;
  /** Set when a stream was aborted by its signal. */
  aborted = 0;

  reset(): void {
    this.calls = [];
    this.streamCalls = [];
    this.respond = () => '';
    this.answer = () => '';
    this.hold = undefined;
    this.failMidStream = undefined;
    this.endQuietlyOnAbort = false;
    this.aborted = 0;
  }

  complete(req: ChatRequest, signal?: AbortSignal): Promise<ChatCompletion> {
    this.calls.push(req);
    signal?.throwIfAborted();
    const out = this.respond(req);
    if (out instanceof Error) return Promise.reject(out);
    return Promise.resolve({ text: out, usage: { promptTokens: 50, completionTokens: 10 } });
  }

  async *stream(req: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatStreamEvent> {
    this.streamCalls.push(req);
    try {
      signal?.throwIfAborted();
      const out = this.answer(req);
      if (out instanceof Error) throw out;
      const deltas = Array.isArray(out) ? out : (out.match(/[\s\S]{1,6}/g) ?? []);
      if (deltas.length === 0 && this.hold) await abortable(this.hold, signal);
      for (const [i, text] of deltas.entries()) {
        signal?.throwIfAborted();
        yield { type: 'delta', text };
        if (i === 0) {
          if (this.hold) await abortable(this.hold, signal);
          if (this.failMidStream) throw this.failMidStream;
        }
      }
      yield { type: 'finish', reason: 'stop' };
      yield { type: 'usage', usage: { promptTokens: 300, completionTokens: 40 } };
    } catch (err) {
      if (signal?.aborted) {
        this.aborted++;
        if (this.endQuietlyOnAbort) return;
      }
      throw err;
    }
  }
}
