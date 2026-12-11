import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-request (or per-job) context, propagated across awaits without threading it through every call. */
export interface RequestContext {
  requestId: string;
  userId?: string;
  jobId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function getContext(): RequestContext | undefined {
  return storage.getStore();
}
