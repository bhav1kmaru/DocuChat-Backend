import { Router, type RequestHandler } from 'express';
import type { AuthController } from './auth.controller.js';

export function createAuthRouter(deps: {
  controller: AuthController;
  requireAuth: RequestHandler;
  /** Applied to credential-bearing endpoints (per IP). */
  ipLimiter: RequestHandler;
  /** Applied to login (per submitted email). */
  emailLimiter: RequestHandler;
}): Router {
  const { controller: c, requireAuth, ipLimiter, emailLimiter } = deps;
  const r = Router();
  r.post('/register', ipLimiter, c.register);
  r.post('/login', ipLimiter, emailLimiter, c.login);
  r.post('/refresh', ipLimiter, c.refresh);
  r.post('/logout', c.logout);
  r.get('/me', requireAuth, c.me);
  return r;
}
