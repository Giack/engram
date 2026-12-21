-- Engram Phase 2.5 + Phase 3: pinned, last_hit_at, optional halfvec embeddings + indexes
-- Idempotent. Environments without pgvector 0.7+ (halfvec) skip embedding DDL cleanly.

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS last_hit_at timestamptz;

DO $$
BEGIN
  IF to_regtype('halfvec') IS NOT NULL THEN
    ALTER TABLE memories
      ADD COLUMN IF NOT EXISTS embedding halfvec(1536);

    IF NOT EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = 'memories_embedding_hnsw_active_idx'
        AND n.nspname = 'public'
    ) THEN
      CREATE INDEX memories_embedding_hnsw_active_idx
        ON memories
        USING hnsw (embedding halfvec_cosine_ops)
        WHERE status = 'active' AND embedding IS NOT NULL;
    END IF;
  ELSE
    RAISE NOTICE 'halfvec unavailable; skipping embedding column and HNSW index';
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS memories_active_pinned_updated_idx
  ON memories (workspace_id, scope, pinned DESC, updated_at DESC)
  WHERE status = 'active';
