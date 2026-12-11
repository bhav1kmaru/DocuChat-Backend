import { INSUFFICIENT_CONTEXT } from './prompts.js';
import type { Source } from './rag.types.js';

/** Characters a model sometimes wraps the sentinel in ("`INSUFFICIENT_CONTEXT`", **…**). */
const LEADING_NOISE = /^[\s"'`*_]+/;

/**
 * Holds back the start of a streamed answer until it is clear it is not the
 * INSUFFICIENT_CONTEXT sentinel, so the sentinel is never shown to the user as answer text.
 * Once the text diverges from the sentinel, everything buffered is released and later deltas
 * pass straight through.
 */
export class SentinelGate {
  private buffer = '';
  private open = false;
  private matched = false;

  /** Returns the text that may be forwarded to the client now ('' while holding back). */
  push(delta: string): string {
    if (this.open) return delta;
    if (this.matched) return '';
    this.buffer += delta;
    const head = this.buffer.replace(LEADING_NOISE, '');
    if (head.length === 0) return '';
    if (head.startsWith(INSUFFICIENT_CONTEXT)) {
      this.matched = true;
      return '';
    }
    if (INSUFFICIENT_CONTEXT.startsWith(head)) return '';
    this.open = true;
    return this.buffer;
  }

  /** At end of stream: releases text still held back because it looked like the sentinel's start. */
  flush(): string {
    if (this.open || this.matched) return '';
    this.open = true;
    return this.buffer;
  }

  /** True when the answer began with the sentinel. */
  get isSentinel(): boolean {
    return this.matched;
  }
}

/** True when the (complete) answer is the sentinel, possibly wrapped in quotes or markdown. */
export const isSentinelAnswer = (text: string) =>
  text.replace(LEADING_NOISE, '').startsWith(INSUFFICIENT_CONTEXT);

export interface ValidatedAnswer {
  /** Final text: unknown citation markers and stray sentinels removed. */
  text: string;
  /** Cited sources, in order of first citation. Every field comes from retrieval, not the model. */
  cited: Source[];
  /** Markers that referenced a source that does not exist in this turn (e.g. [S9]). */
  invalidMarkers: number;
}

/** [S1], [S1, S3], [S1,3], [s2; S4] */
const MARKER_GROUP = /[ \t]*\[\s*S\d+(?:\s*[,;]\s*S?\d+)*\s*\]/gi;

/**
 * Parses the model's [S#] markers and keeps only those that refer to a source given to it in this
 * turn. The model contributes nothing but the numbers: document, version, pages and snippet for
 * each citation are looked up from the server-side source list, so a citation can't be fabricated.
 */
export function validateAnswer(raw: string, sources: Source[]): ValidatedAnswer {
  const byIndex = new Map(sources.map((s) => [s.index, s]));
  const cited = new Map<number, Source>();
  let invalidMarkers = 0;

  const text = raw
    .replaceAll(INSUFFICIENT_CONTEXT, '')
    .replace(MARKER_GROUP, (group) => {
      const leading = /^[ \t]*/.exec(group)![0];
      const valid: number[] = [];
      for (const m of group.matchAll(/\d+/g)) {
        const n = Number(m[0]);
        const source = byIndex.get(n);
        if (!source) {
          invalidMarkers++;
          continue;
        }
        if (!valid.includes(n)) valid.push(n);
        if (!cited.has(n)) cited.set(n, source);
      }
      return valid.length ? `${leading}[${valid.map((n) => `S${n}`).join(', ')}]` : '';
    })
    .trim();

  return { text, cited: [...cited.values()], invalidMarkers };
}

const SNIPPET_CHARS = 300;

/** Verbatim excerpt of the source for display next to a citation (code-point safe). */
export function snippetOf(content: string): string {
  const chars = Array.from(content.trim());
  return chars.length <= SNIPPET_CHARS ? chars.join('') : `${chars.slice(0, SNIPPET_CHARS).join('')}…`;
}
