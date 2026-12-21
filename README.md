# Engram

Multi-tenant shared LLM memory MCP service (`@engram/*`). Phase 1: PostgreSQL + RLS, `@engram/core` domain ops, and a stateless Hono Streamable HTTP MCP server (protocol `2026-07-28` + SEP-2640 skills).

## Layout

```
skills/shared-memory/SKILL.md   # Agent skill (HTTP + skill://)
packages/core/                  # Types, Zod, auth, withTenantTx, ops
apps/mcp/                       # Hono MCP server + Dockerfile
scripts/import-context.ts       # Giack/context → Engram import
supabase/migrations/            # DDL + FORCE RLS
tests/                          # 5 isolation gates + MCP HTTP e2e
```

## Prerequisites

- Node.js 20+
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
npm install
export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram
export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram
npm run db:migrate
npm run build
```

## Run MCP server

```bash
npm run dev:mcp
# GET  /health
# GET  /skills/shared-memory/SKILL.md
# POST /mcp   (Bearer API key, JSON-RPC)
```

Production image: `apps/mcp/Dockerfile` (Fly.io / any container host).

### Env vars

| Var | Purpose |
| --- | --- |
| `DATABASE_URL` | Admin / migrations |
| `DATABASE_APP_URL` | App pool (non-superuser, no bypassrls) |
| `PORT` / `HOST` | MCP listen (default `8787` / `0.0.0.0`) |
| `SKILLS_DIR` | Override skills root (default repo `skills/`) |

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
| `memory_get_brief` | Token-budgeted project brief |
| `memory_search` | FTS across allowed scopes |
| `memory_upsert_context` | Idempotent project context by key |
| `memory_save_lesson` | Workspace lesson |
| `memory_save_personal_lesson` | User lesson (RLS-enforced write) |
| `memory_archive` | Archive / supersede |

## Import Giack/context

```bash
ENGRAM_API_KEY=... npm run import-context -- --source ./path/to/context --dry-run
ENGRAM_API_KEY=... npm run import-context -- --source ./path/to/context
```

Maps `projects/*.md` → project context on `ws_personal`, `profile.md` → user lessons. Idempotent via content hashes.

## Tests

Uses a real Postgres database (`engram_test` by default) and the `engram_app` role:

```bash
export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test
export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test
npm test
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
- Vector / embeddings are schema-compatible (`embeddings_mode`, optional `vector` extension) but not required for Phase 1 FTS.
