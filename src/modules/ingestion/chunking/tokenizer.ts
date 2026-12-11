import { Tiktoken } from 'js-tiktoken/lite';
import cl100k_base from 'js-tiktoken/ranks/cl100k_base';

/** Token counting for chunk sizing and prompt budgets. */
export interface Tokenizer {
  readonly encoding: string;
  count(text: string): number;
}

/**
 * Longest letter run passed to BPE in one piece. js-tiktoken's merge step is quadratic in the
 * length of a single pre-token, and the cl100k pre-tokenizer keeps an unbroken run of letters
 * (e.g. CJK text, or a hostile "aaaa…" document) as ONE pre-token: a 32k-letter run takes ~1 min.
 * Counting such runs in slices bounds the cost; the result can overstate the true count by about
 * one token per slice boundary, which is the safe direction for a budget.
 */
const MAX_RUN_CODE_POINTS = 256;
const LONG_LETTER_RUN = /[\p{L}\p{M}]{257,}/gu;

class Cl100kTokenizer implements Tokenizer {
  readonly encoding = 'cl100k_base';
  private readonly enc = new Tiktoken(cl100k_base);

  count(text: string): number {
    if (!text) return 0;
    let total = 0;
    let last = 0;
    for (const m of text.matchAll(LONG_LETTER_RUN)) {
      total += this.encodedLength(text.slice(last, m.index));
      const cps = Array.from(m[0]);
      for (let i = 0; i < cps.length; i += MAX_RUN_CODE_POINTS) {
        total += this.encodedLength(cps.slice(i, i + MAX_RUN_CODE_POINTS).join(''));
      }
      last = m.index + m[0].length;
    }
    return total + this.encodedLength(text.slice(last));
  }

  private encodedLength(text: string): number {
    // Document text is untrusted: special-token strings such as "<|endoftext|>" are counted as
    // ordinary text instead of throwing (js-tiktoken's default) and failing the whole ingestion.
    return text ? this.enc.encode(text, [], []).length : 0;
  }
}

let shared: Tokenizer | undefined;

/** The encoding used by text-embedding-3-small. Built once (rank table load ≈150 ms). */
export function getTokenizer(): Tokenizer {
  shared ??= new Cl100kTokenizer();
  return shared;
}

/**
 * Splits text into consecutive pieces of at most `maxTokens` each; concatenating the pieces gives
 * back the original text exactly. Splits between words, and inside a word only when the word
 * alone is too long. `maxTokens` must be at least 64: a code point is at most 4 bytes, so a
 * slice of 16 code points is at most 64 tokens.
 */
export function splitToFit(text: string, maxTokens: number, tokenizer: Tokenizer): string[] {
  if (tokenizer.count(text) <= maxTokens) return [text];
  const units: string[] = [];
  for (const word of text.match(/^\s+|\S+\s*/g) ?? []) {
    if (tokenizer.count(word) <= maxTokens) {
      units.push(word);
      continue;
    }
    const cps = Array.from(word);
    for (let i = 0; i < cps.length; i += 16) units.push(cps.slice(i, i + 16).join(''));
  }

  const out: string[] = [];
  let current = '';
  let currentTokens = 0;
  for (const unit of units) {
    const t = tokenizer.count(unit);
    if (current && currentTokens + t > maxTokens) {
      out.push(current);
      current = '';
      currentTokens = 0;
    }
    current += unit;
    currentTokens += t;
  }
  if (current) out.push(current);
  return out;
}
