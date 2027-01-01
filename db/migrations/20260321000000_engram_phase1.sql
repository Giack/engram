-- Engram Phase 1 schema: multi-tenant shared LLM memory with RLS
-- Compatible with PostgreSQL 16+ (pgvector optional)

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pgcrypto not available; continuing with built-in gen_random_uuid()';
END
$$;

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pgvector not available; continuing without vector extension';
END
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  plan text NOT NULL DEFAULT 'free'
    CHECK (plan IN ('free', 'pro', 'team', 'enterprise')),
  allow_personal_lessons_overlay boolean NOT NULL DEFAULT true,
  embeddings_mode text NOT NULL DEFAULT 'none'
    CHECK (embeddings_mode IN ('none', 'zero_retention', 'standard')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  repo_url text,
  default_tags text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug)
);

CREATE UNIQUE INDEX projects_workspace_repo_url_uidx
  ON projects (workspace_id, lower(repo_url))
  WHERE repo_url IS NOT NULL;

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name text NOT NULL,
  key_prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  permissions text[] NOT NULL DEFAULT '{read,write}',
  allowed_project_ids uuid[],
  allow_user_lessons_read boolean NOT NULL DEFAULT true,
  allow_user_lessons_write boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('project', 'workspace', 'user')),
  workspace_id uuid REFERENCES workspaces (id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects (id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  logical_key text,
  title text NOT NULL,
  content text NOT NULL,
  tags text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'superseded', 'archived')),
  superseded_by uuid REFERENCES memories (id),
  source_agent text NOT NULL,
  content_hash text NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A')
    || setweight(to_tsvector('simple', coalesce(content, '')), 'B')
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT memories_scope_invariant CHECK (
    (scope = 'project' AND workspace_id IS NOT NULL AND project_id IS NOT NULL AND logical_key IS NOT NULL)
    OR (scope = 'workspace' AND workspace_id IS NOT NULL AND project_id IS NULL)
    OR (scope = 'user' AND workspace_id IS NULL AND project_id IS NULL)
  )
);

CREATE UNIQUE INDEX memories_project_logical_key_uidx
  ON memories (workspace_id, project_id, logical_key)
  WHERE scope = 'project' AND status = 'active';

CREATE UNIQUE INDEX memories_lesson_dedup_uidx
  ON memories (
    scope,
    coalesce(workspace_id, '00000000-0000-0000-0000-000000000000'::uuid),
    owner_user_id,
    content_hash
  )
  WHERE scope IN ('workspace', 'user') AND status = 'active';

CREATE INDEX memories_workspace_status_scope_idx
  ON memories (workspace_id, status, scope);

CREATE INDEX memories_user_status_idx
  ON memories (owner_user_id, status)
  WHERE scope = 'user';

CREATE INDEX memories_tsv_gin_idx ON memories USING gin (tsv);
CREATE INDEX memories_tags_gin_idx ON memories USING gin (tags);

CREATE TABLE memory_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  memory_id uuid NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
  workspace_id uuid,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title text NOT NULL,
  content text NOT NULL,
  source_agent text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE usage_monthly (
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  month date NOT NULL,
  reads_count bigint NOT NULL DEFAULT 0,
  writes_count bigint NOT NULL DEFAULT 0,
  brief_tokens_out bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, month)
);

-- ---------------------------------------------------------------------------
-- RLS helpers (transaction-local settings via set_config(..., true))
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app_workspace_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.workspace_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_user_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_allow_user_read() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.allow_user_read', true), 'false') = 'true'
$$;

CREATE OR REPLACE FUNCTION app_allow_user_write() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.allow_user_write', true), 'false') = 'true'
$$;

-- ---------------------------------------------------------------------------
-- RLS: FORCE so table owners cannot bypass
-- ---------------------------------------------------------------------------

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;

ALTER TABLE memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE memories FORCE ROW LEVEL SECURITY;

ALTER TABLE memory_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_revisions FORCE ROW LEVEL SECURITY;

ALTER TABLE usage_monthly ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_monthly FORCE ROW LEVEL SECURITY;

-- projects: tenant isolation
CREATE POLICY projects_tenant_policy ON projects
  FOR ALL
  USING (workspace_id = app_workspace_id())
  WITH CHECK (workspace_id = app_workspace_id());

-- memories read
CREATE POLICY memories_read_policy ON memories
  FOR SELECT
  USING (
    (
      scope IN ('project', 'workspace')
      AND workspace_id = app_workspace_id()
    )
    OR (
      scope = 'user'
      AND owner_user_id = app_user_id()
      AND app_allow_user_read()
    )
  );

-- memories write (INSERT/UPDATE/DELETE only — SELECT uses memories_read_policy)
CREATE POLICY memories_write_insert_policy ON memories
  FOR INSERT
  WITH CHECK (
    (
      scope IN ('project', 'workspace')
      AND workspace_id = app_workspace_id()
    )
    OR (
      scope = 'user'
      AND owner_user_id = app_user_id()
      AND app_allow_user_write()
    )
  );

CREATE POLICY memories_write_update_policy ON memories
  FOR UPDATE
  USING (
    (
      scope IN ('project', 'workspace')
      AND workspace_id = app_workspace_id()
    )
    OR (
      scope = 'user'
      AND owner_user_id = app_user_id()
      AND app_allow_user_write()
    )
  )
  WITH CHECK (
    (
      scope IN ('project', 'workspace')
      AND workspace_id = app_workspace_id()
    )
    OR (
      scope = 'user'
      AND owner_user_id = app_user_id()
      AND app_allow_user_write()
    )
  );

CREATE POLICY memories_write_delete_policy ON memories
  FOR DELETE
  USING (
    (
      scope IN ('project', 'workspace')
      AND workspace_id = app_workspace_id()
    )
    OR (
      scope = 'user'
      AND owner_user_id = app_user_id()
      AND app_allow_user_write()
    )
  );

-- memory_revisions: tenant isolation (workspace-scoped rows) + owner for user lessons
CREATE POLICY memory_revisions_tenant_policy ON memory_revisions
  FOR ALL
  USING (
    (
      workspace_id IS NOT NULL
      AND workspace_id = app_workspace_id()
    )
    OR (
      workspace_id IS NULL
      AND owner_user_id = app_user_id()
      AND (app_allow_user_read() OR app_allow_user_write())
    )
  )
  WITH CHECK (
    (
      workspace_id IS NOT NULL
      AND workspace_id = app_workspace_id()
    )
    OR (
      workspace_id IS NULL
      AND owner_user_id = app_user_id()
      AND app_allow_user_write()
    )
  );

-- usage_monthly: tenant isolation
CREATE POLICY usage_monthly_tenant_policy ON usage_monthly
  FOR ALL
  USING (workspace_id = app_workspace_id())
  WITH CHECK (workspace_id = app_workspace_id());

-- ---------------------------------------------------------------------------
-- Grants for application role (no BYPASSRLS)
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'engram_app') THEN
    GRANT USAGE ON SCHEMA public TO engram_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO engram_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO engram_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO engram_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT USAGE, SELECT ON SEQUENCES TO engram_app;
  END IF;
END
$$;
