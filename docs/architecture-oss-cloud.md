# OSS vs Managed Cloud Architecture

Engram keeps its open-source core (`Apache-2.0`) 100% self-hostable with zero cloud dependencies, Stripe SDKs, or artificial lock-in. Managed-cloud concerns (plan quotas, per-tenant rate limiting, and billing webhooks) are isolated behind pluggable interfaces in `@engram/core` that default to zero-overhead no-ops.

## Edition Switch (`ENGRAM_EDITION`)

| Value | Default | Quotas | Rate Limiter | Billing |
| --- | --- | --- | --- | --- |
| `selfhosted` | Yes | `NoopQuotaEnforcer` (unlimited, zero DB queries) | `NoopRateLimiter` (unlimited) | `NoopBillingAdapter` (`501 billing_disabled`) |
| `cloud` | No | `PlanQuotaEnforcer` (backed by existing tables) | `InMemorySlidingWindowRateLimiter` (or injected distributed limiter) | Custom `BillingAdapter` (e.g. Stripe) |

Invalid values fail fast with `EngramError("misconfigured", ..., 500)`.

## Plan Tier Limits (`PLAN_LIMITS`)

| Plan | Active Memories | Workspaces / User | Seats / Workspace | Monthly Tool Calls | Monthly Embeddings | Requests / Min |
| --- | --- | --- | --- | --- | --- | --- |
| `free` | 500 | 1 | 1 | 5,000 | 1,000 | 60 |
| `pro` | 10,000 | 3 | 3 | 100,000 | 25,000 | 300 |
| `team` | 100,000 | 10 | 25 | 1,000,000 | 250,000 | 1,200 |
| `enterprise` | unlimited | unlimited | unlimited | unlimited | unlimited | unlimited |

Limits can be overridden when constructing `PlanQuotaEnforcer` or `InMemorySlidingWindowRateLimiter`.

## Extension Contracts (`@engram/core`)

1. **`QuotaEnforcer`** (`packages/core/src/quotas.ts`)
   - Enforces `active_memories`, `workspaces_per_user`, `seats_per_workspace`, `monthly_tool_calls`, and `monthly_embeddings`.
   - Reuses existing tables (`workspaces.plan`, `memories`, `workspace_members`, `usage_monthly`).
   - Wired into:
     - `memoryOps.upsertContext` (new inserts only; updating an existing logical key always succeeds) and `memoryOps.saveLesson` (`scope = 'workspace'`).
     - `monthly_embeddings` check before calling the embedding provider (gracefully falls back to FTS when exceeded without failing writes).
     - `apps/mcp` `tools/call` handler (`monthly_tool_calls`).

2. **`RateLimiter`** (`packages/core/src/rate-limit.ts`)
   - Per-tenant sliding window (`tenantId`, `bucket: "mcp" | "api"`, optional `plan`, `cost`).
   - Single-instance cloud default: `InMemorySlidingWindowRateLimiter`.
   - Multi-instance cloud deployments inject a Redis/KV implementation via:
     - `createApp({ pool, rateLimiter, quotas })` in `apps/mcp`
     - `registerCloudExtensions({ rateLimiter, quotaEnforcer, billingAdapter })` in `apps/web`

3. **`BillingAdapter`** (`packages/core/src/billing.ts`)
   - Provider-agnostic contract for customer/subscription lookup, checkout/portal sessions, and webhook signature verification + handling.
   - Ships with pure Stripe price-mapping helpers (`resolveStripePriceMapFromEnv`, `planFromStripePriceId`) without bundling the Stripe SDK.
   - Exposed at `POST /api/billing/webhook` (public route in `middleware.ts`, authenticated strictly via webhook signature).

## HTTP & MCP Error / Header Contracts

| Condition | Status | Body / JSON-RPC Code | Headers |
| --- | --- | --- | --- |
| Quota exceeded | `402` (or MCP `isError: true`) | `{ code: "quota_exceeded", message }` | — |
| Rate limit exceeded | `429` | HTTP `{ error: { code: "rate_limited", message } }` / MCP JSON-RPC `-32029` | `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After` |
| Billing disabled | `501` | `{ error: { code: "billing_disabled", message } }` | — |

Allowed cloud responses also include `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`. Self-hosted responses omit rate-limit headers entirely.
