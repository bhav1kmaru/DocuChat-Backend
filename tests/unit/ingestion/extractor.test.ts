import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalStorageProvider } from '../../../src/infrastructure/storage/LocalStorageProvider.js';
import { DocumentExtractor } from '../../../src/modules/ingestion/extractor.js';
import { buildPdf } from '../../helpers/pdfFactory.js';

let dir: string;
let storage: LocalStorageProvider;
let extractor: DocumentExtractor;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'extract-'));
  storage = new LocalStorageProvider(path.join(dir, 'store'));
  extractor = new DocumentExtractor(storage, {
    maxPdfPages: 50,
    minExtractedChars: 20,
    pdfParseTimeoutMs: 20_000,
    pdfParseMaxMemoryMb: 256,
  });
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

async function store(key: string, bytes: Uint8Array) {
  const src = path.join(dir, `${Math.random()}.bin`);
  await fs.writeFile(src, bytes);
  await storage.putFile(key, src, 'application/octet-stream');
}

describe('DocumentExtractor', () => {
  it('parses and normalizes a stored PDF', async () => {
    await store(
      'users/u/doc/a.pdf',
      await buildPdf([(p) => void p.lines(['Policy   overview:  efficient handling of claims.'], 72, 80)]),
    );
    const doc = await extractor.extract({ storageKey: 'users/u/doc/a.pdf', mimeType: 'application/pdf' });
    expect(doc.pages[0]!.blocks).toEqual([
      { type: 'paragraph', text: 'Policy overview: efficient handling of claims.' },
    ]);
    expect(doc.parserVersion).toMatch(/^pdfjs/);
  });

  it('parses markdown', async () => {
    await store(
      'users/u/doc/b.md',
      new TextEncoder().encode('# Leave policy\n\nEmployees get 25 days of annual leave.'),
    );
    const doc = await extractor.extract({ storageKey: 'users/u/doc/b.md', mimeType: 'text/markdown' });
    expect(doc.pages[0]!.blocks[0]).toEqual({ type: 'heading', level: 1, text: 'Leave policy' });
  });

  it('fails permanently when a PDF has no text layer (scanned/image-only)', async () => {
    await store('users/u/doc/c.pdf', await buildPdf([() => undefined, () => undefined]));
    await expect(
      extractor.extract({ storageKey: 'users/u/doc/c.pdf', mimeType: 'application/pdf' }),
    ).rejects.toMatchObject({ name: 'PermanentIngestionError', code: 'NO_EXTRACTABLE_TEXT' });
  });

  it('fails permanently when the stored file is missing', async () => {
    await expect(
      extractor.extract({ storageKey: 'users/u/doc/missing.pdf', mimeType: 'application/pdf' }),
    ).rejects.toMatchObject({ code: 'FILE_MISSING' });
  });

  it('rejects unsupported MIME types', async () => {
    await store('users/u/doc/d.bin', new Uint8Array([1, 2, 3]));
    await expect(
      extractor.extract({ storageKey: 'users/u/doc/d.bin', mimeType: 'application/zip' }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE_TYPE' });
  });
});
