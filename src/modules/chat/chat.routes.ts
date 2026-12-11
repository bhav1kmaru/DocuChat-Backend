import { Router, type RequestHandler } from 'express';
import type { ChatController } from './chat.controller.js';

export function createChatRouter(deps: {
  controller: ChatController;
  requireAuth: RequestHandler;
  messageLimiter: RequestHandler;
}): Router {
  const { controller: c, requireAuth, messageLimiter } = deps;
  const r = Router();
  r.use(requireAuth);
  r.post('/', c.create);
  r.get('/', c.list);
  r.get('/:conversationId', c.get);
  r.delete('/:conversationId', c.remove);
  r.get('/:conversationId/messages', c.listMessages);
  r.post('/:conversationId/messages', messageLimiter, c.send);
  return r;
}
