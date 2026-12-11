import { randomUUID } from 'node:crypto';

/** A minimal but structurally valid one-page PDF. `salt` makes the bytes (and sha256) unique. */
export function tinyPdf(salt: string = randomUUID()): Buffer {
  return Buffer.from(
    [
      '%PDF-1.4',
      `% ${salt}`,
      '1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj',
      '2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj',
      '3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]>> endobj',
      'trailer <</Root 1 0 R>>',
      '%%EOF',
      '',
    ].join('\n'),
    'latin1',
  );
}

/** A real 1x1 PNG: binary content that must never be accepted as a document. */
export const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** Windows executable header ("MZ"). */
export const EXE_BYTES = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(128, 0x90)]);
