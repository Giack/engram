-- First-boot init for docker-compose (pgvector/pgvector:pg17).
-- Creates the non-superuser app role used by Engram RLS.
-- POSTGRES_USER / POSTGRES_DB already create the admin DB owner.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'engram_app') THEN
    CREATE ROLE engram_app LOGIN PASSWORD 'engram_app_dev' NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE engram TO engram_app;
GRANT USAGE ON SCHEMA public TO engram_app;
