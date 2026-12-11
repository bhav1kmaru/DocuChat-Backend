import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Pool } from 'pg';
import { withTransaction } from '../../infrastructure/db/tx.js';
import type { IngestionQueue } from '../../infrastructure/queue/ingestionQueue.js';
import { versionStorageKey, type StorageProvider } from '../../infrastructure/storage/StorageProvider.js';
import { getContext } from '../../shared/context.js';
import { AppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';
import { decodeCursor, encodeCursor } from '../../shared/http/pagination.js';
import type { Logger } from '../../shared/logger.js';
import { DocumentRepository } from './document.repository.js';
import type { DocumentStatus, DocumentView, VersionView } from './documents.types.js';
import { titleFromFilename, validateUpload, type ValidatedFile } from './fileValidation.js';

export interface UploadedFile {
  /** Path of the multer temp file. The caller deletes it afterwards. */
  path: string;
  originalName: string;
}

const documentNotFound = () => AppError.notFound(ErrorCode.DOCUMENT_NOT_FOUND, 'Document not found');
const versionNotFound = () => AppError.notFound(ErrorCode.VERSION_NOT_FOUND, 'Version not found');

export class DocumentsService {
  private readonly repo: DocumentRepository;

  constructor(
    private readonly pool: Pool,
    private readonly storage: StorageProvider,
    private readonly queue: IngestionQueue,
    private readonly logger: Logger,
  ) {
    this.repo = new DocumentRepository(pool);
  }

  /** Creates a document with version 1 (pending) and queues it for ingestion. */
  async createDocument(userId: string, file: UploadedFile, title?: string) {
    const validated = await validateUpload(file);
    const documentId = randomUUID();
    const versionId = randomUUID();
    const storageKey = versionStorageKey(userId, documentId, versionId, validated.ext);

    await this.persistWithFile(storageKey, file.path, validated, async (tx) => {
      const repo = new DocumentRepository(tx);
      await repo.insertDocument({
        id: documentId,
        userId,
        title: title ?? titleFromFilename(validated.filename),
      });
      await repo.insertVersion(
        this.newVersion(validated, { versionId, documentId, userId, storageKey, number: 1 }),
      );
    });

    this.logger.info({ documentId, versionId, sizeBytes: validated.sizeBytes }, 'document uploaded');
    await this.enqueue({ versionId, documentId, userId });
    return this.getDocumentOrThrow(userId, documentId);
  }

  /**
   * Adds a new version. The currently active version stays retrievable until the new one is
   * fully ingested and atomically activated by the worker.
   */
  async createVersion(userId: string, documentId: string, file: UploadedFile) {
    const validated = await validateUpload(file);
    const versionId = randomUUID();
    const storageKey = versionStorageKey(userId, documentId, versionId, validated.ext);

    await this.persistWithFile(storageKey, file.path, validated, async (tx) => {
      const repo = new DocumentRepository(tx);
      const doc = await repo.lockForUser(userId, documentId);
      if (!doc) throw documentNotFound();
      if (doc.activeVersionId && (await repo.versionSha(doc.activeVersionId)) === validated.sha256) {
        throw AppError.conflict(
          ErrorCode.DUPLICATE_CONTENT,
          'This file is identical to the current version of the document',
        );
      }
      const number = await repo.incrementLatestVersion(documentId);
      // Raises document_versions_one_inflight_uq (→ 409 VERSION_IN_PROGRESS) if a version is in flight.
      await repo.insertVersion(
        this.newVersion(validated, { versionId, documentId, userId, storageKey, number }),
      );
    });

    this.logger.info({ documentId, versionId }, 'document version uploaded');
    await this.enqueue({ versionId, documentId, userId });
    const document = await this.getDocumentOrThrow(userId, documentId);
    const version = await this.repo.findVersion(userId, documentId, versionId);
    return { document, version: version! };
  }

  async list(userId: string, opts: { limit: number; cursor?: string; status?: DocumentStatus }) {
    const rows = await this.repo.list(userId, {
      limit: opts.limit + 1,
      cursor: decodeCursor(opts.cursor),
      status: opts.status,
    });
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > opts.limit && last ? encodeCursor({ t: last.cursorTs, i: last.id }) : null;
    return { items: page, nextCursor };
  }

  async getDocumentOrThrow(userId: string, documentId: string): Promise<DocumentView> {
    const doc = await this.repo.findForUser(userId, documentId);
    if (!doc) throw documentNotFound();
    return doc;
  }

  async getWithVersions(userId: string, documentId: string) {
    const document = await this.getDocumentOrThrow(userId, documentId);
    const versions = await this.repo.listVersions(userId, documentId);
    return { document, versions };
  }

  async listVersions(userId: string, documentId: string): Promise<VersionView[]> {
    await this.getDocumentOrThrow(userId, documentId);
    return this.repo.listVersions(userId, documentId);
  }

  async getVersion(userId: string, documentId: string, versionId: string): Promise<VersionView> {
    const v = await this.repo.findVersion(userId, documentId, versionId);
    if (!v) throw versionNotFound();
    const { storageKey: _internal, ...view } = v;
    return view;
  }

  async openVersionFile(
    userId: string,
    documentId: string,
    versionId: string,
  ): Promise<{ stream: Readable; filename: string; mimeType: string; sizeBytes: number }> {
    const v = await this.repo.findVersion(userId, documentId, versionId);
    if (!v || v.status === 'superseded' || !(await this.storage.exists(v.storageKey)))
      throw versionNotFound();
    return {
      stream: await this.storage.getStream(v.storageKey),
      filename: v.originalFilename,
      mimeType: v.mimeType,
      sizeBytes: v.sizeBytes,
    };
  }

  private newVersion(
    f: ValidatedFile,
    ids: { versionId: string; documentId: string; userId: string; storageKey: string; number: number },
  ) {
    return {
      id: ids.versionId,
      documentId: ids.documentId,
      userId: ids.userId,
      versionNumber: ids.number,
      storageKey: ids.storageKey,
      originalFilename: f.filename,
      mimeType: f.mimeType,
      sizeBytes: f.sizeBytes,
      sha256: f.sha256,
    };
  }

  /**
   * Inserts rows and stores the file inside one transaction: rows first (so business-rule
   * violations fail fast), then the file, then COMMIT. If anything fails after the file was
   * written, the file is removed so no orphan remains.
   */
  private async persistWithFile(
    storageKey: string,
    tempPath: string,
    file: ValidatedFile,
    writeRows: Parameters<typeof withTransaction>[1],
  ): Promise<void> {
    let stored = false;
    try {
      await withTransaction(this.pool, async (tx) => {
        await writeRows(tx);
        await this.storage.putFile(storageKey, tempPath, file.mimeType);
        stored = true;
      });
    } catch (err) {
      if (stored) {
        await this.storage
          .delete(storageKey)
          .catch((e: unknown) =>
            this.logger.error({ err: e, storageKey }, 'failed to remove file after aborted upload'),
          );
      }
      throw err;
    }
  }

  /**
   * Enqueue failures do not fail the upload: the version stays `pending` and the maintenance
   * reconciler re-enqueues it (job ids are version ids, so duplicates are impossible).
   */
  private async enqueue(job: { versionId: string; documentId: string; userId: string }): Promise<void> {
    try {
      await this.queue.enqueue({ ...job, requestId: getContext()?.requestId });
    } catch (err) {
      this.logger.warn(
        { err: { message: (err as Error).message }, versionId: job.versionId },
        'enqueue failed; reconciler will retry',
      );
    }
  }
}
