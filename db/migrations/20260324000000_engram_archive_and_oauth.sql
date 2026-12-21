-- Engram: project soft-archive + Better Auth external id columns
-- Idempotent. Safe to re-run.

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS external_auth_id text;

ALTER TABLE workspaces
  ADD COLUMN IF NOT EXISTS external_org_id text;

-- UNIQUE constraints via partial indexes so multiple NULLs remain allowed.
CREATE UNIQUE INDEX IF NOT EXISTS users_external_auth_id_uidx
  ON users (external_auth_id)
  WHERE external_auth_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS workspaces_external_org_id_uidx
  ON workspaces (external_org_id)
  WHERE external_org_id IS NOT NULL;

-- Active (non-archived) projects per workspace — list/filter hot path.
CREATE INDEX IF NOT EXISTS projects_workspace_active_slug_idx
  ON projects (workspace_id, slug)
  WHERE archived_at IS NULL;
