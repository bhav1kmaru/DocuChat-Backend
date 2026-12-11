import { z } from 'zod';
import { PaginationQuery } from '../../shared/http/pagination.js';

export const DocumentParams = z.object({ documentId: z.uuid() });
export const VersionParams = z.object({ documentId: z.uuid(), versionId: z.uuid() });

export const ListDocumentsQuery = PaginationQuery.extend({
  status: z.enum(['processing', 'ready', 'failed']).optional(),
});

export const UploadFields = z.object({
  title: z.string().trim().min(1).max(255).optional(),
});
