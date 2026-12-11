// PDF text extraction, run inside a worker thread with memory limits and a hard timeout so a
// malicious or pathological PDF can never exhaust or hang the ingestion worker process.
// Plain JavaScript on purpose: it runs unchanged under tsx, vitest and the compiled build.
import { parentPort, workerData } from 'node:worker_threads';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const { data, maxPages } = workerData;

function classify(err) {
  if (err && err.name === 'PasswordException') return 'PASSWORD_PROTECTED';
  return 'CORRUPT_FILE'; // InvalidPDFException, FormatError, UnknownErrorException, …
}

const failure = (err) => ({
  ok: false,
  code: classify(err),
  detail: String(err && err.message).slice(0, 200),
});

async function run() {
  const task = getDocument({
    data,
    isEvalSupported: false, // never evaluate code from the document
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > maxPages) {
      return { ok: false, code: 'TOO_MANY_PAGES', detail: `${pdf.numPages} pages` };
    }
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const items = [];
      for (const it of content.items) {
        if (typeof it.str !== 'string' || it.str.trim() === '' || !it.transform) continue;
        const [a, b, c, d, e, f] = it.transform;
        const size = Math.hypot(c, d) || Math.abs(it.height) || Math.hypot(a, b);
        if (!(size > 0)) continue;
        items.push({ str: it.str, x: e, y: f, w: it.width, h: size });
      }
      pages.push({ pageNumber: n, items });
      page.cleanup();
    }
    return { ok: true, pageCount: pdf.numPages, pages };
  } catch (err) {
    return failure(err);
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

parentPort.postMessage(await run());
