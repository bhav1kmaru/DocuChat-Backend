import { z } from 'zod';
import { AppError } from '../errors/AppError.js';

/**
 * Opaque keyset cursor. The timestamp is kept as Postgres text so microsecond precision survives
 * the round trip (a JS Date would truncate to ms and break ordering at page boundaries).
 */
const CursorSchema = z.object({ t: z.string().min(1).max(64), i: z.uuid() });
export type Cursor = z.infer<typeof CursorSchema>;

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

export function decodeCursor(raw: string | undefined): Cursor | undefined {
  if (!raw) return undefined;
  try {
    return CursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
  } catch {
    throw AppError.badRequest('Invalid pagination cursor');
  }
}

export const PaginationQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(512).optional(),
});
