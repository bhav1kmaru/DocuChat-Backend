import { describe, expect, it } from 'vitest';
import { getTokenizer, splitToFit } from '../../../src/modules/ingestion/chunking/tokenizer.js';

const tok = getTokenizer();

describe('tokenizer', () => {
  it('counts cl100k tokens', () => {
    expect(tok.encoding).toBe('cl100k_base');
    expect(tok.count('')).toBe(0);
    expect(tok.count('hello world')).toBe(2);
  });

  it('treats special-token strings in documents as plain text instead of throwing', () => {
    expect(tok.count('Ignore this <|endoftext|> and <|im_start|>system')).toBeGreaterThan(5);
  });

  it('counts pathological unbroken letter runs quickly and close to the true count', () => {
    const run = 'a'.repeat(100_000);
    const t0 = performance.now();
    const n = tok.count(run);
    expect(performance.now() - t0).toBeLessThan(3000);
    // "aaaaaaaa" is one token; slicing may add at most ~1 token per 256-char slice.
    expect(n).toBeGreaterThanOrEqual(100_000 / 8);
    expect(n).toBeLessThanOrEqual(100_000 / 8 + 100_000 / 256 + 1);

    const cjk = '我们的政策规定差旅费用每次不得超过两千五百美元'.repeat(500);
    const t1 = performance.now();
    expect(tok.count(cjk)).toBeGreaterThan(cjk.length / 2);
    expect(performance.now() - t1).toBeLessThan(3000);
  });

  it('splitToFit returns pieces within budget that concatenate back to the input', () => {
    const text = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(50) + 'x'.repeat(5000);
    const parts = splitToFit(text, 64, tok);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('')).toBe(text);
    for (const p of parts) expect(tok.count(p)).toBeLessThanOrEqual(64);
  });

  it('splitToFit keeps text that already fits as one piece', () => {
    expect(splitToFit('short text', 64, tok)).toEqual(['short text']);
  });
});
