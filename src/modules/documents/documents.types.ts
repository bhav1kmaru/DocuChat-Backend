export type VersionStatus = 'pending' | 'processing' | 'ready' | 'failed' | 'superseded';
export type DocumentStatus = 'processing' | 'ready' | 'failed';

/** Public view of a version. Internal fields (storage key, hash) are deliberately absent. */
export interface VersionView {
  id: string;
  versionNumber: number;
  status: VersionStatus;
  stage: string | null;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  pageCount: number | null;
  chunkCount: number | null;
  attemptCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  processedAt: string | null;
  activatedAt: string | null;
}

export interface DocumentView {
  id: string;
  title: string;
  status: DocumentStatus;
  isUpdating: boolean;
  activeVersion: VersionView | null;
  latestVersion: VersionView;
  createdAt: string;
  updatedAt: string;
  /** Internal: keyset pagination position. */
  cursorTs: string;
}
