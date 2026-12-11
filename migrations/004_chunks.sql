-- Up Migration
CREATE TABLE document_chunks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id   uuid NOT NULL,
  document_id  uuid NOT NULL,
  user_id      uuid NOT NULL,
  chunk_index  int  NOT NULL CHECK (chunk_index >= 0),
  chunk_type   text NOT NULL CHECK (chunk_type IN ('text','table')),
  content      text NOT NULL CHECK (char_length(content) > 0),
  token_count  int  NOT NULL CHECK (token_count > 0),
  page_start   int  NOT NULL CHECK (page_start >= 1),
  page_end     int  NOT NULL,
  -- { headingPath: string[], tableHeader?: string[], tablePart?: {index,total}, charStart, charEnd }
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding    vector(1536) NOT NULL,          -- text-embedding-3-small
  content_tsv  tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (page_end >= page_start),
  -- tenant + version integrity in one constraint: (version, document, user) must exist together
  FOREIGN KEY (version_id, document_id, user_id)
    REFERENCES document_versions(id, document_id, user_id) ON DELETE CASCADE,
  UNIQUE (version_id, chunk_index)
);
-- Exact-scan path for small per-user corpora and for active-version filtering.
CREATE INDEX document_chunks_user_version_idx ON document_chunks(user_id, version_id);
CREATE INDEX document_chunks_document_idx ON document_chunks(document_id);
-- ANN path (cosine distance). Queries set hnsw.iterative_scan so tenant filters don't starve results.
CREATE INDEX document_chunks_embedding_hnsw ON document_chunks
  USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
-- Lexical path for exact terms, identifiers and numbers (hybrid retrieval).
CREATE INDEX document_chunks_tsv_gin ON document_chunks USING gin (content_tsv);

-- Down Migration
DROP TABLE IF EXISTS document_chunks;
