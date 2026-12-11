import { describe, expect, it } from 'vitest';
import { parseMarkdown, parsePlainText } from '../../../src/modules/ingestion/parsers/text/textParser.js';

const enc = (s: string) => new TextEncoder().encode(s);

describe('parsePlainText', () => {
  it('splits paragraphs on blank lines, keeps single line breaks, strips BOM and CRLF', () => {
    const doc = parsePlainText(enc('\uFEFFFirst line\r\nsecond line\r\n\r\n\r\nNext paragraph'));
    expect(doc.pageCount).toBe(1);
    expect(doc.pages[0]!.blocks).toEqual([
      { type: 'paragraph', text: 'First line\nsecond line' },
      { type: 'paragraph', text: 'Next paragraph' },
    ]);
  });
});

describe('parseMarkdown', () => {
  it('parses headings, tables, code fences and paragraphs', () => {
    const md = [
      '# Title',
      '',
      'Intro paragraph',
      'continues here.',
      '',
      '## Pricing',
      '',
      '| Plan | Price | Seats |',
      '|------|------:|:-----:|',
      '| Basic | $10 | 1 |',
      '| Pro \\| Team | $25 |',
      '',
      '#### Deep heading',
      '```',
      '# not a heading',
      '```',
    ].join('\n');
    expect(parseMarkdown(enc(md)).pages[0]!.blocks).toEqual([
      { type: 'heading', level: 1, text: 'Title' },
      { type: 'paragraph', text: 'Intro paragraph\ncontinues here.' },
      { type: 'heading', level: 2, text: 'Pricing' },
      {
        type: 'table',
        rows: [
          ['Plan', 'Price', 'Seats'],
          ['Basic', '$10', '1'],
          ['Pro | Team', '$25', ''],
        ],
      },
      { type: 'heading', level: 3, text: 'Deep heading' },
      { type: 'paragraph', text: '# not a heading' },
    ]);
  });
});
