-- Engram v0.7.0 Code-Grounded Memory & PR Drift Detection:
-- - memories.code_refs jsonb array of { path, repo?, symbol?, git_sha? }
-- - memories.code_paths text[] (GIN-indexed for fast path overlap queries)
-- - memories.verified_at, stale_reason, stale_detected_at for drift lifecycle
-- Fully idempotent. Safe on PostgreSQL 16+ and embedded PGLite.
-- Inherits existing FORCE RLS policies and engram_app DEFAULT PRIVILEGES.

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS code_refs jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS code_paths text[] NOT NULL DEFAULT '{}';

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS verified_at timestamptz;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS stale_reason text;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS stale_detected_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'memories_code_refs_array_check'
      AND conrelid = 'memories'::regclass
  ) THEN
    ALTER TABLE memories
      ADD CONSTRAINT memories_code_refs_array_check
      CHECK (jsonb_typeof(code_refs) = 'array');
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS memories_code_paths_gin_idx
  ON memories USING gin (code_paths)
  WHERE status = 'active' AND cardinality(code_paths) > 0;

CREATE INDEX IF NOT EXISTS memories_stale_active_idx
  ON memories (workspace_id, stale_detected_at)
  WHERE status = 'active' AND stale_detected_at IS NOT NULL;
