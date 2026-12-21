-- Archive active imported inbox workspace lessons (idempotent cleanup).
-- Keep separate from DDL migrations. Safe to re-run.

DO $$
DECLARE
  archived_count integer;
BEGIN
  UPDATE memories
  SET
    status = 'archived',
    updated_at = now()
  WHERE scope = 'workspace'
    AND status = 'active'
    AND tags @> ARRAY['inbox']::text[];

  GET DIAGNOSTICS archived_count = ROW_COUNT;
  RAISE NOTICE 'archived_imported_inbox_lessons=%', archived_count;

  PERFORM count(*)
  FROM memories
  WHERE scope = 'workspace'
    AND status = 'archived'
    AND tags @> ARRAY['inbox']::text[];
END
$$;

SELECT count(*)::bigint AS archived_inbox_lessons
FROM memories
WHERE scope = 'workspace'
  AND status = 'archived'
  AND tags @> ARRAY['inbox']::text[];
