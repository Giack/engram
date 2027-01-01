# Engram vs flat `MEMORY.md` benchmarks

Reproducible, deterministic comparison of **Engram’s 2-layer progressive disclosure** (`memory_get_brief` → `memory_search` → `memory_get`) against a flat `MEMORY.md` baseline (concatenate everything into one markdown file + substring/grep ranking).

## Principles

- **Data shapes first** — shared TypeScript types in `types.ts`; corpus + ground truth in `dataset.ts`.
- **Honest & falsifiable** — report where Engram wins *and* where `MEMORY.md` wins (tiny corpora, exact substring hits, etc.). Never cherry-pick.
- **Deterministic** — fixed seed (`BENCHMARK_SEED`), identical scale targets (20 / 100 / 500), curated golden memories + eval queries. Offline embeddings are a stable hash bag-of-words (not OpenAI-quality).

## Quickstart

Same Postgres setup as `pnpm test` (pgvector with `halfvec`, `engram_admin` + `engram_app` roles):

```bash
export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test
export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test

pnpm benchmark                 # all tiers, offline embeddings, Markdown table
pnpm benchmark -- --tier=small
pnpm benchmark -- --json
pnpm benchmark -- --live-embeddings   # needs AI_GATEWAY_API_KEY or OPENAI_API_KEY
```

If the database is unreachable, the runner exits with clear setup instructions (exit code 2).

## What is measured

| Metric | MEMORY.md | Engram |
| --- | --- | --- |
| Session bootstrap tokens | Per-project flat dump (shared lessons + project context) | `getBrief(detail=compact, format=markdown)` |
| Per-query retrieval tokens | Full flat dump still in context | brief + search hit list + `get(top-3)` bodies |
| Recall@5 / MRR | Substring / token-overlap ranking | Real hybrid search (FTS + optional vectors) |
| False-positive rate | Hits on out-of-domain queries | Same |
| Expired-memory leaks | Flat file keeps expired rows | Default search/get exclude `expires_at <= now()` |
| Cross-project leaks | Per-project dump still includes shared traps if present | `allowed_project_ids` isolation |
| Latency p50 / p95 | In-process string scan | Local Postgres ops |

Token estimates use Engram’s `estimateTokens` (~4 chars/token), the same helper as brief budgeting.

## Dataset

Three projects in one workspace: `backend-api`, `web-dashboard`, `mobile-app`.

- **Golden memories** — status/handoff, architecture, runbooks, lessons (`fact` / `decision` / `preference` / `incident` / `note`), expired traps, cross-project secret trap.
- **Fillers** — deterministic templates pad to Small (20) / Medium (100) / Large (500).
- **~20 eval queries** covering exact lookup, multi-word NL (FTS OR fallback), semantic paraphrase, negatives, expired exclusion, and allowlist isolation.

## Limitations (read these)

1. **Offline embeddings ≠ production.** Hash bag-of-words + topic bridges only prove the vector path is wired; use `--live-embeddings` for real quality numbers.
2. **`MEMORY.md` is a strong baseline for tiny repos.** With &lt;10 short notes, loading the whole file can beat progressive disclosure on absolute tokens and exact substring Recall@5. That is expected and reported when it happens.
3. **Single-machine latency** on local Postgres — not a cloud multi-region SLA claim.
4. **Synthetic corpus** — realistic engineering topics, not a customer’s production memory graph.
5. The runner **resets the test database** (`DROP SCHEMA public CASCADE`) like the Vitest harness. Do not point it at production.

## Layout

```
benchmarks/
  types.ts          # shared shapes
  dataset.ts        # corpus + eval queries
  metrics.ts        # Recall@5, MRR, FPR, percentiles
  embeddings.ts     # offline hash + live provider
  memory-md.ts      # flat file baseline
  seed.ts           # Postgres seed via @engram/core
  engram-runner.ts  # brief + search + get
  format.ts         # Markdown / JSON report
  run.ts            # CLI entry (pnpm benchmark)
  README.md
```

Unit tests for dataset integrity + metric math live in `tests/benchmarks.test.ts` (no DB required).

## Sample output (shape)

```markdown
### small (25 memories)

| Metric | MEMORY.md | Engram | Δ |
| --- | ---: | ---: | ---: |
| Session bootstrap tokens | … | … | +…% |
| Per-query retrieval tokens (avg) | … | … | +…% |
| Recall@5 | … | … |  |
| MRR | … | … |  |
| False-positive rate (negatives) | … | … |  |
| Expired-memory leaks | … | 0 |  |
| Cross-project leaks | … | 0 |  |
| Latency p50 / p95 (ms) | … / … | … / … |  |
```

Numbers above are placeholders — run `pnpm benchmark` for measured values on your machine.
