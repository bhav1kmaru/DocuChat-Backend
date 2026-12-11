import type { Tokenizer } from '../ingestion/chunking/tokenizer.js';

export interface HistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Removes [S1] / [S1, S3] markers. Source numbers are only meaningful within the turn that
 * produced them, so earlier answers are shown to the model (and the query rewriter) without them.
 */
export const stripCitationMarkers = (s: string) =>
  s
    .replace(/\s*\[S\d+(?:\s*,\s*S?\d+)*\]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();

/** The most recent turns within the turn and token limits, oldest first, markers stripped. */
export function recentTurns(
  history: HistoryTurn[],
  tokenizer: Tokenizer,
  limits: { maxTurns: number; maxTokens: number },
): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  let tokens = 0;
  for (let i = history.length - 1; i >= 0 && out.length < limits.maxTurns; i--) {
    const turn = history[i]!;
    const content = stripCitationMarkers(turn.content);
    if (!content) continue;
    const t = tokenizer.count(content);
    if (tokens + t > limits.maxTokens) break;
    out.unshift({ role: turn.role, content });
    tokens += t;
  }
  return out;
}
