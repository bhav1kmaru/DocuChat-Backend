/**
 * Runs `fn` with an AbortSignal that fires after `ms`. When the budget is exceeded the result is
 * always the `onTimeout()` error — even if `fn` reacts to the abort by rejecting with its own
 * error first, or ignores the signal entirely (its eventual result is then discarded).
 */
export async function withTimeout<T>(
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
  onTimeout: () => Error,
): Promise<T> {
  const controller = new AbortController();
  let timeoutError: Error | undefined;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timeoutError = onTimeout();
      reject(timeoutError);
      controller.abort(timeoutError);
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } catch (err) {
    throw timeoutError ?? err;
  } finally {
    clearTimeout(timer);
    timeout.catch(() => undefined); // never leave an unhandled rejection behind
  }
}
