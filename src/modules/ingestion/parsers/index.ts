import { IngestionErrorCode, PermanentIngestionError } from '../errors.js';
import { parsePdf } from './pdf/pdfParser.js';
import type { PdfExtractOptions } from './pdf/pdfExtractor.js';
import { parseMarkdown, parsePlainText } from './text/textParser.js';
import type { ParsedDocument } from './types.js';

/** Dispatches on the MIME type recorded at upload (which was verified from file content). */
export function parseDocument(
  data: Uint8Array,
  mimeType: string,
  pdf: PdfExtractOptions,
): Promise<ParsedDocument> {
  switch (mimeType) {
    case 'application/pdf':
      return parsePdf(data, pdf);
    case 'text/plain':
      return Promise.resolve(parsePlainText(data));
    case 'text/markdown':
      return Promise.resolve(parseMarkdown(data));
    default:
      return Promise.reject(new PermanentIngestionError(IngestionErrorCode.UNSUPPORTED_FILE_TYPE, mimeType));
  }
}
