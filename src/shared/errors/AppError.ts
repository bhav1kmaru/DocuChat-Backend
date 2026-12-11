import { ErrorCode } from './errorCodes.js';

export interface AppErrorOptions {
  details?: unknown;
  cause?: unknown;
}

/**
 * The only error type services should throw for expected failures. The message is client-safe;
 * anything sensitive belongs in `cause`, which is logged but never serialized to the client.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, status: number, message: string, opts: AppErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = opts.details;
  }

  static badRequest(message: string, details?: unknown) {
    return new AppError(ErrorCode.VALIDATION_ERROR, 400, message, { details });
  }
  static unauthenticated(message = 'Authentication required') {
    return new AppError(ErrorCode.UNAUTHENTICATED, 401, message);
  }
  /** Also used for resources owned by other users, so existence never leaks. */
  static notFound(code: ErrorCode = ErrorCode.NOT_FOUND, message = 'Resource not found') {
    return new AppError(code, 404, message);
  }
  static conflict(code: ErrorCode, message: string) {
    return new AppError(code, 409, message);
  }
  static unavailable(message = 'Service temporarily unavailable', cause?: unknown) {
    return new AppError(ErrorCode.SERVICE_UNAVAILABLE, 503, message, { cause });
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
