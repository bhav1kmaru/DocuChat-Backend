import { z } from 'zod';

export const QueueName = {
  INGESTION: 'document-ingestion',
  MAINTENANCE: 'maintenance',
} as const;

/** Jobs carry identifiers only — never document content — so Redis never holds user data. */
export const IngestionJobSchema = z.object({
  versionId: z.uuid(),
  documentId: z.uuid(),
  userId: z.uuid(),
  requestId: z.string().max(64).optional(),
});
export type IngestionJob = z.infer<typeof IngestionJobSchema>;
