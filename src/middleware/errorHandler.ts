import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, isAppError } from '../shared/errors/AppError.js';
import { ErrorCode } from '../shared/errors/errorCodes.js';
import type { Logger } from '../shared/logger.js';

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown; requestId?: string };
}

/** Hook so modules can translate infrastructure errors (pg, multer, OpenAI) into AppErrors. */
export type ErrorTranslator = (err: unknown) => AppError | undefined;

interface BodyParserError {
  type?: string;
  status?: number;
}

function translateBuiltIn(err: unknown): AppError | undefined {
  if (isAppError(err)) return err;
  if (err instanceof ZodError) {
    return new AppError(ErrorCode.VALIDATION_ERROR, 400, 'Request validation failed', {
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code })),
    });
  }
  const bp = err as BodyParserError;
  if (bp && typeof bp === 'object' && typeof bp.type === 'string') {
    if (bp.type === 'entity.parse.failed')
      return new AppError(ErrorCode.INVALID_JSON, 400, 'Malformed JSON body');
    if (bp.type === 'entity.too.large')
      return new AppError(ErrorCode.PAYLOAD_TOO_LARGE, 413, 'Request body too large');
  }
  return undefined;
}

export function createErrorHandler(logger: Logger, translators: ErrorTranslator[] = []): ErrorRequestHandler {
  return (err, req, res, _next) => {
    let appErr = translateBuiltIn(err);
    for (const t of translators) {
      if (appErr) break;
      appErr = t(err);
    }
    const status = appErr?.status ?? 500;

    if (status >= 500) {
      logger.error({ err, status, method: req.method, path: req.path }, 'request failed');
    } else {
      logger.warn({ code: appErr?.code, status, method: req.method, path: req.path }, 'request rejected');
    }

    const body: ErrorBody = {
      error: {
        code: appErr?.code ?? ErrorCode.INTERNAL_ERROR,
        // AppError messages are authored to be client-safe. Unknown errors never leak their message
        // (it could contain SQL, file paths or upstream details).
        message: appErr?.message ?? 'An unexpected error occurred',
        ...(appErr?.details !== undefined ? { details: appErr.details } : {}),
        requestId: typeof req.id === 'string' ? req.id : undefined,
      },
    };

    // Streaming responses (SSE) have already sent headers: emit a terminal error event instead.
    if (res.headersSent) {
      if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify(body.error)}\n\n`);
        res.end();
      }
      return;
    }
    if (status === 429 && !res.getHeader('Retry-After')) res.setHeader('Retry-After', '60');
    res.status(status).json(body);
  };
}
