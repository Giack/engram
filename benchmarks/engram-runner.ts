/**
 * Engram 2-layer progressive disclosure runner against real @engram/core ops.
 */

import {
  authenticateBearer,
  formatBriefMarkdown,
  formatMemoriesMarkdown,
  memoryOps,
  type AuthContext,
} from "@engram/core";
import { countLeaks, estimateTokens } from "./metrics.js";
import type { SeededBenchmark } from "./seed.js";
import type {
  BootstrapResult,
  Dataset,
  EvalQuery,
  RankedHit,
  RetrievalResult,
  ScaleTier,
} from "./types.js";

function idToCorpus(
  corpusToId: Map<string, string>,
): Map<string, string> {
  const inv = new Map<string, string>();
  for (const [corpus, id] of corpusToId) inv.set(id, corpus);
  return inv;
}

export async function engramBootstrap(
  seeded: SeededBenchmark,
  tier: ScaleTier,
  projectSlug: string,
  memoryCount: number,
): Promise<BootstrapResult> {
  const t0 = performance.now();
  const brief = await memoryOps.getBrief(
    seeded.appPool,
    seeded.authFull,
    {
      project_slug: projectSlug,
      detail: "compact",
      format: "markdown",
      max_tokens: 1800,
      include_personal_lessons: true,
    },
    seeded.deps,
  );
  const markdown = formatBriefMarkdown(brief);
  const latency_ms = performance.now() - t0;
  return {
    system: "engram",
    tier,
    tokens: estimateTokens(markdown),
    latency_ms,
    memory_count: memoryCount,
    detail: `compact markdown · items=${brief.items.length} omitted_lessons=${brief.omitted_lessons_count}`,
  };
}

async function authForQuery(
  seeded: SeededBenchmark,
  query: EvalQuery,
): Promise<AuthContext> {
  if (!query.allowlist_project_slug) return seeded.authFull;
  const raw = seeded.allowlistKeys.get(query.allowlist_project_slug);
  if (!raw) {
    throw new Error(
      `missing allowlist key for ${query.allowlist_project_slug}`,
    );
  }
  return authenticateBearer(seeded.appPool, `Bearer ${raw}`);
}

/**
 * Progressive disclosure path: brief + search + get(top-3).
 * Tokens = sum of markdown payloads an agent would load for this turn.
 */
export async function engramRetrieve(
  seeded: SeededBenchmark,
  dataset: Dataset,
  query: EvalQuery,
): Promise<RetrievalResult> {
  const auth = await authForQuery(seeded, query);
  const inv = idToCorpus(seeded.corpusToId);
  const t0 = performance.now();

  const brief = await memoryOps.getBrief(
    seeded.appPool,
    auth,
    {
      project_slug: query.project_slug,
      detail: "compact",
      format: "markdown",
      max_tokens: 1800,
      include_personal_lessons: true,
      task_hint: query.query,
    },
    seeded.deps,
  );
  const briefMd = formatBriefMarkdown(brief);

  const search = await memoryOps.search(
    seeded.appPool,
    auth,
    {
      query: query.query,
      project_slug: query.project_slug,
      limit: 10,
      include_expired: false,
    },
    seeded.deps,
  );

  const top3 = search.hits.slice(0, 3).map((h) => h.id);
  let getMd = "memories=0\n";
  if (top3.length > 0) {
    const got = await memoryOps.get(seeded.appPool, auth, {
      ids: top3,
      format: "markdown",
    });
    getMd = formatMemoriesMarkdown(got.memories);
  }

  const latency_ms = performance.now() - t0;

  // Ranked list for quality metrics uses search order (ids → corpus).
  const hits: RankedHit[] = search.hits.map((h) => ({
    corpus_id: inv.get(h.id) ?? null,
    title: h.title,
    content: h.content,
    score: h.score,
  }));

  const tokens =
    estimateTokens(briefMd) +
    estimateTokens(
      search.hits
        .map((h) => `- [${h.id}] ${h.title} (${h.score.toFixed(4)})`)
        .join("\n"),
    ) +
    estimateTokens(getMd);

  const leaked_expired = countLeaks(
    hits,
    query.kind === "expired" ? query.must_exclude : undefined,
  );
  const leaked_cross_project = countLeaks(
    hits,
    query.kind === "isolation" ? query.must_exclude : undefined,
  );

  // Also check brief items for isolation traps under allowlisted keys.
  if (query.kind === "isolation" && query.must_exclude) {
    for (const item of brief.items) {
      const corpus = inv.get(item.id);
      if (corpus && query.must_exclude.includes(corpus)) {
        // Count as leak if not already in search hits
        if (!hits.some((h) => h.corpus_id === corpus)) {
          // brief leak — add synthetic hit for leak accounting
          hits.push({
            corpus_id: corpus,
            title: item.title,
            content: item.content,
            score: 0,
          });
        }
      }
    }
  }

  void dataset; // dataset available for future diagnostics
  return {
    system: "engram",
    query_id: query.id,
    hits,
    tokens,
    latency_ms,
    leaked_expired,
    leaked_cross_project: countLeaks(
      hits,
      query.kind === "isolation" ? query.must_exclude : undefined,
    ) || leaked_cross_project,
  };
}
