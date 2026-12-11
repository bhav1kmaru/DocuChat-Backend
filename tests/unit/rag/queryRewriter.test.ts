import { beforeEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '../../../src/infrastructure/openai/errors.js';
import { getTokenizer } from '../../../src/modules/ingestion/chunking/tokenizer.js';
import { QueryRewriter, REWRITE_SYSTEM_PROMPT } from '../../../src/modules/rag/queryRewriter.js';
import { createLogger } from '../../../src/shared/logger.js';
import { FakeChatClient } from '../../fakes/FakeChatClient.js';

const chat = new FakeChatClient();
const logger = createLogger({ level: 'silent', pretty: false });
const rewriter = (maxTurns = 6, maxTokens = 1500) =>
  new QueryRewriter(chat, getTokenizer(), { model: 'rewrite-model', maxTurns, maxTokens }, logger);

const history = [
  { role: 'user' as const, content: 'What is the meal allowance in London?' },
  { role: 'assistant' as const, content: 'It is $95 per day [S1].' },
];

beforeEach(() => chat.reset());

describe('QueryRewriter', () => {
  it('does not call the model when there is no history', async () => {
    await expect(rewriter().rewrite('What is the hotel limit?', [])).resolves.toEqual({
      query: 'What is the hotel limit?',
      rewritten: false,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    expect(chat.calls).toHaveLength(0);
  });

  it('rewrites a follow-up into a standalone query, with history as delimited data', async () => {
    chat.respond = () => '  "What is the meal allowance in Paris?"\n';
    const res = await rewriter().rewrite('And in Paris?', history);

    expect(res).toEqual({
      query: 'What is the meal allowance in Paris?',
      rewritten: true,
      usage: { promptTokens: 50, completionTokens: 10 },
    });
    const req = chat.calls[0]!;
    expect(req).toMatchObject({ model: 'rewrite-model', temperature: 0, maxTokens: 100 });
    expect(req.messages[0]).toEqual({ role: 'system', content: REWRITE_SYSTEM_PROMPT });
    expect(req.messages[1]!.content).toBe(
      '<conversation>\nUser: What is the meal allowance in London?\nAssistant: It is $95 per day.\n</conversation>\n' +
        '<latest_message>\nAnd in Paris?\n</latest_message>',
    );
  });

  it('keeps only the most recent turns within the turn and token limits', async () => {
    chat.respond = () => 'q';
    const long = Array.from({ length: 10 }, (_, i) => ({ role: 'user' as const, content: `turn ${i}` }));
    await rewriter(3).rewrite('next?', long);
    expect(chat.calls[0]!.messages[1]!.content).toContain(
      'User: turn 7\nUser: turn 8\nUser: turn 9\n</conversation>',
    );
    expect(chat.calls[0]!.messages[1]!.content).not.toContain('turn 6');

    chat.reset();
    await rewriter(6, 0).rewrite('next?', long); // no token budget → no usable history → no call
    expect(chat.calls).toHaveLength(0);
  });

  it('falls back to the original question when the model fails or returns something unusable', async () => {
    chat.respond = () => new UpstreamError('unavailable', 503, 'down');
    await expect(rewriter().rewrite('And in Paris?', history)).resolves.toMatchObject({
      query: 'And in Paris?',
      rewritten: false,
    });

    chat.respond = () => '   ';
    await expect(rewriter().rewrite('And in Paris?', history)).resolves.toMatchObject({
      query: 'And in Paris?',
    });

    chat.respond = () => 'x'.repeat(600);
    await expect(rewriter().rewrite('And in Paris?', history)).resolves.toMatchObject({
      query: 'And in Paris?',
    });
  });

  it('propagates cancellation instead of falling back', async () => {
    const ac = new AbortController();
    ac.abort(new Error('client went away'));
    await expect(rewriter().rewrite('And in Paris?', history, ac.signal)).rejects.toThrow('client went away');
  });

  it('reports rewritten=false when the model returns the question unchanged', async () => {
    chat.respond = () => 'What is the hotel limit in London?';
    await expect(rewriter().rewrite('What is the hotel limit in London?', history)).resolves.toMatchObject({
      rewritten: false,
    });
  });
});
