import type { DocumentView, VersionView } from './documents.types.js';

export const toVersionDto = (v: VersionView) => ({
  id: v.id,
  versionNumber: v.versionNumber,
  status: v.status,
  stage: v.stage,
  originalFilename: v.originalFilename,
  mimeType: v.mimeType,
  sizeBytes: v.sizeBytes,
  pageCount: v.pageCount,
  chunkCount: v.chunkCount,
  attemptCount: v.attemptCount,
  error: v.errorCode ? { code: v.errorCode, message: v.errorMessage } : null,
  createdAt: v.createdAt,
  processedAt: v.processedAt,
  activatedAt: v.activatedAt,
});

export const toDocumentDto = (d: DocumentView) => ({
  id: d.id,
  title: d.title,
  status: d.status,
  isUpdating: d.isUpdating,
  activeVersion: d.activeVersion ? toVersionDto(d.activeVersion) : null,
  latestVersion: toVersionDto(d.latestVersion),
  createdAt: d.createdAt,
  updatedAt: d.updatedAt,
});

export const toStatusDto = (d: DocumentView) => ({
  documentId: d.id,
  status: d.status,
  isUpdating: d.isUpdating,
  activeVersion: d.activeVersion
    ? { id: d.activeVersion.id, versionNumber: d.activeVersion.versionNumber }
    : null,
  latestVersion: {
    id: d.latestVersion.id,
    versionNumber: d.latestVersion.versionNumber,
    status: d.latestVersion.status,
    stage: d.latestVersion.stage,
    attemptCount: d.latestVersion.attemptCount,
    error: d.latestVersion.errorCode
      ? { code: d.latestVersion.errorCode, message: d.latestVersion.errorMessage }
      : null,
  },
});
