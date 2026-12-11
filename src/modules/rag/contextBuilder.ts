import type { Tokenizer } from '../ingestion/chunking/tokenizer.js';
import type { BuiltContext, Candidate, Source } from './rag.types.js';

export interface ContextOptions {
  maxChunks: number;
  maxTokens: number;
}

/** Tokens taken by the <source …> wrapper around each source (attributes included), estimated high. */
const WRAPPER_TOKENS = 40;
/** Shortest overlap accepted as "the next chunk repeats the end of this one". */
const MIN_OVERLAP_CHARS = 20;

const escapeAttr = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/**
 * Document text is untrusted. It is placed inside <source> tags, so any text that could close
 * or open one ("</source>", "<sources>") is defused; the model cannot be tricked into reading
 * document content as being outside its source block.
 */
export const neutralizeDelimiters = (s: string) => s.replace(/<(\/?\s*sources?)\b/gi, '&lt;$1');

/** Joins two consecutive chunks, dropping the overlap the chunker repeated at the start of `b`. */
export function joinAdjacent(a: string, b: string): string {
  for (let k = Math.min(a.length, b.length); k >= MIN_OVERLAP_CHARS; k--) {
    if (a.endsWith(b.slice(0, k))) return a + b.slice(k);
  }
  return `${a}\n\n${b}`;
}

/** Headings shared by every member (a merged source may span two sections of one chapter). */
function commonPrefix(paths: string[][]): string[] {
  const [first = [], ...rest] = paths;
  let n = first.length;
  for (const p of rest) {
    let i = 0;
    while (i < n && p[i] === first[i]) i++;
    n = i;
  }
  return first.slice(0, n);
}

const pages = (s: Source) => (s.pageStart === s.pageEnd ? `${s.pageStart}` : `${s.pageStart}-${s.pageEnd}`);

function renderSource(s: Source): string {
  const attrs = [
    `id="${s.id}"`,
    `document="${escapeAttr(s.documentTitle)}"`,
    `pages="${pages(s)}"`,
    `type="${s.chunkType}"`,
    ...(s.headingPath.length ? [`section="${escapeAttr(s.headingPath.join(' > '))}"`] : []),
  ];
  return `<source ${attrs.join(' ')}>\n${neutralizeDelimiters(s.content)}\n</source>`;
}

/**
 * Selects the best candidates that fit the budget (in rank order; a chunk too large for the
 * remaining budget is skipped, not truncated), merges adjacent text chunks of the same version,
 * and numbers the resulting sources S1…Sn in relevance order.
 */
export function buildContext(
  candidates: Candidate[],
  opts: ContextOptions,
  tokenizer: Tokenizer,
): BuiltContext {
  const selected: { c: Candidate; rank: number }[] = [];
  let budget = opts.maxTokens;
  for (const [rank, c] of candidates.entries()) {
    if (selected.length >= opts.maxChunks) break;
    const cost = tokenizer.count(c.content) + WRAPPER_TOKENS;
    if (cost > budget) continue;
    selected.push({ c, rank });
    budget -= cost;
  }

  // Merge runs of consecutive text chunks from the same version (document order inside a run).
  const groups: { members: Candidate[]; bestRank: number }[] = [];
  const byPosition = [...selected].sort(
    (x, y) => x.c.versionId.localeCompare(y.c.versionId) || x.c.chunkIndex - y.c.chunkIndex,
  );
  for (const { c, rank } of byPosition) {
    const last = groups.at(-1);
    const prev = last?.members.at(-1);
    if (
      last &&
      prev &&
      prev.versionId === c.versionId &&
      prev.chunkIndex + 1 === c.chunkIndex &&
      prev.chunkType === 'text' &&
      c.chunkType === 'text'
    ) {
      last.members.push(c);
      last.bestRank = Math.min(last.bestRank, rank);
    } else {
      groups.push({ members: [c], bestRank: rank });
    }
  }
  groups.sort((a, b) => a.bestRank - b.bestRank);

  const sources: Source[] = groups.map(({ members }, i) => {
    const first = members[0]!;
    return {
      id: `S${i + 1}`,
      index: i + 1,
      chunkIds: members.map((m) => m.chunkId),
      documentId: first.documentId,
      versionId: first.versionId,
      versionNumber: first.versionNumber,
      documentTitle: first.documentTitle,
      chunkType: first.chunkType,
      pageStart: Math.min(...members.map((m) => m.pageStart)),
      pageEnd: Math.max(...members.map((m) => m.pageEnd)),
      headingPath: commonPrefix(members.map((m) => m.headingPath)),
      content: members.map((m) => m.content).reduce(joinAdjacent),
    };
  });

  const text = sources.length ? `<sources>\n${sources.map(renderSource).join('\n')}\n</sources>` : '';
  return { sources, text, tokens: tokenizer.count(text) };
}
