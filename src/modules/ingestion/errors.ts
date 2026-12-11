/**
 * Error taxonomy for ingestion. The class decides retry behaviour; the code and message are what
 * the user sees on the version's status (messages are authored here, never raw exception text).
 */
export const IngestionErrorCode = {
  UNSUPPORTED_FILE_TYPE: 'UNSUPPORTED_FILE_TYPE',
  PASSWORD_PROTECTED: 'PASSWORD_PROTECTED',
  CORRUPT_FILE: 'CORRUPT_FILE',
  NO_EXTRACTABLE_TEXT: 'NO_EXTRACTABLE_TEXT',
  TOO_MANY_PAGES: 'TOO_MANY_PAGES',
  DOCUMENT_TOO_COMPLEX: 'DOCUMENT_TOO_COMPLEX',
  FILE_MISSING: 'FILE_MISSING',
  PROCESSING_FAILED: 'PROCESSING_FAILED',
  PROCESSING_TIMEOUT: 'PROCESSING_TIMEOUT',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
} as const;
export type IngestionErrorCode = (typeof IngestionErrorCode)[keyof typeof IngestionErrorCode];

export const USER_MESSAGES: Record<IngestionErrorCode, string> = {
  UNSUPPORTED_FILE_TYPE: 'This file type is not supported.',
  PASSWORD_PROTECTED: 'This PDF is password-protected. Remove the password and upload it again.',
  CORRUPT_FILE: 'The file appears to be damaged and could not be read.',
  NO_EXTRACTABLE_TEXT: 'No selectable text was found. Scanned or image-only documents are not supported yet.',
  TOO_MANY_PAGES: 'This document has more pages than the supported maximum.',
  DOCUMENT_TOO_COMPLEX: 'This document is too large or complex to process.',
  FILE_MISSING: 'The uploaded file could not be found. Please upload it again.',
  PROCESSING_FAILED: "We couldn't process this document. Please try uploading it again.",
  PROCESSING_TIMEOUT: 'Processing took too long and was stopped. Please try again.',
  NOT_IMPLEMENTED: 'Document processing is not available yet.',
};

/** Retrying cannot help (bad input). Fails the version immediately, without further attempts. */
export class PermanentIngestionError extends Error {
  constructor(
    readonly code: IngestionErrorCode,
    detail?: string,
  ) {
    super(detail ?? USER_MESSAGES[code]);
    this.name = 'PermanentIngestionError';
  }
}

/** The attempt exceeded its time budget. Retried; reported as PROCESSING_TIMEOUT on the last attempt. */
export class IngestionTimeoutError extends Error {
  constructor(ms: number) {
    super(`ingestion attempt exceeded ${ms}ms`);
    this.name = 'IngestionTimeoutError';
  }
}
