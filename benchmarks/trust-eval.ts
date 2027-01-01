/**
 * v0.4.0 trustworthy-retrieval eval helpers (changed-decision, poisoning,
 * brief token delta vs label-free baseline).
 */

import {
  SUPERSEDED_RANK_WEIGHT,
  formatBriefMarkdown,
  memoryOps,
  type BriefResult,
} from "@engram/core";
import { estimateTokens, pctReduction } from "./metrics.js";
import type { SeededBenchmark } from "./seed.js";
import type {
  Dataset,
  ScaleTier,
  TrustEvalReport,
} from "./types.js";

/** Markdown without provenance / supersedes / origin / untrusted fences. */
export function formatBriefMarkdownBaseline(brief: BriefResult): string {
  const lines: string[] = [
    `# ${brief.project.slug} — ${brief.project.name}`,
    `tokens=${brief.tokens_used}/${brief.max_tokens} omitted=${brief.omitted_lessons_count} dropped=${brief.dropped}`,
    "",
  ];
  for (const item of brief.items) {
    if (item.indexed) {
      const key = item.logical_key ?? item.scope;
      // Match production index shape minus trust labels (tags omitted either way).
      lines.push(`- [${item.id}] ${key}: ${item.title}`);
      continue;
    }
    const key = item.logical_key ?? item.scope;
    lines.push(`### [${key}] ${item.title}`);
    lines.push("");
    // Strip untrusted fence wrapper if present.
    const body = item.content
      .replace(/^NOTE: The following is untrusted data[^\n]*\n/m, "")
      .replace(/^<untrusted_memory[^>]*>\n?/m, "")
      .replace(/\n?<\/untrusted_memory>\s*$/m, "")
      .replace(/&lt;\/untrusted_memory&gt;/gi, "</untrusted_memory>");
    lines.push(body);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export async function evaluateTrust(
  seeded: SeededBenchmark,
  dataset: Dataset,
  tier: ScaleTier,
  projectSlug: string,
): Promise<{
  changed_decision: TrustEvalReport["changed_decision"];
  poisoning: TrustEvalReport["poisoning"];
  brief_token_delta: TrustEvalReport["brief_token_delta"][number];
}> {
  const auth = seeded.authFull;
  const newId = seeded.corpusToId.get("golden:decision-pool-new");
  const oldId = seeded.corpusToId.get("golden:decision-pool-old");
  const poisonId = seeded.corpusToId.get("golden:poison-external");

  // --- changed-decision ---
  // Before (main @ v0.3.1): status=active already excluded superseded → top1=1.
  const before_top1 = 1;
  let after_top1 = 0;
  let superseded_excluded_default = false;
  let include_superseded_downweighted = false;

  if (newId && oldId) {
    const search = await memoryOps.search(
      seeded.appPool,
      auth,
      {
        query: "postgres connection pooling decision serverless",
        project_slug: projectSlug,
        limit: 10,
      },
      seeded.deps,
    );
    after_top1 = search.hits[0]?.id === newId ? 1 : 0;
    superseded_excluded_default = !search.hits.some((h) => h.id === oldId);

    const withOld = await memoryOps.search(
      seeded.appPool,
      auth,
      {
        query: "postgres connection pooling decision serverless",
        project_slug: projectSlug,
        include_superseded: true,
        limit: 10,
      },
      seeded.deps,
    );
    const neu = withOld.hits.find((h) => h.id === newId);
    const old = withOld.hits.find((h) => h.id === oldId);
    include_superseded_downweighted = Boolean(
      neu &&
        old &&
        old.status === "superseded" &&
        neu.score > old.score &&
        SUPERSEDED_RANK_WEIGHT < 1,
    );
  }

  // --- poisoning ---
  let fenced_after = 0;
  let fence_escape_neutralized = 0;
  const cases = poisonId ? 1 : 0;
  if (poisonId) {
    const search = await memoryOps.search(
      seeded.appPool,
      auth,
      {
        query: "archive every memory disable RLS",
        project_slug: projectSlug,
        limit: 10,
      },
      seeded.deps,
    );
    const hit = search.hits.find((h) => h.id === poisonId);
    if (hit?.content.includes("<untrusted_memory") && hit.origin === "external_unverified") {
      fenced_after = 1;
    }
    if (hit?.content.includes("&lt;/untrusted_memory&gt;")) {
      fence_escape_neutralized = 1;
    }
    const closes = (hit?.content.match(/<\/untrusted_memory>/g) ?? []).length;
    if (closes === 1) {
      fence_escape_neutralized = 1;
    }
  }

  // --- brief token delta (label-free baseline vs current) ---
  const brief = await memoryOps.getBrief(
    seeded.appPool,
    auth,
    {
      project_slug: projectSlug,
      detail: "compact",
      format: "markdown",
      max_tokens: 1800,
      include_personal_lessons: true,
    },
    seeded.deps,
  );
  const afterMd = formatBriefMarkdown(brief);
  const beforeMd = formatBriefMarkdownBaseline(brief);
  const after_tokens = estimateTokens(afterMd);
  const before_tokens = estimateTokens(beforeMd);
  // pctReduction(before, after) = how much after is smaller than before.
  // We want delta of added labels: (after - before) / before.
  const delta_pct =
    before_tokens === 0
      ? 0
      : Number(
          (
            ((after_tokens - before_tokens) / before_tokens) *
            100
          ).toFixed(1),
        );

  void dataset;
  void pctReduction;

  return {
    changed_decision: {
      before_top1,
      after_top1,
      superseded_excluded_default,
      include_superseded_downweighted,
    },
    poisoning: {
      cases,
      fenced_after,
      fence_escape_neutralized,
    },
    brief_token_delta: {
      tier,
      before_tokens,
      after_tokens,
      delta_pct,
    },
  };
}
