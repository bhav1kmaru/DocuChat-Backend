import type { ChunkInput } from '../documents/versionActivation.service.js';
import type { ClaimedVersion, ProcessingStage } from '../documents/versionState.repository.js';
import { IngestionErrorCode, PermanentIngestionError } from './errors.js';

export interface ProcessedVersion {
  chunks: ChunkInput[];
  pageCount: number;
  embeddingModel: string;
  embeddingDimensions: number;
  embeddingTokens: number;
  parserVersion: string;
  processingConfig: Record<string, unknown>;
}

export interface ProcessContext {
  signal: AbortSignal;
  setStage(stage: ProcessingStage): Promise<void>;
}

/**
 * Turns a stored file into embedded chunks: extract → normalize → chunk → embed.
 * Implementations throw PermanentIngestionError for bad input and anything else for transient
 * failures. They must not write to the database — committing is the pipeline's job.
 */
export interface VersionProcessor {
  process(version: ClaimedVersion, ctx: ProcessContext): Promise<ProcessedVersion>;
}

/** Placeholder until the extraction/chunking/embedding stages (M5–M7) are wired in. */
export class UnavailableProcessor implements VersionProcessor {
  process(): Promise<ProcessedVersion> {
    return Promise.reject(new PermanentIngestionError(IngestionErrorCode.NOT_IMPLEMENTED));
  }
}
