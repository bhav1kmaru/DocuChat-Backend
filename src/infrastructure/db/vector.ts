import { toSql } from 'pgvector';

export const EMBEDDING_DIMENSIONS = 1536;

/** Serializes an embedding for a `$n::vector` parameter, rejecting wrong sizes or non-finite values. */
export function toVectorParam(embedding: readonly number[]): string {
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(`Embedding has ${embedding.length} dimensions, expected ${EMBEDDING_DIMENSIONS}`);
  }
  for (const v of embedding) {
    if (!Number.isFinite(v)) throw new Error('Embedding contains a non-finite value');
  }
  return toSql(embedding as number[]) as string;
}
