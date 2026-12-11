import OpenAI from 'openai';

/**
 * Provider-neutral classification of an upstream AI failure. Callers decide what to do from the
 * kind (retry an ingestion job, map to 502/503/504 for chat) without knowing SDK error classes.
 */
export type UpstreamErrorKind =
  /** 429: back off and retry. */
  | 'rate_limited'
  /** No response in time. */
  | 'timeout'
  /** Network failure or 5xx / 408 / 409: retry. */
  | 'unavailable'
  /** 401/403 or exhausted quota: configuration problem, retrying will not help. */
  | 'auth'
  /** 400/404/422: the request itself is invalid (bad input, unknown model). */
  | 'rejected';

const RETRYABLE: ReadonlySet<UpstreamErrorKind> = new Set(['rate_limited', 'timeout', 'unavailable']);

export class UpstreamError extends Error {
  constructor(
    readonly kind: UpstreamErrorKind,
    readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

/** Upstream messages can echo (partially masked) API keys; never let them reach logs verbatim. */
const redact = (message: string) => message.replace(/\bsk-[\w*-]+/g, 'sk-***');

/**
 * Converts OpenAI SDK errors into UpstreamError. Aborts (our own timeout/cancellation) and
 * non-SDK errors are returned unchanged so the caller's abort reason wins.
 */
export function toUpstreamError(err: unknown): unknown {
  if (!(err instanceof OpenAI.APIError) || err instanceof OpenAI.APIUserAbortError) return err;
  const message = redact(err.message);
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return new UpstreamError('timeout', undefined, message);
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return new UpstreamError('unavailable', undefined, message);
  }
  // `instanceof` on the SDK's generic error class widens `status` to `any`.
  const status = err.status as number | undefined;
  const quotaExhausted = err.type === 'insufficient_quota' || QUOTA_CODES.has(err.code ?? '');
  return new UpstreamError(kindForStatus(status, quotaExhausted), status, message);
}

/**
 * Out of credits / quota is ALSO a 429, but waiting will not fix it. OpenAI reports it with
 * type "insufficient_quota" and codes that have varied ("insufficient_quota",
 * "credit_balance_exhausted"), so both fields are checked.
 */
const QUOTA_CODES: ReadonlySet<string> = new Set(['insufficient_quota', 'credit_balance_exhausted']);

function kindForStatus(status: number | undefined, quotaExhausted: boolean): UpstreamErrorKind {
  if (status === 429) return quotaExhausted ? 'auth' : 'rate_limited';
  if (status === 401 || status === 403) return 'auth';
  if (status === 400 || status === 404 || status === 422) return 'rejected';
  return 'unavailable';
}
