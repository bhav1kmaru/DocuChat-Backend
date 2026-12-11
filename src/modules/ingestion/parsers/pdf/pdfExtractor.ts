import { Worker } from 'node:worker_threads';
import { IngestionErrorCode, PermanentIngestionError } from '../../errors.js';
import type { RawPage } from '../types.js';

export interface PdfExtractOptions {
  maxPages: number;
  timeoutMs: number;
  maxMemoryMb: number;
  signal?: AbortSignal;
}

type WorkerResult =
  | { ok: true; pageCount: number; pages: RawPage[] }
  | { ok: false; code: keyof typeof IngestionErrorCode; detail?: string };

const WORKER_URL = new URL('./extractWorker.mjs', import.meta.url);

/**
 * Extracts positioned text per page in an isolated worker thread. The thread is terminated on
 * timeout, on abort, or when it exceeds its heap limit — the caller always gets a classified error.
 */
export function extractPdfText(
  data: Uint8Array,
  opts: PdfExtractOptions,
): Promise<{ pageCount: number; pages: RawPage[] }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error('aborted'));
      return;
    }
    const worker = new Worker(WORKER_URL, {
      workerData: { data, maxPages: opts.maxPages },
      resourceLimits: {
        maxOldGenerationSizeMb: opts.maxMemoryMb,
        maxYoungGenerationSizeMb: 64,
        stackSizeMb: 8,
      },
      stdout: true,
      stderr: true,
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      fn();
    };
    const tooComplex = (detail: string) =>
      new PermanentIngestionError(IngestionErrorCode.DOCUMENT_TOO_COMPLEX, detail);
    const timer = setTimeout(
      () => finish(() => reject(tooComplex(`PDF parsing exceeded ${opts.timeoutMs}ms`))),
      opts.timeoutMs,
    );
    const onAbort = () =>
      finish(() => reject(opts.signal!.reason instanceof Error ? opts.signal!.reason : new Error('aborted')));
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    worker.once('message', (msg: WorkerResult) =>
      finish(() => {
        if (msg.ok) resolve({ pageCount: msg.pageCount, pages: msg.pages });
        else reject(new PermanentIngestionError(IngestionErrorCode[msg.code], msg.detail));
      }),
    );
    worker.once('error', (err: Error & { code?: string }) =>
      finish(() =>
        reject(
          err.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? tooComplex('PDF parsing exceeded the memory limit')
            : new PermanentIngestionError(IngestionErrorCode.CORRUPT_FILE, err.message.slice(0, 200)),
        ),
      ),
    );
    worker.once('exit', (code) =>
      finish(() =>
        reject(new PermanentIngestionError(IngestionErrorCode.CORRUPT_FILE, `parser exited (${code})`)),
      ),
    );
  });
}
