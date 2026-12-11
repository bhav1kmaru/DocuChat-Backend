import type { RequestHandler } from 'express';
import type { TokenService } from '../modules/auth/tokens.js';
import { getContext } from '../shared/context.js';
import { AppError } from '../shared/errors/AppError.js';

/**
 * Requires `Authorization: Bearer <access JWT>`. The authenticated user id comes exclusively from
 * the verified token — never from the body, query or path.
 */
export function requireAuth(tokens: TokenService): RequestHandler {
  return async (req, _res, next) => {
    const header = req.header('authorization');
    const match = header ? /^Bearer ([A-Za-z0-9._-]+)$/.exec(header) : null;
    if (!match) throw AppError.unauthenticated();
    const userId = await tokens.verifyAccessToken(match[1]!);
    req.user = { id: userId };
    const ctx = getContext();
    if (ctx) ctx.userId = userId;
    next();
  };
}
