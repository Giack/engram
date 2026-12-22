#!/bin/sh
# First-boot init for docker-compose (pgvector/pgvector:pg17).
# Creates the non-superuser `engram_app` role used by Engram RLS.
# The role name must remain `engram_app` to match GRANTs in db/migrations/*.sql.
set -eu

if [ -z "${ENGRAM_APP_PASSWORD:-}" ]; then
  echo "ENGRAM_APP_PASSWORD is required to initialize the engram_app role" >&2
  exit 1
fi

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set="app_pass=$ENGRAM_APP_PASSWORD" \
  --set="db_name=$POSTGRES_DB" <<'EOSQL'
SELECT format('CREATE ROLE engram_app LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS', :'app_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'engram_app')
\gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO engram_app', :'db_name')
\gexec

GRANT USAGE ON SCHEMA public TO engram_app;
EOSQL
