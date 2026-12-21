-- Engram: track embedding model per memory for mismatch-safe vector ranking.
-- Idempotent. Safe when halfvec/embedding was skipped (no pgvector).

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS embedding_model text,
  ADD COLUMN IF NOT EXISTS embedding_updated_at timestamptz;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'memories'
      AND column_name = 'embedding'
  ) THEN
    CREATE INDEX IF NOT EXISTS memories_embedding_model_idx
      ON memories (workspace_id, embedding_model)
      WHERE status = 'active' AND embedding IS NOT NULL;
  ELSE
    RAISE NOTICE 'memories.embedding missing; skipping memories_embedding_model_idx';
  END IF;
END
$$;
