<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/engram-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/engram-logo-light.svg" />
    <img alt="Engram" src="assets/brand/engram-logo-light.svg" width="220" height="56" />
  </picture>
</p>

<p align="center">
  <strong>Multi-tenant shared memory for coding agents</strong> — over Streamable HTTP MCP, with a Next.js Web Dashboard, OAuth 2.1 authorization server, and hard PostgreSQL <code>FORCE ROW LEVEL SECURITY</code>.
</p>

Give Claude Code, Codex, Grok Build, Cursor, Antigravity, GitHub Copilot, and any MCP client one durable, token-efficient memory layer shared across tools and teammates while keeping personal preferences private.

## Features

- **8 typed MCP tools** with 2-layer progressive disclosure (`memory_get_brief` compact index → `memory_get(ids)` on demand)
- **Hard multi-tenant isolation** via PostgreSQL `FORCE ROW LEVEL SECURITY` (`engram_app` non-superuser role, transaction-local `set_config(..., true)`)
- **Three clean memory scopes**: `project` (shared per project), `workspace` (shared team lessons), `user` (private personal overlay across workspaces)
- **Web Dashboard & OAuth 2.1 AS** (`apps/web`): Better Auth + Organizations, PKCE (`S256`), Dynamic Client Registration, EdDSA JWKS, API key management, memory/project browser, dark/light theme
- **Hybrid search** (PostgreSQL FTS + optional `pgvector` `halfvec(1536)` RRF) with recency decay and structured filters (`memory_type`, date range, tags)
- **Secret guardrail & memory lifecycle**: deterministic credential scanning (`block` / `redact` / `off` per workspace), near-duplicate lesson detection (`similar_memories` / `supersedes_id`), and optional TTL (`expires_at` / `ttl_seconds`)
- **Self-hostable in 2 minutes** with Docker Compose (pre-built multi-arch GHCR images or build from source)
- **Agent memory importers** (`pnpm import-memories`) for Claude Code, Codex, Grok Build, Cursor, and Markdown

## Quickstart (Docker Compose — 2 minutes)

### Option A: Pre-built GHCR images (no clone required)

Download [`docker-compose.ghcr.yml`](docker-compose.ghcr.yml), create a `.env` file with random secrets, and start the stack:

```bash
curl -fsSLO https://raw.githubusercontent.com/Giack/engram/main/docker-compose.ghcr.yml

cat <<EOF > .env
POSTGRES_USER=engram_admin
POSTGRES_PASSWORD=$(openssl rand -hex 24)
POSTGRES_DB=engram
ENGRAM_APP_PASSWORD=$(openssl rand -hex 24)
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
ALLOW_SIGNUPS=true
EOF

docker compose -f docker-compose.ghcr.yml up -d
```

### Option B: Build from source

```bash
git clone https://github.com/Giack/engram.git
cd engram
cp .env.example .env
# Edit .env and set URL-safe random values for:
#   POSTGRES_PASSWORD   (e.g. openssl rand -hex 24)
#   ENGRAM_APP_PASSWORD (e.g. openssl rand -hex 24)
#   BETTER_AUTH_SECRET  (e.g. openssl rand -base64 32)
docker compose up --build
```

Both options start:

| Service | URL |
| --- | --- |
| Web Dashboard & OAuth 2.1 AS | `http://localhost:3000` |
| MCP Server (`AUTH_MODE=dual`) | `http://localhost:8787/mcp` |
| Web Health Check | `http://localhost:3000/api/healthz` |
| MCP Health Check | `http://localhost:8787/healthz` |

Open `http://localhost:3000` to create your first account (automatically provisions a workspace), then either connect an MCP client via OAuth 2.1 or mint an API key under **API keys**.

For a private single-user or team instance, set `ALLOW_SIGNUPS=false` in `.env` after creating your initial account and restart `engram-web`:

```bash
docker compose up -d engram-web
```

Build individual container targets from source:

```bash
docker build -f Dockerfile --target mcp -t engram-mcp .
docker build -f Dockerfile --target web -t engram-web .
# Or via build-arg:
docker build -f Dockerfile --build-arg APP=web -t engram-web .
```

## Connect Your Coding Agent

Replace `ENGRAM_URL` (e.g. `http://localhost:8787` or `https://engram.example.com`) and `ENGRAM_API_KEY` (`sk_…` minted in the dashboard). Clients supporting MCP OAuth 2.1 can connect directly to `ENGRAM_URL/mcp` without an API key.

**Claude Code** — `.mcp.json`:

```json
{
  "mcpServers": {
    "engram": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": { "Authorization": "Bearer ENGRAM_API_KEY" }
    }
  }
}
```

**Codex** — remote Streamable HTTP MCP server pointing at `http://localhost:8787/mcp` with `Authorization: Bearer ENGRAM_API_KEY` (or OAuth 2.1).

**Cursor / Antigravity / GitHub Copilot / Grok** — add a Streamable HTTP MCP server with URL `http://localhost:8787/mcp` and header `Authorization: Bearer ENGRAM_API_KEY`.

**Agent Skill (`SKILL.md`)** — download locally or read via MCP (`skills/list` / `resources/read` on `skill://shared-memory/SKILL.md`):

```bash
curl -fsSL http://localhost:8787/skills/shared-memory/SKILL.md -o SKILL.md
```

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `memory_get_brief` | Token-budgeted project brief (`detail=compact`, `format=markdown` default; optional `task_hint`). Index/body lines include provenance, supersedes markers, and untrusted fences for `origin=external_unverified` |
| `memory_get` | Layer 2 UUID fetch (1–20 ids) to expand indexed entries from a compact brief (provenance + origin + supersedes markers) |
| `memory_search` | Hybrid FTS + optional `halfvec(1536)` RRF search with recency decay and filters (`tags`, `memory_type`, `updated_after`/`updated_before`, `include_expired`, `include_superseded`) |
| `memory_upsert_context` | Idempotent project context upsert by logical key (`handoff/latest` for session handoffs; optional `origin`, `memory_type`, `expires_at`/`ttl_seconds`; secret guardrail enforced) |
| `memory_save_lesson` | Save lesson with `scope=workspace` (default) or `scope=user` (RLS-enforced; optional `origin`, `pinned`, `memory_type`, TTL, `dedupe`, `supersedes_id`; returns `similar_memories`) |
| `memory_archive` | Archive or supersede a memory |
| `project_list` | List workspace projects (hides archived unless `include_archived=true`; allowlist-aware) |
| `project_upsert` | Create or update a project by slug |

## Import Existing Agent Memories

Migrate existing instructions and memories from Claude Code, Codex, Grok Build, Cursor, or Markdown trees using `pnpm import-memories`:

```bash
# Preview & Zod-validate offline (auto-detects adapter)
pnpm import-memories -- --source ~/.claude/projects --dry-run

# Import over MCP HTTP (works with Docker self-hosted or managed cloud — no DB creds needed)
ENGRAM_URL=http://localhost:8787/mcp ENGRAM_API_KEY=sk_... \
  pnpm import-memories -- --from claude-code --source ~/.claude/projects

# Explicit adapters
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

Transport auto-selects **MCP HTTP** when `ENGRAM_URL` / `--url` is set, otherwise **direct DB** (`DATABASE_APP_URL` / `DATABASE_URL`). Imports are idempotent via logical-key upsert and content-hash lesson deduplication; oversized sections automatically split into `part-N` entries.

## Architecture & Security

```
skills/shared-memory/SKILL.md   # Agent skill SSOT (synced into apps/mcp/skills)
packages/core/                  # Domain types, Zod schemas, auth, withTenantTx, ops
apps/mcp/                       # Stateless Hono Streamable HTTP MCP server (Node / Docker / Vercel)
apps/web/                       # Next.js App Router dashboard + Better Auth OAuth 2.1 AS
scripts/                        # Migrator, embedding backfill, coding-agent memory importers
db/migrations/                  # PostgreSQL DDL + FORCE RLS (+ Better Auth / OAuth tables)
tests/                          # RLS isolation gates, MCP HTTP e2e, importer & dashboard tests
```

- **Database-enforced multi-tenancy**: `projects`, `memories`, `memory_revisions`, and `usage_monthly` use `FORCE ROW LEVEL SECURITY`. Every runtime query runs via `withTenantTx`, setting `app.workspace_id`, `app.user_id`, `app.allow_user_read`, and `app.allow_user_write` with `set_config(..., true)` (transaction-local, safe under PgBouncer / Supavisor).
- **Scoped credentials**: API keys are stored as SHA-256 hashes only (`sk_…` shown once). Personal lesson writes (`scope=user`) are enforced by RLS and disabled by default on OAuth tokens.
- **Dual-auth (`AUTH_MODE=dual`)**: accepts both opaque API keys and Better Auth OAuth 2.1 JWTs (verified via JWKS, `/.well-known/oauth-protected-resource`, RFC 9728).
- **Optional embeddings**: disabled by default (`embeddings_mode=none`, pure FTS). Schema uses `halfvec(1536)` — use a **1536-dim** model (e.g. `openai/text-embedding-3-small` or a 1536-dim Ollama/TEI model; 768-dim models such as `nomic-embed-text` are incompatible).

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Docker Compose Postgres admin credentials (use URL-safe passwords) |
| `ENGRAM_APP_PASSWORD` | Password for the non-superuser `engram_app` RLS role |
| `ALLOW_SIGNUPS` | Web signup toggle (`true` default; `false`/`0`/`no`/`off` disables registrations) |
| `DATABASE_URL` | Admin / migrations (and Better Auth adapter) |
| `DATABASE_APP_URL` | Non-superuser app pool (**required** in production / Vercel) |
| `BETTER_AUTH_SECRET` | Session signing secret (required in production) |
| `BETTER_AUTH_URL` / `NEXT_PUBLIC_APP_URL` | Public origin of `apps/web` |
| `PORT` / `HOST` | Standalone server listen address (default `8787` / `0.0.0.0`) |
| `PG_POOL_MAX` | Optional pool size (default `5` on serverless) |
| `SKIP_MIGRATE` | Docker entrypoint: `1` skips migrations when Compose `migrate` service ran them |
| `SKILLS_DIR` | Override skills root (default `apps/mcp/skills` after sync) |
| `EMBEDDING_BASE_URL` / `EMBEDDING_MODEL` / `EMBEDDING_API_KEY` | Optional OpenAI-compatible embeddings (1536-dim for `halfvec(1536)`) |
| `AUTH_MODE` | `api_key` (default in direct dev; `dual` in Compose) \| `dual` \| `oauth` |
| `OAUTH_ISSUER` | Better Auth / OIDC issuer origin (no `/api/auth`) |
| `OAUTH_JWKS_URL` | JWKS URL for access-token verification |
| `OAUTH_AUDIENCE` | Expected JWT `aud` (defaults to `MCP_RESOURCE_URL`) |
| `MCP_RESOURCE_URL` | RFC 9728 resource identifier (and default JWT `aud`), e.g. `https://engram.example.com/mcp` |

## Deploy on Vercel

Deploy as two Vercel projects from the same monorepo (Node.js 22.x) sharing one PostgreSQL database (`pgvector`):

| Service | Root Directory | Framework | One-Click Deploy |
| --- | --- | --- | --- |
| **MCP Server** | `apps/mcp` | `Other` | [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FGiack%2Fengram&root-directory=apps%2Fmcp&project-name=engram-mcp&repository-name=engram&env=DATABASE_APP_URL%2CAUTH_MODE%2COAUTH_ISSUER%2COAUTH_JWKS_URL%2CMCP_RESOURCE_URL&envDescription=PostgreSQL+non-superuser+app+URL+and+OAuth+2.1+settings+for+the+Engram+MCP+server&envLink=https%3A%2F%2Fgithub.com%2FGiack%2Fengram%23environment-variables) |
| **Web Dashboard & OAuth 2.1 AS** | `apps/web` | `Next.js` | [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FGiack%2Fengram&root-directory=apps%2Fweb&project-name=engram-web&repository-name=engram&env=DATABASE_APP_URL%2CDATABASE_URL%2CBETTER_AUTH_SECRET%2CBETTER_AUTH_URL%2CNEXT_PUBLIC_APP_URL%2COAUTH_ISSUER%2CMCP_RESOURCE_URL%2CALLOW_SIGNUPS&envDescription=PostgreSQL+URLs%2C+Better+Auth+secret%2C+and+public+origins+for+the+Engram+Web+Dashboard+and+OAuth+2.1+AS&envLink=https%3A%2F%2Fgithub.com%2FGiack%2Fengram%23environment-variables) |

1. **MCP Server (`apps/mcp`)** — env: `DATABASE_APP_URL`, `AUTH_MODE=dual`, `OAUTH_ISSUER=https://engram-web.example.com`, `OAUTH_JWKS_URL=https://engram-web.example.com/api/auth/jwks`, `MCP_RESOURCE_URL=https://engram.example.com/mcp`.
2. **Web Dashboard & OAuth AS (`apps/web`)** — env: `DATABASE_APP_URL`, optional `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL=https://engram-web.example.com`, `NEXT_PUBLIC_APP_URL=https://engram-web.example.com`, `OAUTH_ISSUER=https://engram-web.example.com`, `MCP_RESOURCE_URL=https://engram.example.com/mcp`, `ALLOW_SIGNUPS=true`.

> **Tip:** Both buttons clone the full monorepo so `cd ../..` workspace builds work out of the box. After deploying the first app, you can either import your newly cloned repository a second time with the other Root Directory or use the second button.

Apply database migrations with `pnpm db:migrate` (or trigger `.github/workflows/migrate.yml` manually via `workflow_dispatch` after setting your `DATABASE_URL` GitHub Actions secret).

## Local Development & Tests

```bash
cp .env.example .env
corepack enable
pnpm install --frozen-lockfile

export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test
export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test

pnpm build
pnpm typecheck
pnpm test
pnpm benchmark   # Engram vs flat MEMORY.md (see benchmarks/README.md)
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

### Benchmarks

Reproducible **Engram vs flat `MEMORY.md`** measurements (bootstrap tokens, retrieval quality, expired/isolation leaks, latency) live under [`benchmarks/`](benchmarks/README.md). Run `pnpm benchmark` against the same test Postgres as `pnpm test`.

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).

For commercial licensing or managed cloud hosting inquiries, contact the repository maintainers.
