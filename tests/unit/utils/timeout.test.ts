import { describe, expect, it } from 'vitest';
import { withTimeout } from '../../../src/shared/utils/timeout.js';

const timeoutErr = () => new Error('TIMEOUT');

describe('withTimeout', () => {
  it('returns the result when fast enough', async () => {
    await expect(withTimeout(100, async () => 'ok', timeoutErr)).resolves.toBe('ok');
  });

  it('propagates the function error when it fails before the deadline', async () => {
    await expect(withTimeout(100, () => Promise.reject(new Error('boom')), timeoutErr)).rejects.toThrow(
      'boom',
    );
  });

  it('rejects with the timeout error when the function ignores the signal', async () => {
    await expect(withTimeout(20, () => new Promise(() => undefined), timeoutErr)).rejects.toThrow('TIMEOUT');
  });

  it('reports the timeout even if the function rejects in reaction to the abort', async () => {
    let aborted = false;
    const run = withTimeout(
      20,
      (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted by signal'));
          }),
        ),
      timeoutErr,
    );
    await expect(run).rejects.toThrow('TIMEOUT');
    expect(aborted).toBe(true);
  });
});
