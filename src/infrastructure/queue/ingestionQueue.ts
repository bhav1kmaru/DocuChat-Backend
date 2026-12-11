import { Queue, type JobState } from 'bullmq';
import type { Redis } from '../redis/client.js';
import { QueueName, type IngestionJob } from './jobTypes.js';

/** Producer-side view of the ingestion queue, as used by the documents module. */
export interface IngestionQueue {
  /** Idempotent: the job id is the version id, so re-enqueueing a version is a no-op. */
  enqueue(job: IngestionJob): Promise<void>;
  /**
   * Makes sure a runnable job exists for the version. A finished job with the same id would make
   * `add` a silent no-op, so it is removed first. Used by the reconciler.
   */
  ensureEnqueued(job: IngestionJob): Promise<void>;
  /** Current queue state of the version's job, or undefined if no job exists. */
  getState(versionId: string): Promise<JobState | 'unknown' | undefined>;
  /** Best effort removal of a waiting/delayed job (e.g. when its document is deleted). */
  remove(versionId: string): Promise<void>;
  close(): Promise<void>;
}

export function createIngestionQueue(
  connection: Redis,
  opts: { attempts: number; backoffMs?: number },
): IngestionQueue {
  const queue = new Queue<IngestionJob>(QueueName.INGESTION, {
    connection,
    defaultJobOptions: {
      attempts: opts.attempts,
      backoff: { type: 'exponential', delay: opts.backoffMs ?? 10_000 },
      removeOnComplete: { age: 24 * 3600, count: 1000 },
      removeOnFail: { count: 1000 }, // retained failed jobs act as the dead-letter queue
    },
  });
  return {
    async enqueue(job) {
      await queue.add('ingest', job, { jobId: job.versionId });
    },
    async ensureEnqueued(job) {
      const existing = await queue.getJob(job.versionId);
      if (existing) {
        const state = await existing.getState();
        if (state !== 'completed' && state !== 'failed') return; // already runnable
        await existing.remove();
      }
      await queue.add('ingest', job, { jobId: job.versionId });
    },
    async getState(versionId) {
      const existing = await queue.getJob(versionId);
      return existing ? existing.getState() : undefined;
    },
    async remove(versionId) {
      await queue.remove(versionId);
    },
    close: () => queue.close(),
  };
}
