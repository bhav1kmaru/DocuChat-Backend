import type { Pool } from 'pg';
import { withTransaction } from '../../infrastructure/db/tx.js';
import { toVectorParam } from '../../infrastructure/db/vector.js';
import type { ChunkHit, TextHit } from './rag.types.js';

interface ChunkRow {
  id: string;
  document_id: string;
  version_id: string;
  version_number: number;
  title: string;
  chunk_index: number;
  chunk_type: 'text' | 'table';
  content: string;
  page_start: number;
  page_end: number;
  metadata: { headingPath?: string[] };
  similarity: number;
}

/*
 * Every search applies the same three guards, in SQL, before anything reaches the model:
 *  - tenant:   c.user_id = $1 AND d.user_id = $1 (the user id always comes from the verified token)
 *  - currency: chunks must belong to the document's ACTIVE version, and that version must be 'ready'
 *              (superseded / processing / failed versions are never searchable)
 *  - scope:    optional list of document ids, already checked for ownership by the service
 */
const CHUNK_COLUMNS = `c.id, c.document_id, c.version_id, v.version_number, d.title, c.chunk_index, c.chunk_type,
       c.content, c.page_start, c.page_end, c.metadata`;
const GUARDED_FROM = `document_chunks c
  JOIN documents d         ON d.id = c.document_id AND d.active_version_id = c.version_id AND d.user_id = $1
  JOIN document_versions v ON v.id = c.version_id AND v.status = 'ready'
 WHERE c.user_id = $1
   AND ($3::uuid[] IS NULL OR c.document_id = ANY($3::uuid[]))`;

/** Approximate kNN (HNSW). The outer ORDER BY restores exact order after a relaxed-order scan. */
const VECTOR_SEARCH_SQL = `
SELECT * FROM (
  SELECT ${CHUNK_COLUMNS}, 1 - (c.embedding <=> $2::vector) AS similarity
    FROM ${GUARDED_FROM}
   ORDER BY c.embedding <=> $2::vector
   LIMIT $4
) hits
ORDER BY similarity DESC, id`;

/**
 * Keyword search. plainto_tsquery strips operators from the user's text and joins terms with
 * '&'; swapping to '|' gives an OR-query, since a natural-language question rarely has all of
 * its words in one passage. Similarity is computed too, so every candidate has one.
 */
const TEXT_SEARCH_SQL = `
WITH q AS (
  SELECT replace(plainto_tsquery('english', $5)::text, ' & ', ' | ')::tsquery AS query,
         tsvector_to_array(to_tsvector('english', $5)) AS terms
)
SELECT ${CHUNK_COLUMNS}, 1 - (c.embedding <=> $2::vector) AS similarity,
       ts_rank_cd(c.content_tsv, q.query) AS rank,
       cardinality(ARRAY(SELECT unnest(q.terms) INTERSECT SELECT unnest(tsvector_to_array(c.content_tsv)))) AS matched,
       cardinality(q.terms) AS total
  FROM q, ${GUARDED_FROM}
   AND numnode(q.query) > 0
   AND c.content_tsv @@ q.query
 ORDER BY rank DESC, c.id
 LIMIT $4`;

const SCOPE_SQL = `
SELECT count(*)::int AS total, count(*) FILTER (WHERE active_version_id IS NOT NULL)::int AS ready
  FROM documents
 WHERE user_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))`;

export interface SearchArgs {
  userId: string;
  embedding: number[];
  /** null = all of the user's documents. */
  documentIds: string[] | null;
  limit: number;
}

const toHit = (r: ChunkRow): ChunkHit => ({
  chunkId: r.id,
  documentId: r.document_id,
  versionId: r.version_id,
  versionNumber: r.version_number,
  documentTitle: r.title,
  chunkIndex: r.chunk_index,
  chunkType: r.chunk_type,
  content: r.content,
  pageStart: r.page_start,
  pageEnd: r.page_end,
  headingPath: r.metadata.headingPath ?? [],
  similarity: Number(r.similarity),
});

export class RetrievalRepository {
  constructor(private readonly pool: Pool) {}

  /** How many of the user's documents are in scope, and how many of those have a searchable version. */
  async scope(userId: string, documentIds: string[] | null): Promise<{ total: number; ready: number }> {
    const { rows } = await this.pool.query<{ total: number; ready: number }>(SCOPE_SQL, [
      userId,
      documentIds,
    ]);
    return rows[0] ?? { total: 0, ready: 0 };
  }

  async vectorSearch(args: SearchArgs): Promise<ChunkHit[]> {
    return withTransaction(this.pool, async (tx) => {
      // Filtered HNSW: keep scanning until enough rows pass the tenant/version filters
      // (pgvector iterative scans), instead of returning fewer than `limit` results.
      await tx.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      await tx.query(`SET LOCAL hnsw.ef_search = 100`);
      const { rows } = await tx.query<ChunkRow>(VECTOR_SEARCH_SQL, [
        args.userId,
        toVectorParam(args.embedding),
        args.documentIds,
        args.limit,
      ]);
      return rows.map(toHit);
    });
  }

  async textSearch(args: SearchArgs & { query: string }): Promise<TextHit[]> {
    const { rows } = await this.pool.query<ChunkRow & { rank: number; matched: number; total: number }>(
      TEXT_SEARCH_SQL,
      [args.userId, toVectorParam(args.embedding), args.documentIds, args.limit, args.query],
    );
    return rows.map((r) => ({
      ...toHit(r),
      text: { rank: Number(r.rank), matchedTerms: r.matched, totalTerms: r.total },
    }));
  }
}
