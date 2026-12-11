import type { Pool } from 'pg';
import { isPgError, PgCode } from '../../infrastructure/db/pgErrors.js';
import type { IngestionJob } from '../../infrastructure/queue/jobTypes.js';
import type { Logger } from '../../shared/logger.js';
import { withTimeout } from '../../shared/utils/timeout.js';
import type { VersionActivationService } from '../documents/versionActivation.service.js';
import { VersionStateRepository } from '../documents/versionState.repository.js';
import {
  IngestionErrorCode,
  IngestionTimeoutError,
  PermanentIngestionError,
  USER_MESSAGES,
} from './errors.js';
import type { VersionProcessor } from './processor.js';

export type PipelineOutcome = 'activated' | 'superseded' | 'skipped' | 'failed';

/**
 * Orchestrates one ingestion attempt for one version:
 *   claim (→ processing) → process (extract/chunk/embed, time-boxed) → commit + activate (one tx)
 *
 * Failure semantics:
 *  - PermanentIngestionError → version failed immediately; returns 'failed' (no retry).
 *  - transient error, attempts left → rethrown so the queue retries with backoff.
 *  - transient error, final attempt → version failed (PROCESSING_FAILED / PROCESSING_TIMEOUT); rethrown
 *    so the job lands in the queue's failed set (dead-letter).
 *  - document deleted mid-flight → 'skipped' (nothing to do; deletion already cleaned up).
 * In every case the document's currently active version is left untouched.
 */
export class IngestionPipeline {
  private readonly state: VersionStateRepository;

  constructor(
    pool: Pool,
    private readonly processor: VersionProcessor,
    private readonly activation: VersionActivationService,
    private readonly logger: Logger,
    private readonly opts: { timeoutMs: number },
  ) {
    this.state = new VersionStateRepository(pool);
  }

  async run(job: IngestionJob, attempt: { isFinal: boolean }): Promise<PipelineOutcome> {
    const version = await this.state.claim(job.versionId, job.userId);
    if (!version) {
      this.logger.info(
        { versionId: job.versionId },
        'ingestion skipped: version missing or already finished',
      );
      return 'skipped';
    }
    const started = Date.now();
    this.logger.info({ versionId: version.id, attempt: version.attempt }, 'ingestion started');

    try {
      const processed = await withTimeout(
        this.opts.timeoutMs,
        (signal) =>
          this.processor.process(version, { signal, setStage: (s) => this.state.setStage(version.id, s) }),
        () => new IngestionTimeoutError(this.opts.timeoutMs),
      );
      await this.state.setStage(version.id, 'committing');
      const result = await this.activation.commitAndActivate({
        versionId: version.id,
        documentId: version.documentId,
        userId: version.userId,
        ...processed,
      });
      this.logger.info(
        { versionId: version.id, outcome: result.outcome, durationMs: Date.now() - started },
        'ingestion finished',
      );
      return result.outcome === 'stale' ? 'skipped' : result.outcome;
    } catch (err) {
      if (isPgError(err, PgCode.FOREIGN_KEY_VIOLATION)) {
        this.logger.info({ versionId: version.id }, 'ingestion skipped: document deleted during processing');
        return 'skipped';
      }
      if (err instanceof PermanentIngestionError) {
        await this.state.markFailed(version.id, err.code, USER_MESSAGES[err.code]);
        this.logger.warn(
          { versionId: version.id, code: err.code, detail: err.message },
          'ingestion failed permanently',
        );
        return 'failed';
      }
      const errInfo = { name: (err as Error).name, message: (err as Error).message };
      if (attempt.isFinal) {
        const code =
          err instanceof IngestionTimeoutError
            ? IngestionErrorCode.PROCESSING_TIMEOUT
            : IngestionErrorCode.PROCESSING_FAILED;
        await this.state.markFailed(version.id, code, USER_MESSAGES[code]);
        this.logger.error(
          { versionId: version.id, code, err: errInfo },
          'ingestion failed after final attempt',
        );
      } else {
        this.logger.warn({ versionId: version.id, err: errInfo }, 'ingestion attempt failed; will retry');
      }
      throw err;
    }
  }
}
