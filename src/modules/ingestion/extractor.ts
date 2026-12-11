import { buffer } from 'node:stream/consumers';
import type { StorageProvider } from '../../infrastructure/storage/StorageProvider.js';
import { IngestionErrorCode, PermanentIngestionError } from './errors.js';
import { countTextChars, normalizePages } from './normalize.js';
import { parseDocument } from './parsers/index.js';
import type { ParsedDocument } from './parsers/types.js';

export interface ExtractorOptions {
  maxPdfPages: number;
  minExtractedChars: number;
  pdfParseTimeoutMs: number;
  pdfParseMaxMemoryMb: number;
}

/** Stage 3–4 of the pipeline: load the stored original, parse it, normalize it, sanity-check it. */
export class DocumentExtractor {
  constructor(
    private readonly storage: StorageProvider,
    private readonly opts: ExtractorOptions,
  ) {}

  async extract(
    input: { storageKey: string; mimeType: string },
    signal?: AbortSignal,
  ): Promise<ParsedDocument> {
    let data: Buffer;
    try {
      data = await buffer(await this.storage.getStream(input.storageKey));
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') {
        throw new PermanentIngestionError(IngestionErrorCode.FILE_MISSING);
      }
      throw err; // transient storage failure → retried
    }

    const parsed = await parseDocument(new Uint8Array(data), input.mimeType, {
      maxPages: this.opts.maxPdfPages,
      timeoutMs: this.opts.pdfParseTimeoutMs,
      maxMemoryMb: this.opts.pdfParseMaxMemoryMb,
      signal,
    });
    const pages = normalizePages(parsed.pages);
    if (countTextChars(pages) < this.opts.minExtractedChars) {
      throw new PermanentIngestionError(IngestionErrorCode.NO_EXTRACTABLE_TEXT);
    }
    return { ...parsed, pages };
  }
}
