# Engram

Multi-tenant shared LLM memory MCP service (`@engram/*`). Phase 1: PostgreSQL + RLS, `@engram/core` domain ops, and a stateless Hono Streamable HTTP MCP server (protocol `2026-07-28` + SEP-2640 skills).

Package manager: **pnpm** (`packageManager` pinned in root `package.json`).

## Layout

```
skills/shared-memory/SKILL.md   # Agent skill SSOT (synced into apps/mcp/skills)
packages/core/                  # Types, Zod, auth, withTenantTx, ops
apps/mcp/                       # Hono MCP server (Node / Docker / Vercel)
scripts/import-context.ts       # Giack/context → Engram import
db/migrations/                  # DDL + FORCE RLS (Neon Postgres)
tests/                          # 5 isolation gates + MCP HTTP e2e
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
# GET  /health
# GET  /skills/shared-memory/SKILL.md
# POST /mcp   (Bearer API key, JSON-RPC)
```

Production image: `apps/mcp/Dockerfile` (Fly.io / any container host) — builds with pnpm.

### Env vars

| Var | Purpose |
| --- | --- |
| `DATABASE_URL` | Admin / migrations |
| `DATABASE_APP_URL` | App pool (non-superuser, no bypassrls) — **required on Vercel** |
| `PORT` / `HOST` | Local/Docker listen (default `8787` / `0.0.0.0`) |
| `SKILLS_DIR` | Override skills root (default `apps/mcp/skills` after sync) |
| `PG_POOL_MAX` | Optional pool size (default `5` on serverless) |

## Deploy on Vercel (Node.js Fluid Compute)

**Recommended project settings**

| Setting | Value |
| --- | --- |
| **Root Directory** | `apps/mcp` |
| Framework | Other (rewrites → `/api`; not Edge) |
| Install / Build | From `apps/mcp/vercel.json` (`pnpm` at monorepo root) |
| Node.js | 22.x |

**Environment variables** (Preview + Production):

| Name | Value |
| --- | --- |
| `DATABASE_APP_URL` | `postgres://engram_app:…@…/engram` (non-superuser, no `BYPASSRLS`) |
| `DATABASE_URL` | Optional fallback if `DATABASE_APP_URL` unset |

Entrypoint: `apps/mcp/api/index.ts` default-exports the Hono app (`src/index.ts`). All routes rewrite to that Node.js function (`fluid: true`, `runtime: nodejs22.x`).

`skills/shared-memory/SKILL.md` is synced into `apps/mcp/skills/` on `pnpm --filter @engram/mcp build` and included via `functions.api/index.ts.includeFiles`, so `GET /skills/shared-memory/SKILL.md` and `resources/read` work on Vercel.

Alternative: set Root Directory to the **monorepo root** and point the Vercel project at `apps/mcp` via the same `vercel.json` paths / build filters — Root Directory `apps/mcp` is the path this repo is tuned for.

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
| `memory_get_brief` | Token-budgeted brief (65/20/15 quotas, relevance gate, optional `task_hint`) |
| `memory_search` | Hybrid FTS + optional halfvec RRF across allowed scopes |
| `memory_upsert_context` | Idempotent project context by key (`handoff/latest` for session handoffs) |
| `memory_save_lesson` | Workspace lesson (optional `pinned`) |
| `memory_save_personal_lesson` | User lesson (RLS-enforced write, optional `pinned`) |
| `memory_archive` | Archive / supersede |
| `project_list` | List workspace projects (allowlist-aware) |
| `project_upsert` | Create/update project by slug |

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
- Personal lesson writes are intentionally allowed to hit the database so RLS is the enforcement point when `allow_user_lessons_write = false`.
- Phase 2.5 briefs use a relevance gate (pinned / tag overlap / `task_hint`) and per-scope token quotas; `omitted_lessons_count` signals when to call `memory_search`.
- Phase 3 embeddings are optional: when `embeddings_mode !== 'none'` and `ENGRAM_EMBEDDING_API_KEY` / `OPENAI_API_KEY` is set, writes store `halfvec(1536)` and search/briefs use hybrid RRF; otherwise FTS-only with zero embedding egress.
- Migration `20260322000000_engram_phase25_3.sql` adds `pinned` / `last_hit_at` always, and `embedding halfvec(1536)` + HNSW only when `halfvec` is available (pgvector ≥ 0.7).
