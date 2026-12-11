import { Router, type RequestHandler } from 'express';
import type { DocumentsController } from './documents.controller.js';

export function createDocumentsRouter(deps: {
  controller: DocumentsController;
  requireAuth: RequestHandler;
  upload: RequestHandler;
  uploadLimiter: RequestHandler;
}): Router {
  const { controller: c, requireAuth, upload, uploadLimiter } = deps;
  const r = Router();
  // Auth runs before multer, so unauthenticated requests never write to disk.
  r.use(requireAuth);
  r.post('/', uploadLimiter, upload, c.upload);
  r.get('/', c.list);
  r.get('/:documentId', c.get);
  r.delete('/:documentId', c.remove);
  r.get('/:documentId/status', c.status);
  r.post('/:documentId/versions', uploadLimiter, upload, c.uploadVersion);
  r.get('/:documentId/versions', c.listVersions);
  r.get('/:documentId/versions/:versionId', c.getVersion);
  r.get('/:documentId/versions/:versionId/file', c.downloadVersion);
  return r;
}
