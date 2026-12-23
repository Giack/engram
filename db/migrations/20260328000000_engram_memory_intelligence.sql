-- Engram v0.3.0 Memory Intelligence:
-- - Optional pg_trgm extension for near-duplicate lesson detection without embeddings
-- - workspaces.secret_scan_mode ('block' | 'redact' | 'off')
-- - memories.memory_type (optional semantic classification)
-- - memories.expires_at (optional TTL with lazy expiration)
-- Fully idempotent.

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pg_trgm not available; continuing without trigram extension';
END
$$;

ALTER TABLE workspaces
  ADD COLUMN IF NOT EXISTS secret_scan_mode text NOT NULL DEFAULT 'block';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'workspaces_secret_scan_mode_check'
      AND conrelid = 'workspaces'::regclass
  ) THEN
    ALTER TABLE workspaces
      ADD CONSTRAINT workspaces_secret_scan_mode_check
      CHECK (secret_scan_mode IN ('block', 'redact', 'off'));
  END IF;
END
$$;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS memory_type text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'memories_memory_type_check'
      AND conrelid = 'memories'::regclass
  ) THEN
    ALTER TABLE memories
      ADD CONSTRAINT memories_memory_type_check
      CHECK (
        memory_type IS NULL
        OR memory_type IN ('fact', 'decision', 'preference', 'incident', 'handoff', 'note')
      );
  END IF;
END
$$;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE INDEX IF NOT EXISTS memories_expires_at_active_idx
  ON memories (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS memories_workspace_type_active_idx
  ON memories (workspace_id, memory_type)
  WHERE status = 'active' AND memory_type IS NOT NULL;
