import { describe, expect, it } from 'vitest';
import { normalizePages } from '../../../src/modules/ingestion/normalize.js';
import { parsePdf } from '../../../src/modules/ingestion/parsers/pdf/pdfParser.js';
import type { Block, ParsedDocument } from '../../../src/modules/ingestion/parsers/types.js';
import { buildPdf, encryptedPdf } from '../../helpers/pdfFactory.js';

const opts = { maxPages: 50, timeoutMs: 20_000, maxMemoryMb: 256 };
const parse = async (pdf: Uint8Array, o = opts) => {
  const doc = await parsePdf(pdf, o);
  return { ...doc, pages: normalizePages(doc.pages) } satisfies ParsedDocument;
};
const texts = (blocks: Block[]) =>
  blocks.map((b) => (b.type === 'table' ? `[table ${b.rows.length}]` : b.text));

describe('parsePdf: structure and page numbers', () => {
  it('keeps content on its physical page and detects headings', async () => {
    const pdf = await buildPdf(
      [1, 2, 3].map((n) => (p) => {
        p.text(`Chapter ${n}`, 72, 80, 20);
        p.lines([`This is the body text of chapter ${n}.`, 'It continues on a second line.'], 72, 120);
      }),
    );
    const doc = await parse(pdf);
    expect(doc.pageCount).toBe(3);
    expect(doc.pages.map((p) => p.pageNumber)).toEqual([1, 2, 3]);
    expect(doc.pages[1]!.blocks).toEqual([
      { type: 'heading', level: 1, text: 'Chapter 2' },
      { type: 'paragraph', text: 'This is the body text of chapter 2. It continues on a second line.' },
    ]);
  });

  it('assigns heading levels by size across the document', async () => {
    const pdf = await buildPdf([
      (p) => {
        p.text('Annual Report', 72, 60, 24);
        p.text('Financial Overview', 72, 100, 16);
        p.lines(['Body text that is long enough to define the body size of this page.'], 72, 130);
      },
    ]);
    const blocks = (await parse(pdf)).pages[0]!.blocks;
    expect(blocks.slice(0, 2)).toEqual([
      { type: 'heading', level: 1, text: 'Annual Report' },
      { type: 'heading', level: 2, text: 'Financial Overview' },
    ]);
  });

  it('re-joins words hyphenated across lines and splits paragraphs on vertical gaps and bullets', async () => {
    const pdf = await buildPdf([
      (p) => {
        p.lines(['The committee reviewed the imple-', 'mentation plan in detail.'], 72, 80);
        p.lines(['A second paragraph after a gap.'], 72, 140);
        p.lines(['• first bullet item', '• second bullet item'], 72, 180);
      },
    ]);
    expect(texts((await parse(pdf)).pages[0]!.blocks)).toEqual([
      'The committee reviewed the implementation plan in detail.',
      'A second paragraph after a gap.',
      '• first bullet item',
      '• second bullet item',
    ]);
  });
});

describe('parsePdf: tables', () => {
  const tablePage = (p: Parameters<Parameters<typeof buildPdf>[0][number]>[0]) => {
    p.lines(['Revenue by region for the fiscal year is shown below.'], 72, 80);
    const rows = [
      ['Region', 'Q1 2025', 'Q2 2025', 'Change'],
      ['North America', '1,200.50', '1,450.00', '+20.8%'],
      ['Europe', '980.00', '1,010.25', '+3.1%'],
      ['Asia Pacific', '75.10', '310.00', '+312.8%'],
    ];
    rows.forEach((r, i) => {
      const top = 120 + i * 18;
      p.text(r[0]!, 72, top);
      // numeric columns are right-aligned, so their left edges differ row to row
      p.textRight(r[1]!, 300, top).textRight(r[2]!, 400, top).textRight(r[3]!, 500, top);
    });
    p.lines(['Totals exclude intercompany transfers.'], 72, 220);
  };

  it('reconstructs a table with right-aligned numeric columns as rows and cells', async () => {
    const blocks = (await parse(await buildPdf([tablePage]))).pages[0]!.blocks;
    expect(texts(blocks)).toEqual([
      'Revenue by region for the fiscal year is shown below.',
      '[table 4]',
      'Totals exclude intercompany transfers.',
    ]);
    expect(blocks[1]).toEqual({
      type: 'table',
      rows: [
        ['Region', 'Q1 2025', 'Q2 2025', 'Change'],
        ['North America', '1,200.50', '1,450.00', '+20.8%'],
        ['Europe', '980.00', '1,010.25', '+3.1%'],
        ['Asia Pacific', '75.10', '310.00', '+312.8%'],
      ],
    });
  });

  it('keeps empty cells in their column', async () => {
    const pdf = await buildPdf([
      (p) => {
        p.text('Item', 72, 80).text('Owner', 250, 80).text('Due', 400, 80);
        p.text('Audit', 72, 98).text('Finance', 250, 98).text('March', 400, 98);
        p.text('Review', 72, 116).text('June', 400, 116);
        p.text('Launch', 72, 134).text('Product', 250, 134).text('July', 400, 134);
      },
    ]);
    const table = (await parse(pdf)).pages[0]!.blocks[0];
    expect(table).toEqual({
      type: 'table',
      rows: [
        ['Item', 'Owner', 'Due'],
        ['Audit', 'Finance', 'March'],
        ['Review', '', 'June'],
        ['Launch', 'Product', 'July'],
      ],
    });
  });

  it('reads a two-column prose layout column by column instead of as a table', async () => {
    const left = [
      'The left column discusses the history of the company',
      'and how it grew from a small workshop into a global',
      'manufacturer of precision instruments over decades.',
    ];
    const right = [
      'The right column covers the outlook for next year and',
      'the investments planned in research and development',
      'together with the expected impact on overall margins.',
    ];
    const pdf = await buildPdf([
      (p) => {
        p.lines(left, 40, 80, 9);
        p.lines(right, 320, 80, 9);
      },
    ]);
    const out = texts((await parse(pdf)).pages[0]!.blocks);
    expect(out).toEqual([left.join(' '), right.join(' ')]);
  });
});

describe('parsePdf: running headers and footers', () => {
  it('removes repeated headers and page-number footers', async () => {
    const pdf = await buildPdf(
      [1, 2, 3, 4].map((n) => (p) => {
        p.text('ACME Corp - Confidential', 72, 40, 9);
        p.lines([`Unique content for page ${n}.`], 72, 100);
        p.text(`Page ${n} of 4`, 280, 760, 9);
      }),
    );
    const doc = await parse(pdf);
    expect(doc.pages.map((p) => texts(p.blocks))).toEqual(
      [1, 2, 3, 4].map((n) => [`Unique content for page ${n}.`]),
    );
  });
});

describe('parsePdf: failure classification', () => {
  it('rejects password-protected PDFs', async () => {
    await expect(parsePdf(encryptedPdf(), opts)).rejects.toMatchObject({ code: 'PASSWORD_PROTECTED' });
  });

  it('rejects corrupt PDFs', async () => {
    const junk = new Uint8Array(Buffer.from('%PDF-1.7\nthis is not really a pdf at all\n%%EOF'));
    await expect(parsePdf(junk, opts)).rejects.toMatchObject({ code: 'CORRUPT_FILE' });
  });

  it('enforces the page limit before extracting', async () => {
    const pdf = await buildPdf([1, 2, 3].map(() => (p) => void p.text('x', 72, 72)));
    await expect(parsePdf(pdf, { ...opts, maxPages: 2 })).rejects.toMatchObject({ code: 'TOO_MANY_PAGES' });
  });

  it('kills the parser thread when it exceeds its time budget', async () => {
    const pdf = await buildPdf([(p) => void p.text('slow', 72, 72)]);
    await expect(parsePdf(pdf, { ...opts, timeoutMs: 1 })).rejects.toMatchObject({
      code: 'DOCUMENT_TOO_COMPLEX',
    });
  });

  it('stops when the pipeline aborts', async () => {
    const pdf = await buildPdf([(p) => void p.text('x', 72, 72)]);
    const ac = new AbortController();
    const run = parsePdf(pdf, { ...opts, signal: ac.signal });
    ac.abort(new Error('pipeline timeout'));
    await expect(run).rejects.toThrow('pipeline timeout');
  });

  it('returns no blocks for a page without a text layer', async () => {
    const doc = await parse(await buildPdf([() => undefined]));
    expect(doc.pageCount).toBe(1);
    expect(doc.pages).toEqual([]);
  });
});
