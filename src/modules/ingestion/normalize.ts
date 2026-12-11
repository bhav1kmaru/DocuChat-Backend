import type { Block, ParsedPage } from './parsers/types.js';

// Control chars (except \t \n), zero-width chars, bidi controls, BOM. These carry no meaning for
// retrieval and are a common vehicle for hidden prompt-injection text.
const INVISIBLE =
  /[\u0000-\u0008\u000b-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Unicode-normalizes and cleans inline text (NFKC also expands ligatures such as "ﬁ" → "fi"). */
export function normalizeInline(text: string): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeBlock(block: Block): Block | undefined {
  if (block.type === 'table') {
    const rows = block.rows.map((r) => r.map(normalizeInline));
    return rows.some((r) => r.some((c) => c !== '')) ? { type: 'table', rows } : undefined;
  }
  const text = normalizeInline(block.text);
  return text ? { ...block, text } : undefined;
}

const blockText = (b: Block) => (b.type === 'table' ? '' : b.text);
/**
 * Comparison key for running headers/footers. In paragraphs, the page's OWN number is wildcarded,
 * so "Page 3 of 10" (on page 3) and "Page 4 of 10" (on page 4) share a key, while other numbers
 * ("Invoice 1042") stay distinct. Headings keep all digits ("Chapter 2" ≠ "Chapter 3").
 */
const runningKey = (b: Block, pageNumber: number) => {
  const t = blockText(b).toLowerCase().replace(/\s+/g, ' ').trim();
  if (b.type === 'heading') return `h:${t}`;
  return `p:${t.replace(/\d+/g, (d) => (Number(d) === pageNumber ? '#' : d))}`;
};
const PAGE_NUMBER = /^p:(page\s*)?(#|- ?# ?-)(\s*(of|\/)\s*(\d+|#))?$/i;
/** Running headers/footers are short; long lines are content even if they look alike. */
const MAX_RUNNING_LENGTH = 60;

/** Only the very first and very last block of a page can be a running header/footer. */
const edgeBlocks = (page: ParsedPage) =>
  page.blocks.length <= 1 ? page.blocks : [page.blocks[0]!, page.blocks[page.blocks.length - 1]!];

/**
 * Removes running headers/footers (short lines repeated at the top or bottom of most pages) and
 * bare page numbers. They add noise to every chunk and would otherwise dominate similarity.
 */
export function removeRunningHeadersFooters(pages: ParsedPage[]): ParsedPage[] {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const seen = new Set<string>();
    for (const b of edgeBlocks(page)) {
      const t = blockText(b);
      if (!t || t.length > MAX_RUNNING_LENGTH) continue;
      const k = runningKey(b, page.pageNumber);
      if (!seen.has(k)) {
        seen.add(k);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.5));
  const isRunning = (b: Block, pageNumber: number) => {
    const t = blockText(b);
    if (!t || t.length > MAX_RUNNING_LENGTH) return false;
    const k = runningKey(b, pageNumber);
    return PAGE_NUMBER.test(k) || (pages.length >= 3 && (counts.get(k) ?? 0) >= threshold);
  };
  return pages.map((page) => {
    const last = page.blocks.length - 1;
    return {
      ...page,
      blocks: page.blocks.filter((b, i) => !((i === 0 || i === last) && isRunning(b, page.pageNumber))),
    };
  });
}

export function normalizePages(pages: ParsedPage[]): ParsedPage[] {
  const cleaned = pages.map((p) => ({
    pageNumber: p.pageNumber,
    blocks: p.blocks.map(normalizeBlock).filter((b): b is Block => b !== undefined),
  }));
  return removeRunningHeadersFooters(cleaned).filter((p) => p.blocks.length > 0);
}

export function countTextChars(pages: ParsedPage[]): number {
  let n = 0;
  for (const p of pages)
    for (const b of p.blocks) n += b.type === 'table' ? b.rows.flat().join('').length : b.text.length;
  return n;
}
