-- Up Migration
CREATE TABLE conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title           text NOT NULL DEFAULT 'New conversation' CHECK (char_length(title) BETWEEN 1 AND 200),
  last_message_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX conversations_user_recent_idx
  ON conversations(user_id, (COALESCE(last_message_at, created_at)) DESC, id DESC);
CREATE TRIGGER conversations_set_updated_at BEFORE UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  user_id         uuid NOT NULL,
  role            text NOT NULL CHECK (role IN ('user','assistant')),
  status          text NOT NULL DEFAULT 'completed'
                  CHECK (status IN ('streaming','completed','abstained','failed','cancelled','redacted')),
  content         text NOT NULL DEFAULT '',
  abstain_reason  text CHECK (abstain_reason IN ('no_documents','low_similarity','model_insufficient','no_valid_citations')),
  model           text,
  retrieval       jsonb,   -- ids, scores and thresholds only; never chunk content
  usage           jsonb,   -- token usage per call type
  latency_ms      int,
  error_code      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations(id, user_id) ON DELETE CASCADE
);
CREATE INDEX messages_conversation_created_idx ON messages(conversation_id, created_at, id);
CREATE INDEX messages_streaming_idx ON messages(created_at) WHERE status = 'streaming';
-- One generation in flight per conversation. Violations surface as 409 GENERATION_IN_PROGRESS.
CREATE UNIQUE INDEX messages_one_streaming_uq ON messages(conversation_id) WHERE status = 'streaming';

-- Down Migration
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS conversations;
