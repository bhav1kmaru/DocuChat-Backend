-- Up Migration
CREATE TABLE message_citations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id     uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL,
  document_id    uuid NOT NULL,
  version_id     uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  -- NULL once the chunk is purged (version superseded); snapshot fields below keep history explainable.
  chunk_id       uuid REFERENCES document_chunks(id) ON DELETE SET NULL,
  source_index   int  NOT NULL CHECK (source_index >= 1),   -- the [S#] number in the answer
  document_title text NOT NULL,
  version_number int  NOT NULL,
  page_start     int  NOT NULL,
  page_end       int  NOT NULL,
  snippet        text NOT NULL,          -- verbatim excerpt from the chunk, never model-generated
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- deleting a document deletes every citation of it
  FOREIGN KEY (document_id, user_id) REFERENCES documents(id, user_id) ON DELETE CASCADE,
  UNIQUE (message_id, source_index)
);
CREATE INDEX message_citations_document_idx ON message_citations(document_id);
CREATE INDEX message_citations_version_idx ON message_citations(version_id);
CREATE INDEX message_citations_chunk_idx ON message_citations(chunk_id);

-- Transactional outbox for file deletion: rows are written in the same transaction that removes
-- the database records, so a storage failure can never leave an orphaned original file behind.
CREATE TABLE storage_deletions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  storage_key text NOT NULL,
  attempts    int  NOT NULL DEFAULT 0,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX storage_deletions_created_idx ON storage_deletions(created_at);

-- Down Migration
DROP TABLE IF EXISTS storage_deletions;
DROP TABLE IF EXISTS message_citations;
