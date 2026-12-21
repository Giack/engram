#!/bin/sh
set -eu

# Optional: skip when an init/migrate compose service already applied schema.
if [ "${SKIP_MIGRATE:-0}" != "1" ]; then
  if [ -z "${DATABASE_URL:-}" ]; then
    echo "DATABASE_URL is required to run migrations (or set SKIP_MIGRATE=1)" >&2
    exit 1
  fi
  echo "engram: applying migrations..."
  node /app/migrate-dist/migrate.js
fi

exec node /app/dist/node.js
