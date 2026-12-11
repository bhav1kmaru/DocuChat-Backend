import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalStorageProvider } from '../../../src/infrastructure/storage/LocalStorageProvider.js';

let root: string;
let src: string;
let storage: LocalStorageProvider;

beforeAll(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'));
  root = path.join(base, 'root');
  src = path.join(base, 'source.txt');
  await fs.writeFile(src, 'payload');
  storage = new LocalStorageProvider(root);
});
afterAll(() => fs.rm(path.dirname(root), { recursive: true, force: true }));

describe('LocalStorageProvider', () => {
  it('stores, streams, checks and deletes an object, pruning empty folders', async () => {
    const key = 'users/u1/documents/d1/versions/v1/original.txt';
    await storage.putFile(key, src, 'text/plain');
    expect(await storage.exists(key)).toBe(true);
    expect(await text(await storage.getStream(key))).toBe('payload');
    await storage.delete(key);
    expect(await storage.exists(key)).toBe(false);
    await expect(fs.access(path.join(root, 'users'))).rejects.toThrow();
    await expect(fs.access(root)).resolves.toBeUndefined();
  });

  it('delete is idempotent', async () => {
    await expect(storage.delete('users/none/original.pdf')).resolves.toBeUndefined();
  });

  it.each([
    '../escape.txt',
    'users/../../escape',
    '/abs/path',
    'a//b',
    'trailing/',
    'bad key with spaces',
    '',
  ])('rejects unsafe key %j', async (key) => {
    await expect(storage.putFile(key, src, 'text/plain')).rejects.toThrow(/Invalid storage key|escapes root/);
  });

  it('fails getStream for a missing key before streaming', async () => {
    await expect(storage.getStream('users/missing/original.pdf')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
