import { UnrecoverableError, Worker } from 'bullmq';
import { IngestionJobSchema, QueueName, type IngestionJob } from '../../infrastructure/queue/jobTypes.js';
import type { Redis } from '../../infrastructure/redis/client.js';
import { runWithContext } from '../../shared/context.js';
import type { Logger } from '../../shared/logger.js';
import type { IngestionPipeline, PipelineOutcome } from './ingestion.pipeline.js';

/**
 * BullMQ adapter: validates the payload, derives whether this is the final attempt, binds the
 * correlation context, and delegates to the pipeline. `connection` must be dedicated to this
 * worker (BullMQ uses blocking Redis commands).
 */
export function createIngestionWorker(deps: {
  connection: Redis;
  pipeline: IngestionPipeline;
  logger: Logger;
  concurrency: number;
  lockDurationMs?: number;
}): Worker<IngestionJob, PipelineOutcome> {
  const worker = new Worker<IngestionJob, PipelineOutcome>(
    QueueName.INGESTION,
    async (job) => {
      const parsed = IngestionJobSchema.safeParse(job.data);
      if (!parsed.success) throw new UnrecoverableError('invalid ingestion job payload');
      const data = parsed.data;
      const isFinal = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      return runWithContext(
        { requestId: data.requestId ?? `job-${job.id ?? 'unknown'}`, jobId: job.id, userId: data.userId },
        () => deps.pipeline.run(data, { isFinal }),
      );
    },
    {
      connection: deps.connection,
      concurrency: deps.concurrency,
      lockDuration: deps.lockDurationMs ?? 60_000,
      maxStalledCount: 2,
    },
  );
  worker.on('failed', (job, err) => {
    deps.logger.warn(
      { jobId: job?.id, attemptsMade: job?.attemptsMade, err: { name: err.name, message: err.message } },
      'ingestion job attempt failed',
    );
  });
  worker.on('error', (err) => deps.logger.error({ err: { message: err.message } }, 'ingestion worker error'));
  return worker;
}
