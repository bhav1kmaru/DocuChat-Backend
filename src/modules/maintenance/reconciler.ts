import type { Pool } from 'pg';
import type { IngestionQueue } from '../../infrastructure/queue/ingestionQueue.js';
import type { Logger } from '../../shared/logger.js';
import { VersionStateRepository } from '../documents/versionState.repository.js';
import { IngestionErrorCode, USER_MESSAGES } from '../ingestion/errors.js';
import type { StorageCleanup } from './storageCleanup.js';

export interface ReconcilerOptions {
  /** Pending versions older than this are (re-)enqueued — covers enqueue failures after upload. */
  pendingReenqueueAfterMs: number;
  /** A processing attempt older than this with no live job is considered dead. */
  processingStaleAfterMs: number;
  /** Absolute cap: older than this is failed even if a job claims to be alive. */
  processingHardLimitMs: number;
  /** Assistant messages stuck in 'streaming' (server crash mid-answer) older than this are failed. */
  streamingStaleAfterMs: number;
}

export interface ReconcileReport {
  reenqueued: number;
  timedOut: number;
  staleStreams: number;
  filesDeleted: number;
  filesFailed: number;
}

const LIVE_STATES = new Set(['active', 'waiting', 'delayed', 'prioritized', 'waiting-children']);

/**
 * Self-healing sweep, run periodically by the maintenance worker. Every step is idempotent, so
 * overlapping runs or a run racing a live worker cannot corrupt state.
 */
export class Reconciler {
  private readonly versions: VersionStateRepository;

  constructor(
    private readonly pool: Pool,
    private readonly queue: IngestionQueue,
    private readonly cleanup: StorageCleanup,
    private readonly logger: Logger,
    private readonly opts: ReconcilerOptions,
  ) {
    this.versions = new VersionStateRepository(pool);
  }

  async run(): Promise<ReconcileReport> {
    const report: ReconcileReport = {
      reenqueued: 0,
      timedOut: 0,
      staleStreams: 0,
      filesDeleted: 0,
      filesFailed: 0,
    };

    for (const job of await this.versions.findPendingOlderThan(this.opts.pendingReenqueueAfterMs)) {
      try {
        await this.queue.ensureEnqueued(job);
        report.reenqueued++;
      } catch (err) {
        this.logger.warn(
          { versionId: job.versionId, err: { message: (err as Error).message } },
          're-enqueue failed',
        );
      }
    }

    const hardLimited = new Set(
      (await this.versions.findProcessingStartedBefore(this.opts.processingHardLimitMs)).map(
        (v) => v.versionId,
      ),
    );
    for (const v of await this.versions.findProcessingStartedBefore(this.opts.processingStaleAfterMs)) {
      const state = await this.queue.getState(v.versionId).catch(() => 'unknown' as const);
      const alive = state !== undefined && LIVE_STATES.has(state);
      if (alive && !hardLimited.has(v.versionId)) continue;
      const code = IngestionErrorCode.PROCESSING_TIMEOUT;
      if (await this.versions.markFailed(v.versionId, code, USER_MESSAGES[code])) {
        report.timedOut++;
        this.logger.warn(
          { versionId: v.versionId, jobState: state ?? 'missing' },
          'stuck version marked failed',
        );
        await this.queue.remove(v.versionId).catch(() => undefined);
      }
    }

    const streams = await this.pool.query(
      `UPDATE messages SET status = 'failed', error_code = 'STREAM_INTERRUPTED', completed_at = now()
        WHERE status = 'streaming' AND created_at < now() - ($1::int * interval '1 millisecond')`,
      [this.opts.streamingStaleAfterMs],
    );
    report.staleStreams = streams.rowCount ?? 0;

    const files = await this.cleanup.drain();
    report.filesDeleted = files.deleted;
    report.filesFailed = files.failed;

    if (Object.values(report).some((n) => n > 0)) this.logger.info({ report }, 'reconcile run');
    return report;
  }
}
