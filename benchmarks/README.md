# Engram vs flat `MEMORY.md` benchmarks

Reproducible, deterministic comparison of **Engram’s 2-layer progressive disclosure** (`memory_get_brief` → `memory_search` → `memory_get`) against a flat `MEMORY.md` baseline (concatenate everything into one markdown file + substring/grep ranking).

## Principles

- **Data shapes first** — shared TypeScript types in `types.ts`; corpus + ground truth in `dataset.ts`.
- **Honest & falsifiable** — report where Engram wins *and* where `MEMORY.md` wins (tiny corpora, exact substring hits, raw scan latency). Never cherry-pick.
- **Deterministic** — fixed seed (`BENCHMARK_SEED`), identical scale targets (25 / 100 / 500), curated golden memories + eval queries. Offline embeddings are a stable hash bag-of-words (not OpenAI-quality).

## Quickstart

### Zero-setup (embedded PGLite — no Docker or Postgres needed)

```bash
pnpm benchmark -- --pglite
pnpm benchmark -- --pglite --tier=small
pnpm benchmark -- --pglite --json
```

### Full Postgres + `pgvector` (hybrid vectors + non-superuser `FORCE RLS`)

Same Postgres setup as `pnpm test` (pgvector with `halfvec`, `engram_admin` + `engram_app` roles):

```bash
export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test
export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test

pnpm benchmark                 # all tiers, offline embeddings, Markdown table
pnpm benchmark -- --tier=small
pnpm benchmark -- --json
pnpm benchmark -- --live-embeddings   # needs AI_GATEWAY_API_KEY or OPENAI_API_KEY
```

If the database is unreachable (and `--pglite` is not passed), the runner exits with clear setup instructions (exit code 2).

## What is measured

| Metric | MEMORY.md | Engram |
| --- | --- | --- |
| Session bootstrap tokens | Per-project flat dump (shared lessons + project context) | `getBrief(detail=compact, format=markdown)` |
| Per-query retrieval tokens | Full flat dump still in context | brief + search hit list + `get(top-3)` bodies |
| Recall@5 / MRR | Substring / token-overlap ranking | Real hybrid search (FTS + optional vectors) |
| False-positive rate | Hits on out-of-domain queries | Same |
| Expired-memory leaks | Flat file keeps expired rows | Default search/get exclude `expires_at <= now()` |
| Cross-project leaks | Workspace-wide flat dump leaks sibling traps | `allowed_project_ids` isolation |
| Latency p50 / p95 | In-process string scan | Embedded PGLite or local Postgres ops |

Token estimates use Engram’s `estimateTokens` (~4 chars/token), the same helper as brief budgeting.

## Dataset

Three projects in one workspace: `backend-api`, `web-dashboard`, `mobile-app`.

- **Golden memories** — status/handoff, architecture, runbooks, lessons (`fact` / `decision` / `preference` / `incident` / `note`), expired traps, cross-project secret trap, supersession chain, and external poisoning trap (`origin=external_unverified`).
- **Fillers** — deterministic templates pad to Small (25) / Medium (100) / Large (500).
- **Eval queries** — exact lookup, multi-word NL (FTS OR fallback), semantic paraphrase, negatives, expired exclusion, allowlist isolation, changed-decision supersession, and poisoning fence checks.

## Limitations (read these)

1. **PGLite mode is FTS-only.** `pnpm benchmark -- --pglite` skips `pgvector` (`halfvec`) and runs as a single embedded owner connection; run against Postgres + `pgvector` to measure hybrid vector retrieval and non-superuser `FORCE RLS`.
2. **Offline embeddings ≠ production.** Hash bag-of-words + topic bridges only prove the vector path is wired; use `--live-embeddings` for real quality numbers.
3. **`MEMORY.md` is a strong baseline for tiny repos and raw latency.** With &lt;10 short notes it can fit in less space than a brief, and in-process string scans are sub-millisecond compared to DB round-trips.
4. **Synthetic corpus** — realistic engineering topics, not a customer’s production memory graph.
5. Without `--pglite`, the runner **resets the test database** (`DROP SCHEMA public CASCADE`) like the Vitest harness. Do not point it at production.

## Layout

```
benchmarks/
  types.ts          # shared shapes
  dataset.ts        # corpus + eval queries
  metrics.ts        # Recall@5, MRR, FPR, percentiles
  embeddings.ts     # offline hash + live provider
  memory-md.ts      # flat file baseline
  seed.ts           # Postgres & embedded PGLite seeding via @engram/core
  engram-runner.ts  # brief + search + get
  trust-eval.ts     # changed-decision, poisoning, label overhead
  format.ts         # Markdown / JSON report
  run.ts            # CLI entry (pnpm benchmark)
  README.md
```

Unit tests for dataset integrity + metric math live in `tests/benchmarks.test.ts` (no DB required).

## Measured output (`pnpm benchmark -- --pglite`)

Captured on `2027-01-01` (`engine: pglite`, FTS-only, `embeddings: offline-hash`):

### small (25 memories)

| Metric | MEMORY.md | Engram | Δ |
| --- | ---: | ---: | ---: |
| Session bootstrap tokens | 1236 | 343 | +72.3% |
| Per-query retrieval tokens (avg) | 1236.8 | 466.5 | +62.3% |
| Recall@5 | 0.87 | 0.89 | |
| MRR | 0.80 | 0.82 | |
| False-positive rate (negatives) | 0.67 | 0.00 | |
| Expired-memory leaks | 2 | 0 | |
| Cross-project leaks | 1 | 0 | |
| Latency p50 / p95 (ms) | 0.1 / 0.3 | 10.7 / 23.6 | |

### medium (100 memories)

| Metric | MEMORY.md | Engram | Δ |
| --- | ---: | ---: | ---: |
| Session bootstrap tokens | 5820 | 592 | +89.8% |
| Per-query retrieval tokens (avg) | 5908.9 | 733.1 | +87.6% |
| Recall@5 | 0.84 | 0.89 | |
| MRR | 0.77 | 0.79 | |
| False-positive rate (negatives) | 0.67 | 0.00 | |
| Expired-memory leaks | 2 | 0 | |
| Cross-project leaks | 1 | 0 | |
| Latency p50 / p95 (ms) | 0.2 / 0.3 | 7.1 / 8.7 | |

### large (500 memories)

| Metric | MEMORY.md | Engram | Δ |
| --- | ---: | ---: | ---: |
| Session bootstrap tokens | 29311 | 933 | +96.8% |
| Per-query retrieval tokens (avg) | 30415.7 | 1110.8 | +96.3% |
| Recall@5 | 0.84 | 0.84 | |
| MRR | 0.77 | 0.77 | |
| False-positive rate (negatives) | 0.67 | 0.00 | |
| Expired-memory leaks | 2 | 0 | |
| Cross-project leaks | 1 | 0 | |
| Latency p50 / p95 (ms) | 0.7 / 1.1 | 9.9 / 12.4 | |

### Trustworthy retrieval (v0.4.0)

- Changed-decision top-1: **1.00** (superseded excluded by default; `include_superseded` down-weighted)
- Poisoning: fenced **1/1**; fence-escape neutralized **1/1**

| Tier | Brief tokens (no labels) | Brief tokens (with labels) | Δ |
| --- | ---: | ---: | ---: |
| small | 313 | 343 | +9.6% |
| medium | 542 | 592 | +9.2% |
| large | 858 | 933 | +8.7% |
