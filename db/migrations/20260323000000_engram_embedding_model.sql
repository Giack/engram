-- Engram: track embedding model per memory for mismatch-safe vector ranking.
-- Idempotent. Apply on Neon before enabling embeddings / merging this change.

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS embedding_model text,
  ADD COLUMN IF NOT EXISTS embedding_updated_at timestamptz;

CREATE INDEX IF NOT EXISTS memories_embedding_model_idx
  ON memories (workspace_id, embedding_model)
  WHERE status = 'active' AND embedding IS NOT NULL;
