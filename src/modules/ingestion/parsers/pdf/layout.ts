import type { Block, RawTextItem } from '../types.js';

/**
 * Rebuilds reading structure from positioned PDF text:
 *   items → lines (y clustering) → cells (large horizontal gaps)
 *   → tables (runs of multi-cell lines whose cells fall into consistent column bands)
 *   → headings (font size clearly above body size) and paragraphs (vertical gaps, bullets).
 *
 * Column bands are found with a projection profile: the x-intervals covered by any cell in the run
 * are merged; the empty gaps between them separate columns. That handles left-, right- and
 * centre-aligned columns alike, which a "same x0" rule would not.
 */

export interface Cell {
  x0: number;
  x1: number;
  text: string;
}

export interface Line {
  y: number;
  size: number;
  cells: Cell[];
  text: string;
}

interface Band {
  x0: number;
  x1: number;
}

const BULLET = /^\s*(?:[•●▪◦‣\-–*]|\(?\d{1,3}[.)]|\(?[a-z][.)])\s+/;

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Groups items into lines (top to bottom) and splits each line into cells at large gaps. */
export function buildLines(items: RawTextItem[]): Line[] {
  const usable = items.filter((i) => i.str.trim() !== '' && i.h > 0);
  usable.sort((a, b) => b.y - a.y || a.x - b.x);

  const groups: RawTextItem[][] = [];
  for (const item of usable) {
    const current = groups[groups.length - 1];
    const ref = current?.[0];
    const tol = ref ? Math.max(2, 0.45 * Math.min(ref.h, item.h)) : 0;
    if (current && ref && Math.abs(ref.y - item.y) <= tol) current.push(item);
    else groups.push([item]);
  }

  return groups.map((group) => {
    group.sort((a, b) => a.x - b.x);
    const size = median(group.map((i) => i.h));
    const cellGap = Math.max(1.8 * size, 12);
    const cells: Cell[] = [];
    for (const item of group) {
      const last = cells[cells.length - 1];
      const gap = last ? item.x - last.x1 : Infinity;
      if (last && gap <= cellGap) {
        const needsSpace = gap > 0.15 * size && !last.text.endsWith(' ') && !item.str.startsWith(' ');
        last.text += (needsSpace ? ' ' : '') + item.str;
        last.x1 = Math.max(last.x1, item.x + item.w);
      } else {
        cells.push({ x0: item.x, x1: item.x + item.w, text: item.str });
      }
    }
    for (const c of cells) c.text = c.text.replace(/\s+/g, ' ').trim();
    return {
      y: median(group.map((i) => i.y)),
      size,
      cells: cells.filter((c) => c.text !== ''),
      text: cells
        .map((c) => c.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    };
  });
}

/** Merges the x-intervals of all cells into column bands. */
function columnBands(lines: Line[]): Band[] {
  const intervals = lines
    .flatMap((l) => l.cells.map((c) => ({ x0: c.x0, x1: c.x1 })))
    .sort((a, b) => a.x0 - b.x0);
  const bands: Band[] = [];
  for (const iv of intervals) {
    const last = bands[bands.length - 1];
    if (last && iv.x0 <= last.x1 + 2) last.x1 = Math.max(last.x1, iv.x1);
    else bands.push({ ...iv });
  }
  return bands;
}

function bandIndex(bands: Band[], cell: Cell): number {
  const centre = (cell.x0 + cell.x1) / 2;
  const idx = bands.findIndex((b) => centre >= b.x0 - 1 && centre <= b.x1 + 1);
  return idx === -1 ? 0 : idx;
}

type Segment =
  | { kind: 'lines'; lines: Line[] }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'columns'; left: Line[]; right: Line[] };

/** Classifies a run of consecutive multi-cell lines as a table, a two-column prose layout, or neither. */
function classifyRun(run: Line[]): Segment | undefined {
  const bands = columnBands(run);
  if (bands.length < 2) return undefined;

  const rows = run.map((line) => {
    const row = new Array<string>(bands.length).fill('');
    for (const cell of line.cells) {
      const i = bandIndex(bands, cell);
      row[i] = row[i] ? `${row[i]} ${cell.text}` : cell.text;
    }
    return row;
  });
  // Every line must populate at least two columns, otherwise the bands are not a grid.
  if (rows.some((r) => r.filter((c) => c !== '').length < 2)) return undefined;

  const cellLengths = run.flatMap((l) => l.cells.map((c) => c.text.length));
  const avgCellLength = cellLengths.reduce((a, b) => a + b, 0) / cellLengths.length;

  // Two wide bands of long text = a two-column page layout, not a table: read column by column.
  if (bands.length === 2 && avgCellLength > 45) {
    const toLine = (l: Line, side: 0 | 1): Line | undefined => {
      const cells = l.cells.filter((c) => bandIndex(bands, c) === side);
      return cells.length
        ? { y: l.y, size: l.size, cells, text: cells.map((c) => c.text).join(' ') }
        : undefined;
    };
    return {
      kind: 'columns',
      left: run.map((l) => toLine(l, 0)).filter((l): l is Line => !!l),
      right: run.map((l) => toLine(l, 1)).filter((l): l is Line => !!l),
    };
  }
  const minRows = bands.length >= 3 ? 2 : 3;
  if (run.length < minRows || avgCellLength > 60) return undefined;
  return { kind: 'table', rows };
}

function segment(lines: Line[]): Segment[] {
  const out: Segment[] = [];
  let plain: Line[] = [];
  let i = 0;
  const flushPlain = () => {
    if (plain.length) out.push({ kind: 'lines', lines: plain });
    plain = [];
  };
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.cells.length < 2) {
      plain.push(line);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length) {
      const prev = lines[j - 1]!;
      const next = lines[j]!;
      if (next.cells.length < 2 || prev.y - next.y > 2.6 * Math.max(prev.size, next.size)) break;
      j++;
    }
    const run = lines.slice(i, j);
    const classified = classifyRun(run);
    if (classified) {
      flushPlain();
      out.push(classified);
    } else {
      plain.push(...run);
    }
    i = j;
  }
  flushPlain();
  return out;
}

function joinLines(prev: string, next: string): string {
  // Re-join words hyphenated across a line break ("exam-" + "ple"), keep real hyphens otherwise.
  if (/[A-Za-z]-$/.test(prev) && /^[a-z]/.test(next)) return prev.slice(0, -1) + next;
  return `${prev} ${next}`;
}

/** Turns plain lines into heading and paragraph blocks. */
function textBlocks(lines: Line[], bodySize: number, headingLevel: (size: number) => 1 | 2 | 3): Block[] {
  const blocks: Block[] = [];
  let para: string | undefined;
  let prev: Line | undefined;
  let prevWasHeading = false;

  const flush = () => {
    if (para) blocks.push({ type: 'paragraph', text: para });
    para = undefined;
  };

  for (const line of lines) {
    const isHeading = line.size >= bodySize * 1.2 && line.text.length <= 150 && /[A-Za-z]/.test(line.text);
    if (isHeading) {
      flush();
      const last = blocks[blocks.length - 1];
      // A heading wrapped over two lines arrives as consecutive same-size heading lines.
      if (prevWasHeading && last?.type === 'heading' && prev && Math.abs(prev.size - line.size) < 0.5) {
        last.text = `${last.text} ${line.text}`;
      } else {
        blocks.push({ type: 'heading', level: headingLevel(line.size), text: line.text });
      }
      prevWasHeading = true;
      prev = line;
      continue;
    }
    const bigGap = prev !== undefined && prev.y - line.y > 1.75 * Math.max(prev.size, line.size);
    if (para === undefined || bigGap || prevWasHeading || BULLET.test(line.text)) {
      flush();
      para = line.text;
    } else {
      para = joinLines(para, line.text);
    }
    prevWasHeading = false;
    prev = line;
  }
  flush();
  return blocks;
}

/** Size statistics shared by all pages, so heading levels are consistent across the document. */
export interface FontStats {
  bodySize: number;
  headingSizes: number[];
}

export function computeFontStats(allLines: Line[]): FontStats {
  // Body size = the size carrying the most characters.
  const weight = new Map<number, number>();
  for (const l of allLines) {
    const s = Math.round(l.size * 2) / 2;
    weight.set(s, (weight.get(s) ?? 0) + l.text.length);
  }
  let bodySize = 0;
  let best = -1;
  for (const [s, w] of weight) {
    if (w > best) {
      best = w;
      bodySize = s;
    }
  }
  const headingSizes = [...weight.keys()].filter((s) => s >= bodySize * 1.2).sort((a, b) => b - a);
  return { bodySize, headingSizes };
}

export function layoutPage(lines: Line[], stats: FontStats): Block[] {
  const headingLevel = (size: number): 1 | 2 | 3 => {
    const rounded = Math.round(size * 2) / 2;
    const idx = stats.headingSizes.indexOf(rounded);
    return (Math.min(Math.max(idx, 0), 2) + 1) as 1 | 2 | 3;
  };
  const blocks: Block[] = [];
  for (const seg of segment(lines)) {
    if (seg.kind === 'table') blocks.push({ type: 'table', rows: seg.rows });
    else if (seg.kind === 'columns') {
      blocks.push(...textBlocks(seg.left, stats.bodySize, headingLevel));
      blocks.push(...textBlocks(seg.right, stats.bodySize, headingLevel));
    } else blocks.push(...textBlocks(seg.lines, stats.bodySize, headingLevel));
  }
  return blocks;
}
