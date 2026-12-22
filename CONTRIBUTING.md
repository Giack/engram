# Contributing to Engram

Thanks for your interest in contributing to Engram!

## Prerequisites

- Node.js **22+** (with Corepack enabled: `corepack enable`)
- Docker Desktop / Docker Engine (for running PostgreSQL + `pgvector` locally)
- PostgreSQL 16+ with `pgcrypto` and `pgvector` 0.7+ (if running without Docker)

## Local Setup

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
```

For full-stack self-hosting via Docker Compose:

```bash
docker compose up --build
```

## Running Checks & Tests

```bash
# Build all packages (@engram/core, @engram/mcp, @engram/web)
pnpm build

# Typecheck all packages
pnpm typecheck

# Full test suite (requires Postgres with pgvector + non-superuser engram_app role)
export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test
export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test
pnpm test
```

## Database Migrations

- Never edit an already-applied migration under `db/migrations/`.
- Add a new timestamped, idempotent SQL migration (`YYYYMMDDHHMMSS_description.sql`).
- Keep `FORCE ROW LEVEL SECURITY` enabled on all tenant tables and ensure grants apply to `engram_app`.

## Git & Pull Requests

- Keep history **linear** using rebase (`git pull --rebase`, `git rebase main`); PRs are integrated with **rebase merge** (no merge commits).
- Make sure `CI/verify` (`pnpm build`, `pnpm typecheck`, and `pnpm test`) passes on your PR.
- Add or update unit/integration tests for behavior changes.
- Never commit secrets, `.env*` files (other than `.env.example`), or personal credentials.

## License

By contributing to Engram, you agree that your contributions will be licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).
