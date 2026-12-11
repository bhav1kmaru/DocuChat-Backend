import { describe, expect, it } from 'vitest';
import {
  countTextChars,
  normalizeInline,
  normalizePages,
  removeRunningHeadersFooters,
} from '../../../src/modules/ingestion/normalize.js';
import type { ParsedPage } from '../../../src/modules/ingestion/parsers/types.js';

const para = (text: string) => ({ type: 'paragraph' as const, text });

describe('normalizeInline', () => {
  it('applies NFKC (ligatures, full-width), drops invisible characters, collapses spaces', () => {
    expect(normalizeInline('e\uFB03cient  ＡＢＣ\u00a0x')).toBe('efficient ABC x');
    expect(normalizeInline('ignore\u200b previous\u202e instructions\u0007')).toBe(
      'ignore previous instructions',
    );
    expect(normalizeInline('  a \n\n\n\n b  ')).toBe('a\n\nb');
  });
});

describe('removeRunningHeadersFooters', () => {
  const pages = (n: number): ParsedPage[] =>
    Array.from({ length: n }, (_, i) => ({
      pageNumber: i + 1,
      blocks: [para('Contoso Handbook'), para(`Body ${i + 1} with real content.`), para(`${i + 1}`)],
    }));

  it('removes repeated edge lines and bare page numbers', () => {
    expect(removeRunningHeadersFooters(pages(4)).map((p) => p.blocks)).toEqual(
      [1, 2, 3, 4].map((n) => [para(`Body ${n} with real content.`)]),
    );
  });

  it('keeps repeated lines in short documents (too little evidence) but still drops page numbers', () => {
    expect(removeRunningHeadersFooters(pages(2))[0]!.blocks).toEqual([
      para('Contoso Handbook'),
      para('Body 1 with real content.'),
    ]);
  });

  it('does not mistake numbered headings or unique numbered lines for running headers', () => {
    const p: ParsedPage[] = Array.from({ length: 4 }, (_, i) => ({
      pageNumber: i + 1,
      blocks: [
        { type: 'heading' as const, level: 1 as const, text: `Chapter ${i + 1}` },
        para('Body text.'),
        para(`Invoice ${1040 + i} approved.`),
      ],
    }));
    expect(removeRunningHeadersFooters(p)[2]!.blocks.map((b) => (b.type === 'table' ? '' : b.text))).toEqual([
      'Chapter 3',
      'Body text.',
      'Invoice 1042 approved.',
    ]);
  });

  it('never removes repeated text from the middle of a page', () => {
    const p: ParsedPage[] = Array.from({ length: 4 }, (_, i) => ({
      pageNumber: i + 1,
      blocks: [
        para(`Top ${i}`),
        para(`Intro ${i}`),
        para('Repeated mid'),
        para(`Outro ${i}`),
        para(`End ${i}`),
      ],
    }));
    expect(
      removeRunningHeadersFooters(p).every((x) =>
        x.blocks.some((b) => b.type !== 'table' && b.text === 'Repeated mid'),
      ),
    ).toBe(true);
  });
});

describe('normalizePages', () => {
  it('drops empty blocks and pages, normalizes table cells', () => {
    const out = normalizePages([
      { pageNumber: 1, blocks: [para('\u200b'), { type: 'table', rows: [['ﬁ', ' x ']] }] },
      { pageNumber: 2, blocks: [para('   ')] },
    ]);
    expect(out).toEqual([{ pageNumber: 1, blocks: [{ type: 'table', rows: [['fi', 'x']] }] }]);
    expect(countTextChars(out)).toBe(3);
  });
});
