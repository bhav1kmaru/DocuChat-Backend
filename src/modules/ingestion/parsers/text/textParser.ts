import type { Block, ParsedDocument } from '../types.js';

export const TEXT_PARSER_VERSION = 'text-1';

function decode(data: Uint8Array): string {
  return new TextDecoder('utf-8')
    .decode(data)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

/** Plain text: paragraphs separated by blank lines; single line breaks are kept. Single page. */
export function parsePlainText(data: Uint8Array): ParsedDocument {
  const blocks: Block[] = decode(data)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((text) => ({ type: 'paragraph' as const, text }));
  return { pageCount: 1, pages: [{ pageNumber: 1, blocks }], parserVersion: TEXT_PARSER_VERSION };
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
}

/**
 * Markdown: ATX headings (levels 1–3; deeper levels collapse to 3), GFM pipe tables (kept as
 * structured tables), fenced code blocks kept verbatim, other text as paragraphs. Single page.
 */
export function parseMarkdown(data: Uint8Array): ParsedDocument {
  const lines = decode(data).split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    const text = para.join('\n').trim();
    if (text) blocks.push({ type: 'paragraph', text });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i++]!);
      if (body.join('').trim()) blocks.push({ type: 'paragraph', text: body.join('\n') });
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(heading[1]!.length, 3) as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, text: heading[2]! });
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]!)) {
      flush();
      const header = splitRow(line);
      const rows = [header];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        const cells = splitRow(lines[i]!);
        rows.push(header.map((_, c) => cells[c] ?? ''));
        i++;
      }
      i--;
      blocks.push({ type: 'table', rows });
      continue;
    }

    if (line.trim() === '') flush();
    else para.push(line);
  }
  flush();
  return { pageCount: 1, pages: [{ pageNumber: 1, blocks }], parserVersion: TEXT_PARSER_VERSION };
}
