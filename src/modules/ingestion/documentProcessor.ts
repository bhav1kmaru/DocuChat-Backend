import type { ClaimedVersion } from '../documents/versionState.repository.js';
import { chunkDocumentAsync, chunkingConfig, type ChunkingOptions } from './chunking/chunker.js';
import type { Tokenizer } from './chunking/tokenizer.js';
import { EMBEDDING_INPUT_VERSION, type Embedder } from './embedder.js';
import { IngestionErrorCode, PermanentIngestionError } from './errors.js';
import type { DocumentExtractor } from './extractor.js';
import type { ProcessContext, ProcessedVersion, VersionProcessor } from './processor.js';

export interface DocumentProcessorOptions extends ChunkingOptions {
  maxChunksPerVersion: number;
}

/**
 * The real ingestion work for one version: extract → normalize → chunk → embed. Pure computation
 * plus calls to storage and the embedding API; it never writes to the database (the pipeline
 * commits the result and activates the version in one transaction).
 */
export class DocumentProcessor implements VersionProcessor {
  constructor(
    private readonly extractor: DocumentExtractor,
    private readonly tokenizer: Tokenizer,
    private readonly embedder: Embedder,
    private readonly opts: DocumentProcessorOptions,
  ) {}

  async process(version: ClaimedVersion, ctx: ProcessContext): Promise<ProcessedVersion> {
    // Stage 'extracting' is set when the version is claimed.
    const doc = await this.extractor.extract(
      { storageKey: version.storageKey, mimeType: version.mimeType },
      ctx.signal,
    );

    await ctx.setStage('chunking');
    const { maxChunksPerVersion, ...chunking } = this.opts;
    const drafts = await chunkDocumentAsync(doc, this.tokenizer, chunking, ctx.signal);
    if (drafts.length === 0) throw new PermanentIngestionError(IngestionErrorCode.NO_EXTRACTABLE_TEXT);
    if (drafts.length > maxChunksPerVersion) {
      throw new PermanentIngestionError(
        IngestionErrorCode.DOCUMENT_TOO_COMPLEX,
        `${drafts.length} chunks exceeds the limit of ${maxChunksPerVersion}`,
      );
    }

    await ctx.setStage('embedding');
    const embedded = await this.embedder.embedChunks(drafts, { title: version.documentTitle }, ctx.signal);

    return {
      chunks: embedded.chunks,
      pageCount: doc.pageCount,
      embeddingModel: this.embedder.model,
      embeddingDimensions: this.embedder.dimensions,
      embeddingTokens: embedded.tokens,
      parserVersion: doc.parserVersion,
      processingConfig: {
        ...chunkingConfig(chunking, this.tokenizer),
        embeddingInput: EMBEDDING_INPUT_VERSION,
      },
    };
  }
}
