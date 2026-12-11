import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import type { Redis } from '../infrastructure/redis/client.js';
import { AppError } from '../shared/errors/AppError.js';
import { ErrorCode } from '../shared/errors/errorCodes.js';
import { sha256Hex } from '../shared/utils/crypto.js';

export interface LimiterOptions {
  name: string;
  windowMs: number;
  limit: number;
  /** Returns the bucket key, or undefined to skip limiting this request. */
  key: (req: Request) => string | undefined;
  message?: string;
}

export const byIp = (req: Request) => ipKeyGenerator(req.ip ?? 'unknown');
export const byUser = (req: Request) => req.user?.id;
/** Keys on a hash of the submitted email so credential stuffing across IPs is still throttled per account. */
export const byEmail = (req: Request) => {
  const email: unknown = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' && email.length > 0 ? sha256Hex(email.trim().toLowerCase()) : undefined;
};

/**
 * Redis-backed limiter so limits hold across API instances. Fails open if Redis is unavailable
 * (availability over strictness), which the readiness probe surfaces separately.
 */
export function createRateLimiter(redis: Redis, opts: LimiterOptions, prefix = 'rl'): RequestHandler {
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    passOnStoreError: true,
    skip: (req) => opts.key(req) === undefined,
    keyGenerator: (req) => opts.key(req) ?? 'none',
    store: new RedisStore({
      prefix: `${prefix}:${opts.name}:`,
      sendCommand: (command: string, ...args: string[]) =>
        redis.call(command, ...args) as Promise<RedisReply>,
    }),
    handler: (_req, _res, next) => {
      next(new AppError(ErrorCode.RATE_LIMITED, 429, opts.message ?? 'Too many requests, please slow down'));
    },
  });
}
