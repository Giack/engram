# Contributing to Engram

Thanks for your interest in contributing to Engram!

By participating in this project, you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md).
For security vulnerabilities, please **do not** open a public issue — report them privately as described in [SECURITY.md](SECURITY.md).

For large architectural or behavior changes, please open an issue first to discuss the design before submitting a pull request.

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
- Keep `FORCE ROW LEVEL SECURITY` enabled on all tenant tables and preserve non-superuser `engram_app` (`NOBYPASSRLS`) tenant isolation; ensure grants apply to `engram_app`.

## Commit Conventions

Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles:

- `feat`: new feature
- `fix`: bug fix
- `docs`: documentation changes
- `chore`: tooling, dependencies, or repository maintenance
- `test`: adding or updating tests
- `refactor`: code refactoring without behavior changes

Optional scopes are encouraged (e.g. `feat(core): ...`, `fix(mcp): ...`, `fix(web): ...`, `chore(ci): ...`).

## Git & Pull Requests

- All changes to `main` must go through a **Pull Request** — direct pushes and force-pushes are blocked.
- Keep history **linear**; PRs are merged via **Squash and merge** (preferred) or **Rebase and merge** (merge commits are disabled).
- Keep your PR branch up to date with `main` before merging (`git rebase origin/main` or GitHub's **Update branch** button).
- Make sure the required GitHub Actions check **`verify`** (from `.github/workflows/ci.yml`: `sh -n db/docker/init-roles.sh`, `pnpm build`, `pnpm typecheck`, and `pnpm test`) passes on your PR.
- Pull requests require review approval from a code owner (`@Giack`) and all review conversations resolved before merging.
- Add or update unit/integration tests for behavior changes.
- Never commit secrets, `.env*` files (other than `.env.example`), or personal credentials.

## License

By contributing to Engram, you agree that your contributions will be licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).
