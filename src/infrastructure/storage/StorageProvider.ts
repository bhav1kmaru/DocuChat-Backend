import type { Readable } from 'node:stream';

/**
 * Object storage abstraction. Keys are server-generated (never derived from user input), e.g.
 * `users/{userId}/documents/{documentId}/versions/{versionId}/original.pdf`.
 * The local implementation is used in development; an S3 implementation can drop in unchanged.
 */
export interface StorageProvider {
  /** Stores the contents of a local file under `key`, atomically (readers never see partial objects). */
  putFile(key: string, localPath: string, contentType: string): Promise<void>;
  getStream(key: string): Promise<Readable>;
  exists(key: string): Promise<boolean>;
  /** Idempotent: deleting a missing key succeeds. */
  delete(key: string): Promise<void>;
}

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,511}$/;

export function assertValidKey(key: string): void {
  if (!KEY_PATTERN.test(key) || key.includes('..') || key.includes('//') || key.endsWith('/')) {
    throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
  }
}

export function versionStorageKey(
  userId: string,
  documentId: string,
  versionId: string,
  ext: string,
): string {
  return `users/${userId}/documents/${documentId}/versions/${versionId}/original.${ext}`;
}
