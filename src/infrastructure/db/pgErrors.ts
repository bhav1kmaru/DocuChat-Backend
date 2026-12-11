import { DatabaseError } from 'pg';
import { AppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';

export const PgCode = {
  UNIQUE_VIOLATION: '23505',
  FOREIGN_KEY_VIOLATION: '23503',
  INVALID_TEXT_REPRESENTATION: '22P02',
  QUERY_CANCELED: '57014',
} as const;

/**
 * Business rules enforced by the database (partial unique indexes etc.) surface as constraint
 * violations; this maps the known ones to their API errors by constraint name.
 */
const UNIQUE_CONSTRAINT_ERRORS: Record<string, () => AppError> = {
  document_versions_one_inflight_uq: () =>
    AppError.conflict(
      ErrorCode.VERSION_IN_PROGRESS,
      'Another version of this document is still processing. Try again once it finishes.',
    ),
  messages_one_streaming_uq: () =>
    AppError.conflict(
      ErrorCode.GENERATION_IN_PROGRESS,
      'An answer is already being generated in this conversation.',
    ),
  users_email_key: () =>
    AppError.conflict(ErrorCode.EMAIL_TAKEN, 'An account with this email already exists'),
};

export function isPgError(err: unknown, code?: string): err is DatabaseError {
  return err instanceof DatabaseError && (code === undefined || err.code === code);
}

export function isUniqueViolation(err: unknown, constraint?: string): err is DatabaseError {
  return (
    isPgError(err, PgCode.UNIQUE_VIOLATION) && (constraint === undefined || err.constraint === constraint)
  );
}

export function translatePgError(err: unknown): AppError | undefined {
  if (err instanceof DatabaseError) {
    if (err.code === PgCode.UNIQUE_VIOLATION) {
      const known = err.constraint ? UNIQUE_CONSTRAINT_ERRORS[err.constraint] : undefined;
      return known ? known() : AppError.conflict(ErrorCode.CONFLICT, 'Resource conflict');
    }
    if (err.code === PgCode.INVALID_TEXT_REPRESENTATION) {
      return AppError.badRequest('Invalid identifier or value format');
    }
    if (err.code === PgCode.QUERY_CANCELED) {
      return AppError.unavailable('The database took too long to respond', err);
    }
    return undefined; // FK violations etc. indicate bugs → 500
  }
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND') {
    return AppError.unavailable('A backing service is unavailable', err);
  }
  return undefined;
}
