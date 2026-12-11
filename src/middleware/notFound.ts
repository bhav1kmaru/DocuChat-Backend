import type { RequestHandler } from 'express';
import { AppError } from '../shared/errors/AppError.js';
import { ErrorCode } from '../shared/errors/errorCodes.js';

export const notFound: RequestHandler = (_req, _res, next) => {
  next(AppError.notFound(ErrorCode.NOT_FOUND, 'Route not found'));
};
