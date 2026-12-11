-- Up Migration
CREATE TABLE documents (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title                 text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 255),
  -- The single source of truth for which version's chunks are retrievable. NULL until the first
  -- version is successfully ingested. Flipped atomically in the activation transaction.
  active_version_id     uuid,
  latest_version_number int  NOT NULL DEFAULT 0 CHECK (latest_version_number >= 0),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)                       -- target for composite tenant FKs
);
CREATE INDEX documents_user_created_idx ON documents(user_id, created_at DESC, id DESC);
CREATE TRIGGER documents_set_updated_at BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE document_versions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id           uuid NOT NULL,
  user_id               uuid NOT NULL,
  version_number        int  NOT NULL CHECK (version_number > 0),
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','processing','ready','failed','superseded')),
  processing_stage      text CHECK (processing_stage IN ('extracting','chunking','embedding','committing')),
  storage_key           text NOT NULL UNIQUE,
  original_filename     text NOT NULL CHECK (char_length(original_filename) BETWEEN 1 AND 255),
  mime_type             text NOT NULL,
  size_bytes            bigint NOT NULL CHECK (size_bytes > 0),
  sha256                char(64) NOT NULL,
  page_count            int CHECK (page_count >= 0),
  chunk_count           int CHECK (chunk_count >= 0),
  embedding_model       text,
  embedding_dimensions  int,
  parser_version        text,
  processing_config     jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding_tokens      int  NOT NULL DEFAULT 0,
  attempt_count         int  NOT NULL DEFAULT 0,
  error_code            text,
  error_message         text,
  processing_started_at timestamptz,
  processed_at          timestamptz,
  activated_at          timestamptz,
  superseded_at         timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  -- tenant integrity: a version always belongs to the same user as its document
  FOREIGN KEY (document_id, user_id) REFERENCES documents(id, user_id) ON DELETE CASCADE,
  UNIQUE (document_id, version_number),
  UNIQUE (id, document_id),                  -- target for documents.active_version_id FK
  UNIQUE (id, document_id, user_id)          -- target for chunk FK
);
CREATE INDEX document_versions_document_idx ON document_versions(document_id, version_number DESC);
CREATE INDEX document_versions_user_idx ON document_versions(user_id);
CREATE INDEX document_versions_inflight_idx ON document_versions(status, updated_at)
  WHERE status IN ('pending','processing');
-- At most one in-flight version per document. Violations surface as 409 VERSION_IN_PROGRESS.
CREATE UNIQUE INDEX document_versions_one_inflight_uq ON document_versions(document_id)
  WHERE status IN ('pending','processing');
CREATE TRIGGER document_versions_set_updated_at BEFORE UPDATE ON document_versions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The active version must be a version of this same document. Deferred so it is checked at COMMIT,
-- which keeps cascading deletes of a document and its versions simple.
ALTER TABLE documents ADD CONSTRAINT documents_active_version_fk
  FOREIGN KEY (active_version_id, id) REFERENCES document_versions(id, document_id)
  DEFERRABLE INITIALLY DEFERRED;

-- Down Migration
ALTER TABLE IF EXISTS documents DROP CONSTRAINT IF EXISTS documents_active_version_fk;
DROP TABLE IF EXISTS document_versions;
DROP TABLE IF EXISTS documents;
