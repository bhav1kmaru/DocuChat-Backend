import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { RequestHandler } from 'express';
import multer from 'multer';
import { AppError } from '../shared/errors/AppError.js';
import { ErrorCode } from '../shared/errors/errorCodes.js';

/**
 * Streams a single multipart file (field `file`) to a private temp directory under a random name.
 * Limits are enforced while streaming, so oversized uploads are cut off early. The original
 * filename is never used on disk.
 */
export function createSingleFileUpload(opts: { tmpDir: string; maxBytes: number }): RequestHandler {
  mkdirSync(opts.tmpDir, { recursive: true });
  return multer({
    storage: multer.diskStorage({
      destination: opts.tmpDir,
      filename: (_req, _file, cb) => cb(null, `${randomUUID()}.upload`),
    }),
    limits: { fileSize: opts.maxBytes, files: 1, fields: 5, fieldSize: 1024, parts: 6 },
  }).single('file');
}

const BUSBOY_MESSAGES = new Set([
  'Unexpected end of form',
  'Malformed part header',
  'Multipart: Boundary not found',
]);

export function translateUploadError(err: unknown): AppError | undefined {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return new AppError(ErrorCode.FILE_TOO_LARGE, 413, 'File exceeds the maximum upload size');
    }
    if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
      return AppError.badRequest('Upload exactly one file in the "file" field');
    }
    return AppError.badRequest('Malformed multipart upload');
  }
  if (err instanceof Error && BUSBOY_MESSAGES.has(err.message)) {
    return AppError.badRequest('Malformed multipart upload');
  }
  return undefined;
}
