import type { Request, Response } from 'express';

export interface EventStream {
  send(event: string, data: unknown): void;
  /** Stops the heartbeat without ending the response (an error handler may still write to it). */
  stop(): void;
  end(): void;
}

export const wantsEventStream = (req: Request) => (req.get('accept') ?? '').includes('text/event-stream');

/**
 * Server-sent events over an authenticated POST (consumed with fetch + a streaming body, so the
 * bearer token stays in a header and never in a URL). A comment line every `heartbeatMs` keeps
 * proxies from closing an idle connection while the model is thinking.
 */
export function startEventStream(res: Response, heartbeatMs = 15_000): EventStream {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const writable = () => !res.writableEnded && !res.destroyed;
  const timer = setInterval(() => {
    if (writable()) res.write(': ping\n\n');
  }, heartbeatMs);
  timer.unref();

  return {
    send(event, data) {
      // JSON.stringify never emits raw newlines, so one data line is always a complete frame.
      if (writable()) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    stop() {
      clearInterval(timer);
    },
    end() {
      clearInterval(timer);
      if (writable()) res.end();
    },
  };
}
