import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { runWithContext } from '../shared/context.js';

const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Accepts a well-formed inbound X-Request-Id (e.g. from a load balancer) or generates one, echoes it
 * in the response, and binds it to AsyncLocalStorage so every log line for this request carries it.
 */
export const requestId: RequestHandler = (req, res, next) => {
  const inbound = req.header('x-request-id');
  const id = inbound && SAFE_ID.test(inbound) ? inbound : randomUUID();
  req.id = id;
  res.setHeader('X-Request-Id', id);
  runWithContext({ requestId: id }, next);
};
