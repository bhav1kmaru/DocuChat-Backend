import { Queue, Worker } from 'bullmq';
import { QueueName } from '../../infrastructure/queue/jobTypes.js';
import type { Redis } from '../../infrastructure/redis/client.js';
import { runWithContext } from '../../shared/context.js';
import type { Logger } from '../../shared/logger.js';
import type { Reconciler } from './reconciler.js';

/**
 * Schedules the reconciler as a repeatable BullMQ job (a single schedule shared by all worker
 * replicas, so it runs once per interval cluster-wide) and processes it.
 */
export async function startMaintenance(deps: {
  queueConnection: Redis;
  workerConnection: Redis;
  reconciler: Reconciler;
  logger: Logger;
  intervalMs: number;
}): Promise<{ close(): Promise<void> }> {
  const queue = new Queue(QueueName.MAINTENANCE, { connection: deps.queueConnection });
  await queue.upsertJobScheduler(
    'reconcile',
    { every: deps.intervalMs },
    { name: 'reconcile', opts: { removeOnComplete: 100, removeOnFail: 100 } },
  );
  const worker = new Worker(
    QueueName.MAINTENANCE,
    (job) =>
      runWithContext({ requestId: `maintenance-${job.id ?? 'run'}`, jobId: job.id }, () =>
        deps.reconciler.run(),
      ),
    { connection: deps.workerConnection, concurrency: 1 },
  );
  worker.on('error', (err) =>
    deps.logger.error({ err: { message: err.message } }, 'maintenance worker error'),
  );
  // Run once at boot so recovery doesn't wait a full interval after a crash/redeploy.
  await queue.add('reconcile', {}, { removeOnComplete: 100, removeOnFail: 100 });
  return {
    async close() {
      await worker.close();
      await queue.close();
    },
  };
}
