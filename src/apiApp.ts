import type { Express } from 'express';
import { createApp } from './app.js';
import type { Container } from './container.js';
import { translatePgError } from './infrastructure/db/pgErrors.js';
import { requireAuth } from './middleware/auth.js';
import { byEmail, byIp, byUser, createRateLimiter } from './middleware/rateLimit.js';
import { createSingleFileUpload, translateUploadError } from './middleware/upload.js';
import { AuthController } from './modules/auth/auth.controller.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { ChatController } from './modules/chat/chat.controller.js';
import { createChatRouter } from './modules/chat/chat.routes.js';
import { DocumentsController } from './modules/documents/documents.controller.js';
import { createDocumentsRouter } from './modules/documents/documents.routes.js';

const MINUTE = 60_000;

/** Builds the fully wired HTTP application from a container. Shared by server.ts and integration tests. */
export function buildApiApp(c: Container): Express {
  const { config, redis } = c;
  const auth = requireAuth(c.tokens);

  const globalLimiter = createRateLimiter(redis, {
    name: 'global',
    windowMs: MINUTE,
    limit: config.rateLimit.globalPerMin,
    key: byIp,
  });
  const authIpLimiter = createRateLimiter(redis, {
    name: 'auth-ip',
    windowMs: MINUTE,
    limit: config.rateLimit.authPerMin,
    key: byIp,
    message: 'Too many authentication attempts, please try again later',
  });
  const loginEmailLimiter = createRateLimiter(redis, {
    name: 'auth-email',
    windowMs: MINUTE,
    limit: config.rateLimit.authPerMin,
    key: byEmail,
    message: 'Too many login attempts for this account, please try again later',
  });

  const uploadLimiter = createRateLimiter(redis, {
    name: 'upload',
    windowMs: 60 * MINUTE,
    limit: config.rateLimit.uploadPerHour,
    key: byUser,
    message: 'Upload limit reached, please try again later',
  });

  const messageLimiter = createRateLimiter(redis, {
    name: 'chat',
    windowMs: MINUTE,
    limit: config.rateLimit.chatPerMin,
    key: byUser,
    message: 'Too many messages, please slow down',
  });

  return createApp({
    config,
    logger: c.logger,
    readinessChecks: {
      db: () => c.pool.query('SELECT 1'),
      redis: () => c.redis.ping(),
    },
    globalMiddleware: [globalLimiter],
    apiRouters: [
      {
        path: '/auth',
        router: createAuthRouter({
          controller: new AuthController(c.authService, config.auth.cookieSecure),
          requireAuth: auth,
          ipLimiter: authIpLimiter,
          emailLimiter: loginEmailLimiter,
        }),
      },
      {
        path: '/documents',
        router: createDocumentsRouter({
          controller: new DocumentsController(c.documentsService, c.deletionService),
          requireAuth: auth,
          upload: createSingleFileUpload({
            tmpDir: config.storage.uploadTmpDir,
            maxBytes: config.upload.maxBytes,
          }),
          uploadLimiter,
        }),
      },
      {
        path: '/conversations',
        router: createChatRouter({
          controller: new ChatController(c.chatService),
          requireAuth: auth,
          messageLimiter,
        }),
      },
    ],
    errorTranslators: [translatePgError, translateUploadError],
  });
}
