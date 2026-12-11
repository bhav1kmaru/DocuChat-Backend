import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { fileTypeFromFile } from 'file-type';
import { AppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';

export type SupportedMime = 'application/pdf' | 'text/plain' | 'text/markdown';

export interface ValidatedFile {
  mimeType: SupportedMime;
  ext: 'pdf' | 'txt' | 'md';
  /** Sanitized, display-only filename. Never used to build storage paths. */
  filename: string;
  sizeBytes: number;
  sha256: string;
}

const EXTENSIONS: Record<string, { ext: ValidatedFile['ext']; mime: SupportedMime }> = {
  pdf: { ext: 'pdf', mime: 'application/pdf' },
  txt: { ext: 'txt', mime: 'text/plain' },
  md: { ext: 'md', mime: 'text/markdown' },
  markdown: { ext: 'md', mime: 'text/markdown' },
};

const unsupported = (detail: string) =>
  new AppError(
    ErrorCode.UNSUPPORTED_FILE_TYPE,
    415,
    `Unsupported file: ${detail}. Allowed types: PDF, TXT, MD.`,
  );

/**
 * multer (busboy) decodes multipart filenames as latin1; browsers send UTF-8 bytes. Re-decode when
 * the result is valid UTF-8, otherwise keep the original.
 */
function fixFilenameEncoding(name: string): string {
  // Only a pure-latin1 string can be mis-decoded UTF-8; anything else is already correct Unicode.
  if (!/^[\u0000-\u00ff]*$/.test(name)) return name;
  const bytes = Buffer.from(name, 'latin1');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return name;
  }
}

// Control characters, zero-width characters and bidi overrides (e.g. "invoice\u202Efdp.exe").
const UNSAFE_FILENAME_CHARS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

export function sanitizeFilename(raw: string): string {
  const decoded = fixFilenameEncoding(raw);
  const base = decoded.split(/[\\/]/).pop() ?? '';
  let name = base.normalize('NFC').replace(UNSAFE_FILENAME_CHARS, '').trim();
  if (name === '.' || name === '..') name = '';
  if (name.length > 255) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
    name = name.slice(0, 255 - ext.length) + ext;
  }
  return name;
}

export function titleFromFilename(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const stem = (dot > 0 ? filename.slice(0, dot) : filename).trim();
  return stem.slice(0, 255) || 'Untitled document';
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Validates an uploaded temp file by content, not by the client-declared MIME type:
 *  - extension must be on the allowlist,
 *  - PDFs must carry a PDF signature,
 *  - text files must be valid UTF-8 with no NUL bytes and no recognizable binary signature.
 */
export async function validateUpload(input: { path: string; originalName: string }): Promise<ValidatedFile> {
  const filename = sanitizeFilename(input.originalName);
  const extRaw = filename.includes('.') ? filename.slice(filename.lastIndexOf('.') + 1).toLowerCase() : '';
  const type = EXTENSIONS[extRaw];
  if (!type) throw unsupported(extRaw ? `.${extRaw} files are not accepted` : 'missing file extension');

  const { size } = await fs.stat(input.path);
  if (size === 0) throw new AppError(ErrorCode.EMPTY_FILE, 422, 'The uploaded file is empty');

  const detected = await fileTypeFromFile(input.path);
  if (type.mime === 'application/pdf') {
    if (detected?.mime !== 'application/pdf') throw unsupported('file content is not a PDF');
  } else {
    if (detected) throw unsupported(`file content looks like ${detected.mime}, not text`);
    const bytes = await fs.readFile(input.path);
    if (bytes.includes(0)) throw unsupported('text file contains binary data');
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw unsupported('text files must be UTF-8 encoded');
    }
  }

  return {
    mimeType: type.mime,
    ext: type.ext,
    filename: filename || `document.${type.ext}`,
    sizeBytes: size,
    sha256: await sha256File(input.path),
  };
}
