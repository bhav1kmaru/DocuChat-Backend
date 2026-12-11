import type { ParsedDocument, ParsedPage } from '../types.js';
import { buildLines, computeFontStats, layoutPage } from './layout.js';
import { extractPdfText, type PdfExtractOptions } from './pdfExtractor.js';

export const PDF_PARSER_VERSION = 'pdfjs-6/layout-1';

export async function parsePdf(data: Uint8Array, opts: PdfExtractOptions): Promise<ParsedDocument> {
  const { pageCount, pages: raw } = await extractPdfText(data, opts);
  const linesPerPage = raw.map((p) => ({ pageNumber: p.pageNumber, lines: buildLines(p.items) }));
  const stats = computeFontStats(linesPerPage.flatMap((p) => p.lines));
  const pages: ParsedPage[] = linesPerPage.map((p) => ({
    pageNumber: p.pageNumber,
    blocks: layoutPage(p.lines, stats),
  }));
  return { pageCount, pages, parserVersion: PDF_PARSER_VERSION };
}
