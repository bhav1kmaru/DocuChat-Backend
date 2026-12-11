import { pino, type Logger, type LoggerOptions } from 'pino';
import { getContext } from './context.js';

export type { Logger };

/**
 * Paths that must never reach log output. Document content, prompts and answers are additionally
 * never passed to the logger in the first place (only ids, counts and timings are logged).
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apiKey',
  '*.jwtSecret',
];

export function createLogger(opts: { level: string; pretty: boolean; name?: string }): Logger {
  const options: LoggerOptions = {
    level: opts.level,
    base: { service: opts.name ?? 'docuchat' },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    // Every log line automatically carries the request/job correlation ids.
    mixin() {
      const ctx = getContext();
      if (!ctx) return {};
      return { requestId: ctx.requestId, userId: ctx.userId, jobId: ctx.jobId };
    },
  };
  if (opts.pretty) {
    options.transport = {
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l' },
    };
  }
  return pino(options);
}
