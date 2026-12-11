import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  sanitizeFilename,
  titleFromFilename,
  validateUpload,
} from '../../../src/modules/documents/fileValidation.js';
import { EXE_BYTES, PNG_BYTES, tinyPdf } from '../../helpers/fixtures.js';

let dir: string;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-'));
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

async function check(bytes: Buffer, originalName: string) {
  const p = path.join(dir, `${Math.random()}.bin`);
  await fs.writeFile(p, bytes);
  return validateUpload({ path: p, originalName });
}

describe('sanitizeFilename', () => {
  it.each([
    ['../../etc/passwd.pdf', 'passwd.pdf'],
    ['C:\\Users\\me\\report.pdf', 'report.pdf'],
    ['invoice\u202Efdp.exe', 'invoicefdp.exe'],
    ['  spaced name.txt  ', 'spaced name.txt'],
    ['ctrl\u0000\u0007char.md', 'ctrlchar.md'],
    ['..', ''],
  ])('%j → %j', (input, expected) => {
    expect(sanitizeFilename(input)).toBe(expected);
  });

  it('re-decodes UTF-8 filenames that multer read as latin1', () => {
    const latin1 = Buffer.from('résumé.pdf', 'utf8').toString('latin1');
    expect(sanitizeFilename(latin1)).toBe('résumé.pdf');
  });

  it('truncates long names but keeps the extension', () => {
    const out = sanitizeFilename(`${'a'.repeat(400)}.pdf`);
    expect(out.length).toBe(255);
    expect(out.endsWith('.pdf')).toBe(true);
  });

  it('derives titles from filenames', () => {
    expect(titleFromFilename('Annual Report 2025.pdf')).toBe('Annual Report 2025');
    expect(titleFromFilename('.pdf')).toBe('.pdf');
    expect(titleFromFilename('')).toBe('Untitled document');
  });
});

describe('validateUpload', () => {
  it('accepts a real PDF and reports size and sha256', async () => {
    const bytes = tinyPdf('x');
    const v = await check(bytes, 'Report.PDF');
    expect(v).toMatchObject({
      mimeType: 'application/pdf',
      ext: 'pdf',
      filename: 'Report.PDF',
      sizeBytes: bytes.length,
    });
    expect(v.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts UTF-8 text and markdown', async () => {
    expect((await check(Buffer.from('héllo wörld'), 'notes.txt')).mimeType).toBe('text/plain');
    expect((await check(Buffer.from('# Title\n\nBody'), 'readme.markdown')).ext).toBe('md');
  });

  it.each([
    [EXE_BYTES, 'malware.pdf', /not a PDF/],
    [PNG_BYTES, 'image.txt', /looks like image\/png/],
    [Buffer.from('text\0with nul'), 'notes.txt', /binary data/],
    [Buffer.from([0xff, 0xfe, 0x41, 0x00, 0xc3]), 'latin.txt', /binary data|UTF-8/],
    [Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'latin1.txt', /UTF-8/],
    [tinyPdf(), 'report.docx', /\.docx files are not accepted/],
    [tinyPdf(), 'no-extension', /missing file extension/],
  ])('rejects %#', async (bytes, name, message) => {
    await expect(check(bytes, name)).rejects.toMatchObject({
      status: 415,
      message: expect.stringMatching(message),
    });
  });

  it('rejects empty files with 422', async () => {
    await expect(check(Buffer.alloc(0), 'empty.pdf')).rejects.toMatchObject({
      status: 422,
      code: 'EMPTY_FILE',
    });
  });
});
