# Engram

Multi-tenant shared LLM memory MCP service (`@engram/*`). Phase 1: PostgreSQL + RLS, `@engram/core` domain ops, and a stateless Hono Streamable HTTP MCP server (protocol `2026-07-28` + SEP-2640 skills).

Package manager: **pnpm** (`packageManager` pinned in root `package.json`).

## Layout

```
skills/shared-memory/SKILL.md   # Agent skill SSOT (synced into apps/mcp/skills)
packages/core/                  # Types, Zod, auth, withTenantTx, ops + dashboard
apps/mcp/                       # Hono MCP server (Node / Docker / Vercel)
apps/web/                       # Next.js App Router dashboard (Better Auth)
scripts/migrate.ts              # Idempotent SQL migrator (pnpm db:migrate)
Dockerfile                      # Multi-stage Node 22 Alpine (ARG APP=mcp)
docker-compose.yml              # pgvector:pg17 + migrate + engram-mcp
db/migrations/                  # DDL + FORCE RLS (+ Better Auth tables)
tests/                          # Isolation gates + MCP HTTP e2e + dashboard ops
```

## Prerequisites

- Node.js 20+ and [pnpm](https://pnpm.io) 10+ (`corepack enable`)
- PostgreSQL 16+ (pgcrypto; pgvector optional)
- Application DB role **without** `SUPERUSER` / `BYPASSRLS` (RLS must be real)

Example local roles:

```sql
CREATE USER engram_admin WITH PASSWORD 'engram_admin_dev' SUPERUSER;
CREATE USER engram_app WITH PASSWORD 'engram_app_dev' NOSUPERUSER NOBYPASSRLS;
CREATE DATABASE engram OWNER engram_admin;
CREATE DATABASE engram_test OWNER engram_admin;
GRANT CONNECT ON DATABASE engram TO engram_app;
GRANT USAGE ON SCHEMA public TO engram_app;
```

## Setup

```bash
cp .env.example .env
corepack enable
pnpm install
export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram
export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram
pnpm db:migrate
pnpm build
```

## Run MCP server

```bash
pnpm dev:mcp
# GET  /health    (liveness, no DB)
# GET  /healthz   (readiness: SELECT 1 against Postgres)
# GET  /skills/shared-memory/SKILL.md
# POST /mcp       (Bearer API key, JSON-RPC)
```

### Self-hosted Docker

Requires Docker Compose. Brings up the full stack: `pgvector/pgvector:pg17` + `migrate` + **Engram Web Dashboard / OAuth 2.1 AS** + **Engram MCP**, pre-wired in `AUTH_MODE=dual`.

```bash
cp .env.example .env
# Edit .env and set URL-safe random values for:
#   POSTGRES_PASSWORD   (e.g. openssl rand -hex 24)
#   ENGRAM_APP_PASSWORD (e.g. openssl rand -hex 24)
#   BETTER_AUTH_SECRET  (e.g. openssl rand -base64 32)
docker compose up --build
# Web dashboard & OAuth AS: http://localhost:3000
# MCP server:               http://localhost:8787/mcp
# Health checks:            http://localhost:3000/api/healthz
#                           http://localhost:8787/healthz
```

Open `http://localhost:3000` to create your account (which auto-provisions a workspace) and mint an API key or connect an MCP client via local OAuth 2.1. For a private single-user/team instance, set `ALLOW_SIGNUPS=false` in `.env` after creating your initial account and restart `engram-web` (`docker compose up -d engram-web`).

Build individual images from the repo root:

```bash
docker build -f Dockerfile --target mcp -t engram-mcp .
docker build -f Dockerfile --target web -t engram-web .
# Or via build-arg:
docker build -f Dockerfile --build-arg APP=web -t engram-web .
```

Embeddings stay off by default (`embeddings_mode=none`). To enable local Ollama/TEI embeddings, set `EMBEDDING_BASE_URL` and `EMBEDDING_MODEL` in `.env`. Because the schema uses `halfvec(1536)`, use a **1536-dim** model (for example `openai/text-embedding-3-small` or a 1536-dim Ollama/TEI model; 768-dim models such as `nomic-embed-text` are incompatible).

### Env vars

| Var | Purpose |
| --- | --- |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Docker Compose Postgres admin credentials (URL-safe password) |
| `ENGRAM_APP_PASSWORD` | Docker Compose password for the non-superuser `engram_app` RLS role |
| `ALLOW_SIGNUPS` | `apps/web` signup toggle (`true` default; `false`/`0`/`no`/`off` disables sign-ups) |
| `DATABASE_URL` | Admin / migrations (and Better Auth adapter) |
| `DATABASE_APP_URL` | App pool (non-superuser, no bypassrls) — **required on Vercel** |
| `PORT` / `HOST` | Local/Docker listen (default `8787` / `0.0.0.0`) |
| `SKILLS_DIR` | Override skills root (default `apps/mcp/skills` after sync) |
| `PG_POOL_MAX` | Optional pool size (default `5` on serverless) |
| `SKIP_MIGRATE` | Docker entrypoint: `1` skips migrate when compose already ran it |
| `EMBEDDING_BASE_URL` | Optional OpenAI-compatible embeddings base (Ollama/TEI/Gateway; 1536-dim model required for `halfvec(1536)`) |
| `AUTH_MODE` | `api_key` (default) \| `dual` \| `oauth` — enables JWT dual-auth when not `api_key` |
| `OAUTH_ISSUER` | Better Auth / OIDC issuer (`iss`) required for dual-auth |
| `OAUTH_JWKS_URL` | JWKS URL for access-token verification |
| `OAUTH_AUDIENCE` | Expected JWT `aud` (defaults to `MCP_RESOURCE_URL`) |
| `MCP_RESOURCE_URL` | RFC 9728 resource identifier (and default audience), e.g. `https://host/mcp` |

## Deploy on Vercel

### MCP project (Node.js Fluid Compute)

| Setting | Value |
| --- | --- |
| **Root Directory** | `apps/mcp` |
| Framework | Other (rewrites → `/api`; not Edge) |
| Install / Build | From `apps/mcp/vercel.json` (`pnpm` at monorepo root) |
| Node.js | 22.x |

| Name | Value |
| --- | --- |
| `DATABASE_APP_URL` | `postgres://engram_app:…@…/engram` (non-superuser, no `BYPASSRLS`) |
| `DATABASE_URL` | Optional fallback if `DATABASE_APP_URL` unset |

Entrypoint: `apps/mcp/api/index.ts`. Skills sync on MCP build.

### Web dashboard project (Next.js)

| Setting | Value |
| --- | --- |
| **Root Directory** | `apps/web` |
| Framework | Next.js |
| Install / Build | From `apps/web/vercel.json` |
| Node.js | 22.x |

| Name | Value |
| --- | --- |
| `DATABASE_APP_URL` | Same non-superuser URL as MCP (all tenant queries use `withTenantTx`) |
| `DATABASE_URL` | Optional; Better Auth adapter prefers this when set |
| `BETTER_AUTH_SECRET` | Required secret for session signing |
| `BETTER_AUTH_URL` | Public origin of the web app (redirects / base URL) |
| `NEXT_PUBLIC_APP_URL` | Same public origin (client) |
| `OAUTH_ISSUER` | JWT `iss` + RFC 8414 issuer (web origin, **no** `/api/auth`) |
| `MCP_RESOURCE_URL` | JWT `aud` / RFC 8707 resource (must match MCP project) |

Better Auth tables are created by migrations `20260325000000_engram_better_auth.sql` + `20260327000000_engram_better_auth_oauth.sql` (`pnpm db:migrate`). Sessions map to Engram via `users.external_auth_id` + `workspaces.external_org_id` (organization plugin id). JWKS is served at `/api/auth/jwks`. OAuth 2.1 + PKCE + Dynamic Client Registration live under `/api/auth/oauth2/*`; discovery is at `/.well-known/oauth-authorization-server`.

### Dual-auth wiring (MCP ↔ web)

On the **MCP** Vercel project (`engram`):

| Name | Example |
| --- | --- |
| `AUTH_MODE` | `dual` |
| `OAUTH_ISSUER` | `https://engram-web-eight.vercel.app` |
| `OAUTH_JWKS_URL` | `https://engram-web-eight.vercel.app/api/auth/jwks` |
| `MCP_RESOURCE_URL` | `https://engram-seven-ruby.vercel.app/mcp` |

On the **web** Vercel project (`engram-web`):

| Name | Example |
| --- | --- |
| `OAUTH_ISSUER` | `https://engram-web-eight.vercel.app` |
| `MCP_RESOURCE_URL` | `https://engram-seven-ruby.vercel.app/mcp` |

## Client configs

Replace `ENGRAM_URL` and `ENGRAM_API_KEY`.

**Claude Code** — `.mcp.json`:

```json
{
  "mcpServers": {
    "engram": {
      "type": "http",
      "url": "https://ENGRAM_URL/mcp",
      "headers": { "Authorization": "Bearer ENGRAM_API_KEY" }
    }
  }
}
```

**Codex** — MCP HTTP remote with Bearer header pointing at `/mcp`.

**GitHub Copilot** — add Engram as an MCP server URL `https://ENGRAM_URL/mcp` with Authorization bearer.

**Grok** — configure Streamable HTTP MCP endpoint `https://ENGRAM_URL/mcp` with the workspace API key.

Download the skill locally:

```bash
curl -fsSL https://ENGRAM_URL/skills/shared-memory/SKILL.md -o SKILL.md
```

Or via MCP: `skills/list` / `resources/read` on `skill://shared-memory/SKILL.md`.

## Tools

| Tool | Role |
| --- | --- |
| `memory_get_brief` | Token-budgeted brief (`detail=compact` / `format=markdown` by default; optional `task_hint`) |
| `memory_search` | Hybrid FTS + optional halfvec RRF across allowed scopes |
| `memory_upsert_context` | Idempotent project context by key (`handoff/latest` for session handoffs) |
| `memory_save_lesson` | Lesson with `scope=workspace` (default) or `scope=user` (RLS-enforced; optional `pinned`) |
| `memory_archive` | Archive / supersede |
| `project_list` | List workspace projects (hides soft-archived unless `include_archived`; allowlist-aware) |
| `project_upsert` | Create/update project by slug |

## Import coding-agent memories

Import existing memories and instructions from Claude Code, Codex, Grok Build, Cursor, or generic Markdown trees via `pnpm import-memories`:

```bash
# Preview & Zod-validate offline (auto-detects adapter)
pnpm import-memories -- --source ~/.claude/projects --dry-run

# Import over MCP HTTP (works with Docker self-hosted or managed cloud — no DB creds needed)
ENGRAM_URL=http://localhost:8787/mcp ENGRAM_API_KEY=sk_... \
  pnpm import-memories -- --from claude-code --source ~/.claude/projects

# Explicit adapters & options
pnpm import-memories -- --from codex --source . --project my-app --dry-run
pnpm import-memories -- --from grok-build --source ./.grok --dry-run
pnpm import-memories -- --from cursor --source . --project my-app --dry-run
pnpm import-memories -- --from markdown --source ./docs --project my-app --dry-run

# Skip personal (scope=user) lessons if your API key is workspace-only
ENGRAM_URL=http://localhost:8787/mcp ENGRAM_API_KEY=sk_... \
  pnpm import-memories -- --source ~/.codex --skip-user-lessons
```

| Adapter | Supported inputs |
| --- | --- |
| `claude-code` | `~/.claude/projects/*/memory/*.md` (`MEMORY.md` + typed frontmatter `user`/`feedback`/`project`/`reference`), repo `CLAUDE.md`, `.claude/rules/*.md` |
| `codex` | `AGENTS.md`, `AGENTS.override.md`, nested `**/AGENTS.md`, `~/.codex/` instructions & memories |
| `grok-build` | `GROK.md`, `.grok/instructions.md`, `.grok/rules/*.md`, `.grok/memories/*.md`, `.grok/memories.json` |
| `cursor` | `.cursor/rules/*.mdc` (preserves `description`/`globs`/`alwaysApply`), `.cursorrules` |
| `markdown` | Multi-project Markdown trees (`projects/`, `profile.md`, `inbox.md`) or arbitrary `.md` directories/files |

Transport auto-selects **MCP HTTP** when `ENGRAM_URL` / `--url` is set, otherwise **direct DB** (`DATABASE_APP_URL` / `DATABASE_URL`). Idempotent via logical-key upsert and content-hash lesson dedup; oversized sections automatically split into `part-N` entries.

## Import Giack/context (Phase 2)

```bash
# Offline: plan + Zod-validate without DB/API key
pnpm import-context -- --source ./path/to/context --dry-run

# Real import (auto-ensures each project slug, then upserts)
DATABASE_APP_URL=... ENGRAM_API_KEY=... pnpm import-context -- --source ./path/to/context
```

| Source | Destination |
| --- | --- |
| `projects/<slug>.md` | Project `<slug>` context (H2 → logical keys; IT/EN mapped) |
| `projects/<slug>/<doc>.md` | Project `<slug>` context under `docs/<doc-slug>/…` |
| `profile.md` | User personal lessons (`profile` tags) |
| `inbox.md` | Workspace lessons (dated bullets, `inbox` + author tags) |

Ignores `README.md`, `supabase/`, and hidden directories. Idempotent via logical-key upsert + content-hash lesson dedup. Oversized sections (>8000 chars) split into `<key>/part-N`.

## Tests

Uses a real Postgres database (`engram_test` by default) and the `engram_app` role:

```bash
export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test
export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test
pnpm test
```

Gates covered:

1. Cross-workspace hard isolation  
2. User lessons boundary (RLS write + overlay read)  
3. Transaction-pooling concurrency (20 concurrent, zero GUC leak)  
4. Upsert idempotency + revision on change  
5. Brief `max_tokens` budget + valid JSON  

Plus MCP HTTP e2e: `initialize`, `tools/list`, `tools/call`, `skills/list`, `resources/read`, skill HTTP download, 401 on bad/revoked tokens.

## Design notes

- Tenant GUCs are set with `set_config(..., true)` inside `BEGIN`/`COMMIT` so transaction pooling (Supavisor / PgBouncer) cannot leak `app.workspace_id`.
- API keys are stored as SHA-256 hashes only; raw secrets are never logged.
- Dual-auth (optional): opaque Bearer API keys stay unchanged; when `AUTH_MODE` allows oauth and issuer/JWKS are set, JWTs are verified via JWKS and mapped through `users.external_auth_id` + `workspaces.external_org_id` into the same `AuthContext` / `withTenantTx` path. `GET /.well-known/oauth-protected-resource` advertises RFC 9728 metadata (404 when OAuth is off).
- Personal lesson writes are intentionally allowed to hit the database so RLS is the enforcement point when `allow_user_lessons_write = false`.
- Phase 2.5 briefs use a relevance gate (pinned / tag overlap / `task_hint`) and per-scope token quotas; `omitted_lessons_count` signals when to call `memory_search`.
- Phase 3 embeddings are optional: when `embeddings_mode !== 'none'` and `ENGRAM_EMBEDDING_API_KEY` / `OPENAI_API_KEY` is set, writes store `halfvec(1536)` and search/briefs use hybrid RRF; otherwise FTS-only with zero embedding egress.
- Migration `20260322000000_engram_phase25_3.sql` adds `pinned` / `last_hit_at` always, and `embedding halfvec(1536)` + HNSW only when `halfvec` is available (pgvector ≥ 0.7).
