import type { ParsedDocument } from '../parsers/types.js';
import { splitToFit, type Tokenizer } from './tokenizer.js';

/** Bump when chunk boundaries or content change, so stored versions record how they were built. */
export const CHUNKER_VERSION = 'chunker-1';

export interface ChunkingOptions {
  chunkSizeTokens: number;
  chunkOverlapTokens: number;
  tableMaxTokens: number;
}

export type ChunkMetadata = {
  /** Enclosing headings, outermost first (e.g. ["Expense Policy", "Travel"]). */
  headingPath: string[];
  /** Header row of the table this chunk comes from. */
  tableHeader?: string[];
  /** Present when a large table was split by rows: 1-based part index and part count. */
  tablePart?: { index: number; count: number };
};

/** A chunk before embedding; becomes a ChunkInput once the embedding is attached. */
export interface ChunkDraft {
  chunkIndex: number;
  chunkType: 'text' | 'table';
  content: string;
  tokenCount: number;
  pageStart: number;
  pageEnd: number;
  metadata: ChunkMetadata;
}

/** Recorded on the version (processing_config) so every stored chunk set is reproducible. */
export function chunkingConfig(opts: ChunkingOptions, tokenizer: Tokenizer): Record<string, unknown> {
  return { chunker: CHUNKER_VERSION, tokenizer: tokenizer.encoding, ...opts };
}

/** A text chunk is closed at a page boundary once it is at least this full (tighter page citations). */
const PAGE_BREAK_MIN_FILL = 0.5;
const MAX_HEADING_PATH_CHARS = 200;

interface Piece {
  text: string;
  /** Inserted before `text` unless the piece starts a chunk: "\n\n" between blocks, "" within one. */
  sep: string;
  tokens: number;
  page: number;
  heading: boolean;
}

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

const escapeCell = (cell: string) => cell.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
const renderRow = (cells: string[]) => `| ${cells.map(escapeCell).join(' | ')} |`;
const renderSeparator = (n: number) => `|${' --- |'.repeat(n)}`;

const render = (pieces: Piece[]) =>
  pieces
    .map((p, i) => (i === 0 ? p.text : p.sep + p.text))
    .join('')
    .trim();

/**
 * Structure-aware, token-based chunking of a normalized document.
 *
 * - Text is packed sentence by sentence up to `chunkSizeTokens`; consecutive chunks of the same
 *   section share about `chunkOverlapTokens` of trailing sentences. Oversized sentences are split
 *   between words, so no single piece can blow the budget.
 * - A heading always starts a new chunk (no overlap across sections), and every chunk records its
 *   exact heading path. A chunk is also closed at a page boundary once it is half full, so page
 *   ranges in citations stay tight.
 * - Tables are never mixed with text. A table that fits `tableMaxTokens` is one chunk; a larger
 *   one is split between rows with the header row repeated in every part, so each part can be read
 *   (and cited) on its own.
 *
 * Pure and deterministic: the same document and options always give the same chunks.
 */
export function chunkDocument(
  doc: ParsedDocument,
  tokenizer: Tokenizer,
  opts: ChunkingOptions,
): ChunkDraft[] {
  const out: ChunkDraft[] = [];
  for (const _ of chunkSteps(doc, tokenizer, opts, out));
  return out;
}

/** Longest stretch the async variant runs before yielding to the event loop. */
const YIELD_EVERY_MS = 50;

/**
 * Same result as `chunkDocument`, but yields to the event loop every ~50 ms and stops when
 * `signal` aborts. Chunking a large text file takes seconds of CPU; without yielding, the worker
 * could not renew its BullMQ job lock or honour the ingestion timeout meanwhile.
 */
export async function chunkDocumentAsync(
  doc: ParsedDocument,
  tokenizer: Tokenizer,
  opts: ChunkingOptions,
  signal?: AbortSignal,
): Promise<ChunkDraft[]> {
  const out: ChunkDraft[] = [];
  let sliceStart = performance.now();
  for (const _ of chunkSteps(doc, tokenizer, opts, out)) {
    if (performance.now() - sliceStart >= YIELD_EVERY_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
      sliceStart = performance.now();
    }
  }
  return out;
}

/** The chunking state machine; appends to `out` and yields after every block. */
function* chunkSteps(
  doc: ParsedDocument,
  tokenizer: Tokenizer,
  opts: ChunkingOptions,
  out: ChunkDraft[],
): Generator<void, void> {
  const size = opts.chunkSizeTokens;
  const maxPiece = Math.floor(size / 2);
  const path: (string | undefined)[] = [];

  let current: Piece[] = [];
  let currentTokens = 0;
  /** Leading pieces of `current` carried over from the previous chunk as overlap. */
  let overlapCount = 0;

  const headingPath = () => path.filter((h): h is string => !!h);

  const emit = (
    chunkType: ChunkDraft['chunkType'],
    content: string,
    pages: number[],
    extra: Partial<ChunkMetadata> = {},
  ) => {
    if (!content) return;
    out.push({
      chunkIndex: out.length,
      chunkType,
      content,
      tokenCount: tokenizer.count(content),
      pageStart: Math.min(...pages),
      pageEnd: Math.max(...pages),
      metadata: { headingPath: headingPath(), ...extra },
    });
  };

  const reset = (pieces: Piece[]) => {
    current = pieces;
    currentTokens = pieces.reduce((n, p) => n + p.tokens, 0);
    overlapCount = pieces.length;
  };

  /** Trailing body sentences of a chunk, up to the overlap budget. Never includes headings. */
  const overlapTail = (pieces: Piece[]) => {
    const tail: Piece[] = [];
    let tokens = 0;
    for (let i = pieces.length - 1; i >= 0; i--) {
      const p = pieces[i]!;
      if (p.heading || tokens + p.tokens > opts.chunkOverlapTokens) break;
      tail.unshift(p);
      tokens += p.tokens;
    }
    return tail;
  };

  /** Emits the open chunk if it has anything new, then starts the next one (with or without overlap). */
  const flush = (carryOverlap: boolean) => {
    const hasNew = current.length > overlapCount;
    if (hasNew)
      emit(
        'text',
        render(current),
        current.map((p) => p.page),
      );
    reset(hasNew && carryOverlap ? overlapTail(current) : []);
  };

  const add = (piece: Piece) => {
    if (currentTokens + piece.tokens > size) {
      if (current.length > overlapCount) flush(true);
      // Overlap is a nice-to-have: drop it (oldest first) rather than exceed the budget.
      while (current.length > 0 && currentTokens + piece.tokens > size) {
        currentTokens -= current.shift()!.tokens;
        overlapCount--;
      }
    }
    current.push(piece);
    currentTokens += piece.tokens;
  };

  /** Sentence-sized pieces of a block (lazily, so huge paragraphs can yield between sentences). */
  function* piecesOf(text: string, page: number, heading: boolean): Generator<Piece> {
    let sep = '\n\n';
    for (const { segment } of segmenter.segment(text)) {
      for (const part of splitToFit(segment, maxPiece, tokenizer)) {
        yield { text: part, sep, tokens: tokenizer.count(sep + part), page, heading };
        sep = '';
      }
    }
  }

  const headingsOnly = () => current.length > 0 && current.every((p) => p.heading);

  const addTable = (rows: string[][], page: number) => {
    // Headings directly above the table (e.g. "Table 3: Travel limits") become its caption.
    const caption = headingsOnly() ? current : [];
    if (caption.length) reset([]);
    else flush(false);

    const pages = [page, ...caption.map((p) => p.page)];
    const header = rows[0] ?? [];
    const headerText = [render(caption), renderRow(header), renderSeparator(header.length)]
      .filter(Boolean)
      .join('\n');
    const lines = rows.slice(1).map(renderRow);
    const whole = [headerText, ...lines].join('\n');
    const tableHeader = { tableHeader: header };

    if (tokenizer.count(whole) <= opts.tableMaxTokens) {
      emit('table', whole, pages, tableHeader);
      return;
    }

    // Split between rows. The header (with caption) is repeated in every part unless it is so
    // large that repeating it would leave too little room for rows.
    const headerTokens = tokenizer.count(headerText + '\n');
    const repeatHeader = headerTokens <= opts.tableMaxTokens / 2;
    const budget = repeatHeader ? opts.tableMaxTokens - headerTokens : opts.tableMaxTokens;
    const units: { text: string; tokens: number }[] = [];
    for (const line of repeatHeader ? lines : [...headerText.split('\n'), ...lines]) {
      // A single row larger than the budget is split mid-row; its text is never dropped.
      splitToFit(line, budget - 1, tokenizer).forEach((part, i) => {
        const text = (i === 0 ? '\n' : '') + part;
        units.push({ text, tokens: tokenizer.count(text) });
      });
    }

    const parts: string[] = [];
    let part = '';
    let partTokens = 0;
    for (const unit of units) {
      if (part && partTokens + unit.tokens > budget) {
        parts.push(part);
        part = '';
        partTokens = 0;
      }
      // A part that opens mid-row still needs its own line below the repeated header.
      part += part || unit.text.startsWith('\n') ? unit.text : '\n' + unit.text;
      partTokens += unit.tokens;
    }
    if (part) parts.push(part);

    parts.forEach((body, i) => {
      const content = ((repeatHeader ? headerText : '') + body).trim();
      emit('table', content, pages, { ...tableHeader, tablePart: { index: i + 1, count: parts.length } });
    });
  };

  for (const page of doc.pages) {
    for (const block of page.blocks) {
      if (block.type === 'heading') {
        // Consecutive headings stay together ("Chapter 2" + "2.1 Scope"); otherwise a heading
        // closes the previous section's chunk.
        if (!headingsOnly()) flush(false);
        path.length = block.level;
        path[block.level - 1] = block.text.slice(0, MAX_HEADING_PATH_CHARS);
        for (const piece of piecesOf(block.text, page.pageNumber, true)) add(piece);
      } else if (block.type === 'paragraph') {
        const lastPage = current.length ? current[current.length - 1]!.page : page.pageNumber;
        if (lastPage < page.pageNumber && !headingsOnly() && currentTokens >= size * PAGE_BREAK_MIN_FILL) {
          flush(false);
        }
        for (const piece of piecesOf(block.text, page.pageNumber, false)) {
          add(piece);
          yield;
        }
      } else {
        addTable(block.rows, page.pageNumber);
      }
      yield;
    }
  }
  flush(false);
}
