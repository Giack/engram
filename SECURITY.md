# Security Policy

## Reporting a Vulnerability

Please **do not** open public GitHub issues for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories:
https://github.com/Giack/engram/security/advisories/new

Include as much detail as possible to help reproduce and assess the issue (affected component, steps to reproduce, impact, and any suggested fix).

## Security Architecture Overview

Engram is designed around defense-in-depth multi-tenant isolation:

- **PostgreSQL `FORCE ROW LEVEL SECURITY`**: Tenant isolation is enforced at the database layer on `projects`, `memories`, `memory_revisions`, and `usage_monthly`. The runtime pool uses a non-superuser role (`engram_app`) with `NOBYPASSRLS`.
- **Transaction-local tenant context**: `withTenantTx` sets `app.workspace_id`, `app.user_id`, `app.allow_user_read`, and `app.allow_user_write` using `set_config(..., true)` inside `BEGIN`/`COMMIT` so pooled connections (PgBouncer / Supavisor) cannot leak tenant state across requests.
- **API keys**: Stored as SHA-256 hashes only (`api_keys.key_hash`). Raw secrets (`sk_…`) are shown once on mint and never logged.
- **OAuth 2.1 / MCP**: Uses PKCE (`S256`), RFC 8414 / RFC 9728 discovery metadata, Dynamic Client Registration, and EdDSA JWKS verification. Personal lesson writes (`scope='user'`) stay API-key gated by default on OAuth tokens.
- **Private self-hosting**: Set `ALLOW_SIGNUPS=false` after creating your initial account to disable public registration.

## Supported Versions

Security fixes are applied to the latest commit on `main` and the latest published release tag.
