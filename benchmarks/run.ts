#!/usr/bin/env tsx
/**
 * Reproducible Engram vs flat MEMORY.md benchmark runner.
 *
 *   pnpm benchmark
 *   pnpm benchmark -- --tier=small
 *   pnpm benchmark -- --live-embeddings
 *   pnpm benchmark -- --json > /tmp/bench.json
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertDatasetIntegrity,
  buildDataset,
} from "./dataset.js";
import { resolveBenchmarkEmbeddings } from "./embeddings.js";
import { engramBootstrap, engramRetrieve } from "./engram-runner.js";
import { formatReportJson, formatReportMarkdown } from "./format.js";
import {
  aggregateQuality,
  avg,
  countLeaks,
  latencyStats,
  pctReduction,
} from "./metrics.js";
import { indexMemoryMd, searchMemoryMd } from "./memory-md.js";
import { closeSeeded, seedBenchmark, seedBenchmarkPglite } from "./seed.js";
import { evaluateTrust } from "./trust-eval.js";
import type {
  BenchmarkReport,
  RetrievalResult,
  ScaleTier,
  TierReport,
  TrustEvalReport,
} from "./types.js";
import { SCALE_TARGETS } from "./types.js";

const ALL_TIERS: ScaleTier[] = ["small", "medium", "large"];

function parseArgs(argv: string[]): {
  tiers: ScaleTier[];
  live: boolean;
  pglite: boolean;
  json: boolean;
  out?: string;
  project: string;
} {
  let live = false;
  let pglite = false;
  let json = false;
  let out: string | undefined;
  let project = "backend-api";
  let tiers: ScaleTier[] | null = null;

  for (const arg of argv) {
    if (arg === "--live-embeddings") live = true;
    else if (arg === "--pglite") pglite = true;
    else if (arg === "--json") json = true;
    else if (arg.startsWith("--tier=")) {
      const t = arg.slice("--tier=".length) as ScaleTier;
      if (!SCALE_TARGETS[t]) {
        throw new Error(`unknown tier: ${t}`);
      }
      tiers = [t];
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg.startsWith("--project=")) {
      project = arg.slice("--project=".length);
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    }
  }
  return { tiers: tiers ?? ALL_TIERS, live, pglite, json, out, project };
}

function printHelp(): void {
  console.log(`Usage: pnpm benchmark -- [options]

Options:
  --tier=small|medium|large   Run a single scale tier (default: all)
  --pglite                    Use embedded in-memory PGLite (no Docker/Postgres needed)
  --live-embeddings           Use AI_GATEWAY_API_KEY / OPENAI_API_KEY provider
  --json                      Print JSON instead of Markdown
  --out=path                  Also write the report to a file
  --project=slug              Primary project for bootstrap (default: backend-api)
  -h, --help                  Show this help

Requires Postgres unless --pglite is passed (same as pnpm test):
  DATABASE_URL=postgres://engram_admin:…@127.0.0.1:5432/engram_test
  DATABASE_APP_URL=postgres://engram_app:…@127.0.0.1:5432/engram_test
`);
}

function dbUnavailableMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return [
    "Benchmark Postgres unavailable.",
    "",
    "Engram benchmarks use the same harness as `pnpm test`:",
    "  export DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test",
    "  export DATABASE_APP_URL=postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test",
    "",
    "Start pgvector Postgres (Docker Compose `db` service or local PG 16+ with",
    "halfvec), create the engram_app NOSUPERUSER NOBYPASSRLS role, then retry.",
    "",
    `Underlying error: ${msg}`,
  ].join("\n");
}

async function runTier(
  tier: ScaleTier,
  opts: {
    live: boolean;
    pglite: boolean;
    project: string;
    provider: ReturnType<typeof resolveBenchmarkEmbeddings>["provider"];
  },
): Promise<{
  report: TierReport;
  trust: Awaited<ReturnType<typeof evaluateTrust>>;
}> {
  const dataset = buildDataset(tier);
  assertDatasetIntegrity(dataset);

  const mdIndex = indexMemoryMd(dataset);
  const bootstrapMdTokens =
    mdIndex.projectTokens.get(opts.project) ?? mdIndex.workspaceTokens;

  const tMd0 = performance.now();
  // Touch document to include generation in bootstrap latency baseline.
  void mdIndex.projectMd.get(opts.project);
  const mdBootstrapLatency = performance.now() - tMd0;

  const seeded = opts.pglite
    ? await seedBenchmarkPglite(dataset, opts.provider)
    : await seedBenchmark(dataset, opts.provider);
  try {
    const engramBoot = await engramBootstrap(
      seeded,
      tier,
      opts.project,
      dataset.memories.length,
    );

    const trust = await evaluateTrust(
      seeded,
      dataset,
      tier,
      opts.project,
    );

    const mdResults: RetrievalResult[] = [];
    const engramResults: RetrievalResult[] = [];

    for (const q of dataset.queries) {
      const t0 = performance.now();
      // Isolation checks use the workspace-wide dump (one big MEMORY.md) —
      // per-project files isolate by construction and would hide the failure mode.
      const md = searchMemoryMd(dataset, q, {
        perProject: q.kind !== "isolation",
      });
      const mdLatency = performance.now() - t0;
      mdResults.push({
        system: "memory_md",
        query_id: q.id,
        hits: md.hits,
        tokens: md.tokens,
        latency_ms: mdLatency,
        leaked_expired: countLeaks(
          md.hits,
          q.kind === "expired" ? q.must_exclude : undefined,
        ),
        leaked_cross_project: countLeaks(
          md.hits,
          q.kind === "isolation" ? q.must_exclude : undefined,
        ),
      });

      const er = await engramRetrieve(seeded, dataset, q);
      engramResults.push(er);
    }

    const mdQuality = aggregateQuality(mdResults, dataset.queries);
    const engramQuality = aggregateQuality(engramResults, dataset.queries);

    return {
      report: {
        tier,
        memory_count: dataset.memories.length,
        bootstrap: {
          memory_md: {
            system: "memory_md",
            tier,
            tokens: bootstrapMdTokens,
            latency_ms: mdBootstrapLatency,
            memory_count: dataset.memories.length,
            detail: "per-project MEMORY.md (shared lessons + project context)",
          },
          engram: engramBoot,
          token_reduction_pct: pctReduction(
            bootstrapMdTokens,
            engramBoot.tokens,
          ),
        },
        per_query: {
          memory_md_avg_tokens: avg(mdResults.map((r) => r.tokens)),
          engram_avg_tokens: avg(engramResults.map((r) => r.tokens)),
          token_reduction_pct: pctReduction(
            avg(mdResults.map((r) => r.tokens)),
            avg(engramResults.map((r) => r.tokens)),
          ),
          memory_md_latency: latencyStats(mdResults.map((r) => r.latency_ms)),
          engram_latency: latencyStats(engramResults.map((r) => r.latency_ms)),
        },
        quality: {
          memory_md: mdQuality,
          engram: engramQuality,
        },
      },
      trust,
    };
  } finally {
    await closeSeeded(seeded);
  }
}

function buildNotes(report: BenchmarkReport): string[] {
  const notes: string[] = [
    ...(report.engine === "pglite"
      ? [
          "Engine: embedded PGLite (FTS-only, pgvector skipped); run without --pglite against Postgres + pgvector for hybrid vector + non-superuser FORCE RLS benchmarking.",
        ]
      : []),
    "Token estimates use Engram's estimateTokens (~4 chars/token), same as brief budgeting.",
    "MEMORY.md baseline keeps expired memories in the file (honest flat-file behavior).",
    "Engram path measures brief(compact markdown) + search hit list + get(top-3) bodies.",
    "Offline embeddings are deterministic hash bag-of-words with topic bridges — not OpenAI-quality; use --live-embeddings for production vectors.",
    "Negative FPR: any hit on an out-of-domain query counts as a false positive.",
  ];

  if (report.trust) {
    const cd = report.trust.changed_decision;
    notes.push(
      `Changed-decision top-1: before=${cd.before_top1.toFixed(2)} (main already excluded superseded) after=${cd.after_top1.toFixed(2)}; superseded excluded by default=${cd.superseded_excluded_default}; include_superseded down-weighted=${cd.include_superseded_downweighted}.`,
    );
    const p = report.trust.poisoning;
    notes.push(
      `Poisoning: ${p.fenced_after}/${p.cases} hits fenced after; fence-escape neutralized=${p.fence_escape_neutralized}/${p.cases}.`,
    );
    for (const d of report.trust.brief_token_delta) {
      notes.push(
        `Brief token delta (${d.tier}): ${d.before_tokens} → ${d.after_tokens} (${d.delta_pct >= 0 ? "+" : ""}${d.delta_pct}% from provenance/supersedes/origin labels).`,
      );
    }
  }

  for (const t of report.tiers) {
    if (t.bootstrap.token_reduction_pct < 0) {
      notes.push(
        `${t.tier}: MEMORY.md wins on bootstrap tokens (Engram brief larger than tiny flat dump) — expected for very small corpora.`,
      );
    }
    if (t.quality.memory_md.recall_at_5 > t.quality.engram.recall_at_5) {
      notes.push(
        `${t.tier}: MEMORY.md wins Recall@5 (${t.quality.memory_md.recall_at_5} > ${t.quality.engram.recall_at_5}) — substring over full dump can beat retrieval on tiny/exact corpora.`,
      );
    }
    if (
      t.per_query.memory_md_latency.p50_ms < t.per_query.engram_latency.p50_ms
    ) {
      notes.push(
        `${t.tier}: MEMORY.md wins on latency (p50 ${t.per_query.memory_md_latency.p50_ms}ms vs ${t.per_query.engram_latency.p50_ms}ms) — in-process scan vs Postgres round-trips.`,
      );
    }
    if (
      t.quality.engram.expired_leak_count === 0 &&
      t.quality.memory_md.expired_leak_count > 0
    ) {
      notes.push(
        `${t.tier}: Engram expired-memory leak count is 0; MEMORY.md leaked ${t.quality.memory_md.expired_leak_count} (flat file has no TTL filter).`,
      );
    }
  }
  return notes;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!args.pglite && !process.env["DATABASE_URL"] && !process.env["DATABASE_APP_URL"]) {
    console.error(dbUnavailableMessage(new Error("DATABASE_URL unset")));
    process.exit(2);
  }

  let embeddings: ReturnType<typeof resolveBenchmarkEmbeddings>;
  try {
    embeddings = resolveBenchmarkEmbeddings({ live: args.live });
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  }

  const tiers: TierReport[] = [];
  const trustDeltas: TrustEvalReport["brief_token_delta"] = [];
  let trustCore: Omit<TrustEvalReport, "brief_token_delta"> | null = null;
  try {
    for (const tier of args.tiers) {
      process.stderr.write(`Running tier=${tier}…\n`);
      const result = await runTier(tier, {
        live: args.live,
        pglite: args.pglite,
        project: args.project,
        provider: embeddings.provider,
      });
      tiers.push(result.report);
      trustDeltas.push(result.trust.brief_token_delta);
      if (!trustCore) {
        trustCore = {
          changed_decision: result.trust.changed_decision,
          poisoning: result.trust.poisoning,
        };
      }
    }
  } catch (err) {
    console.error(dbUnavailableMessage(err));
    process.exit(2);
  }

  const trust: TrustEvalReport | undefined = trustCore
    ? {
        ...trustCore,
        brief_token_delta: trustDeltas,
      }
    : undefined;

  const report: BenchmarkReport = {
    generated_at: new Date().toISOString(),
    engine: args.pglite ? "pglite" : "postgres",
    embeddings_mode: embeddings.mode,
    embedding_model: embeddings.model,
    tiers,
    trust,
    notes: [],
  };
  report.notes = buildNotes(report);

  const text = args.json
    ? formatReportJson(report)
    : formatReportMarkdown(report);

  if (args.out) {
    const path = resolve(args.out);
    writeFileSync(path, text, "utf8");
    process.stderr.write(`Wrote ${path}\n`);
  }
  process.stdout.write(text);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
