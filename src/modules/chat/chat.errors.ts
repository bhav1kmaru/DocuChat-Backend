import { UpstreamError } from '../../infrastructure/openai/errors.js';
import { AppError, isAppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';

export const llmTimeout = () =>
  new AppError(ErrorCode.LLM_TIMEOUT, 504, 'The AI service took too long to respond. Please try again.');

/**
 * Client-safe error for a failed generation. Upstream details (status codes, provider messages)
 * stay in `cause`, which is logged but never sent to the client.
 */
export function toChatError(err: unknown): AppError {
  if (isAppError(err)) return err;
  if (err instanceof UpstreamError) {
    if (err.kind === 'rate_limited') {
      return new AppError(
        ErrorCode.LLM_RATE_LIMITED,
        503,
        'The AI service is busy. Please try again shortly.',
        {
          cause: err,
        },
      );
    }
    if (err.kind === 'timeout') return llmTimeout();
    return new AppError(
      ErrorCode.LLM_UPSTREAM_ERROR,
      502,
      'The AI service is unavailable right now. Please try again later.',
      { cause: err },
    );
  }
  return new AppError(ErrorCode.INTERNAL_ERROR, 500, 'An unexpected error occurred', { cause: err });
}
