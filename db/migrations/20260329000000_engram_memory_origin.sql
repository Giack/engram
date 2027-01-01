-- Engram v0.4.0 Trustworthy retrieval:
-- - memories.origin trust label (agent | user_stated | external_unverified)
-- Fully idempotent. Safe for existing RLS policies and engram_app grants
-- (DEFAULT PRIVILEGES from phase1 cover new columns; no policy rewrite needed).

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'agent';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'memories_origin_check'
      AND conrelid = 'memories'::regclass
  ) THEN
    ALTER TABLE memories
      ADD CONSTRAINT memories_origin_check
      CHECK (origin IN ('agent', 'user_stated', 'external_unverified'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS memories_origin_active_idx
  ON memories (origin)
  WHERE status = 'active' AND origin <> 'agent';
