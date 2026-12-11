import type { z } from 'zod';

/**
 * Parse untrusted input with a zod schema. Throws ZodError (→ 400 via the error handler).
 * Used inside controllers so the parsed value is fully typed and controllers stay thin.
 */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  return schema.parse(input);
}
