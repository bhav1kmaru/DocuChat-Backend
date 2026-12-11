/** Structure-preserving output of every parser; input to normalization and chunking. */
export type Block =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'paragraph'; text: string }
  /** rows[0] is the header row. Every row has the same number of cells. */
  | { type: 'table'; rows: string[][] };

export interface ParsedPage {
  /** 1-based physical page number, as shown in citations. */
  pageNumber: number;
  blocks: Block[];
}

export interface ParsedDocument {
  pageCount: number;
  pages: ParsedPage[];
  parserVersion: string;
}

/** Raw positioned text from the PDF extraction thread (PDF user-space units, y grows upwards). */
export interface RawTextItem {
  str: string;
  x: number;
  y: number;
  w: number;
  /** Font size. */
  h: number;
}

export interface RawPage {
  pageNumber: number;
  items: RawTextItem[];
}
