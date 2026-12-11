import fs from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { AppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';
import { parse } from '../../shared/http/validate.js';
import type { DeletionService } from './deletion.service.js';
import { toDocumentDto, toStatusDto, toVersionDto } from './documents.mapper.js';
import { DocumentParams, ListDocumentsQuery, UploadFields, VersionParams } from './documents.schemas.js';
import type { DocumentsService, UploadedFile } from './documents.service.js';

/** Always removes the multer temp file, whatever happens in the handler. */
async function withUploadedFile<T>(req: Request, fn: (file: UploadedFile) => Promise<T>): Promise<T> {
  const file = req.file;
  if (!file) throw new AppError(ErrorCode.FILE_REQUIRED, 400, 'A file is required in the "file" field');
  try {
    return await fn({ path: file.path, originalName: file.originalname });
  } finally {
    await fs.rm(file.path, { force: true });
  }
}

export class DocumentsController {
  constructor(
    private readonly docs: DocumentsService,
    private readonly deletion: DeletionService,
  ) {}

  upload = async (req: Request, res: Response) => {
    const result = await withUploadedFile(req, (file) => {
      const fields = parse(UploadFields, req.body ?? {});
      return this.docs.createDocument(req.user!.id, file, fields.title);
    });
    res.status(202).json({ document: toDocumentDto(result), version: toVersionDto(result.latestVersion) });
  };

  uploadVersion = async (req: Request, res: Response) => {
    const { documentId } = parse(DocumentParams, req.params);
    const { document, version } = await withUploadedFile(req, (file) =>
      this.docs.createVersion(req.user!.id, documentId, file),
    );
    res.status(202).json({ document: toDocumentDto(document), version: toVersionDto(version) });
  };

  list = async (req: Request, res: Response) => {
    const q = parse(ListDocumentsQuery, req.query);
    const { items, nextCursor } = await this.docs.list(req.user!.id, q);
    res.json({ items: items.map(toDocumentDto), nextCursor });
  };

  get = async (req: Request, res: Response) => {
    const { documentId } = parse(DocumentParams, req.params);
    const { document, versions } = await this.docs.getWithVersions(req.user!.id, documentId);
    res.json({ document: toDocumentDto(document), versions: versions.map(toVersionDto) });
  };

  status = async (req: Request, res: Response) => {
    const { documentId } = parse(DocumentParams, req.params);
    const doc = await this.docs.getDocumentOrThrow(req.user!.id, documentId);
    res.setHeader('Cache-Control', 'no-store');
    res.json(toStatusDto(doc));
  };

  listVersions = async (req: Request, res: Response) => {
    const { documentId } = parse(DocumentParams, req.params);
    const versions = await this.docs.listVersions(req.user!.id, documentId);
    res.json({ items: versions.map(toVersionDto) });
  };

  getVersion = async (req: Request, res: Response) => {
    const { documentId, versionId } = parse(VersionParams, req.params);
    res.json({ version: toVersionDto(await this.docs.getVersion(req.user!.id, documentId, versionId)) });
  };

  downloadVersion = async (req: Request, res: Response) => {
    const { documentId, versionId } = parse(VersionParams, req.params);
    const file = await this.docs.openVersionFile(req.user!.id, documentId, versionId);
    // Never rendered inline by the browser: uploaded files are untrusted.
    res.attachment(file.filename);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Length', String(file.sizeBytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    await pipeline(file.stream, res);
  };

  remove = async (req: Request, res: Response) => {
    const { documentId } = parse(DocumentParams, req.params);
    await this.deletion.deleteDocument(req.user!.id, documentId);
    res.status(204).end();
  };
}
