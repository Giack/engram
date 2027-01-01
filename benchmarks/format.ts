import type { BenchmarkReport, TierReport } from "./types.js";
import { round1 } from "./metrics.js";

function fmtPct(n: number): string {
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(1)}%`;
}

export function formatTierMarkdown(t: TierReport): string {
  const lines: string[] = [];
  lines.push(`### ${t.tier} (${t.memory_count} memories)`);
  lines.push("");
  lines.push("| Metric | MEMORY.md | Engram | Δ |");
  lines.push("| --- | ---: | ---: | ---: |");
  lines.push(
    `| Session bootstrap tokens | ${t.bootstrap.memory_md.tokens} | ${t.bootstrap.engram.tokens} | ${fmtPct(t.bootstrap.token_reduction_pct)} |`,
  );
  lines.push(
    `| Per-query retrieval tokens (avg) | ${round1(t.per_query.memory_md_avg_tokens)} | ${round1(t.per_query.engram_avg_tokens)} | ${fmtPct(t.per_query.token_reduction_pct)} |`,
  );
  lines.push(
    `| Recall@5 | ${t.quality.memory_md.recall_at_5.toFixed(2)} | ${t.quality.engram.recall_at_5.toFixed(2)} | |`,
  );
  lines.push(
    `| MRR | ${t.quality.memory_md.mrr.toFixed(2)} | ${t.quality.engram.mrr.toFixed(2)} | |`,
  );
  lines.push(
    `| False-positive rate (negatives) | ${t.quality.memory_md.false_positive_rate.toFixed(2)} | ${t.quality.engram.false_positive_rate.toFixed(2)} | |`,
  );
  lines.push(
    `| Expired-memory leaks | ${t.quality.memory_md.expired_leak_count} | ${t.quality.engram.expired_leak_count} | |`,
  );
  lines.push(
    `| Cross-project leaks | ${t.quality.memory_md.cross_project_leak_count} | ${t.quality.engram.cross_project_leak_count} | |`,
  );
  lines.push(
    `| Latency p50 / p95 (ms) | ${t.per_query.memory_md_latency.p50_ms} / ${t.per_query.memory_md_latency.p95_ms} | ${t.per_query.engram_latency.p50_ms} / ${t.per_query.engram_latency.p95_ms} | |`,
  );
  lines.push("");
  return lines.join("\n");
}

export function formatReportMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [
    `# Engram vs MEMORY.md benchmark`,
    "",
    `Generated: ${report.generated_at}`,
    ...(report.engine ? [`Engine: **${report.engine}**`] : []),
    `Embeddings: **${report.embeddings_mode}** (\`${report.embedding_model}\`)`,
    "",
    "## Results",
    "",
  ];
  for (const t of report.tiers) {
    lines.push(formatTierMarkdown(t));
  }
  if (report.trust) {
    lines.push("## Trustworthy retrieval (v0.4.0)");
    lines.push("");
    const cd = report.trust.changed_decision;
    lines.push(
      `- Changed-decision top-1: before **${cd.before_top1.toFixed(2)}** → after **${cd.after_top1.toFixed(2)}** (superseded excluded default=${cd.superseded_excluded_default}; include_superseded down-weighted=${cd.include_superseded_downweighted})`,
    );
    const p = report.trust.poisoning;
    lines.push(
      `- Poisoning: fenced **${p.fenced_after}/${p.cases}**; fence-escape neutralized **${p.fence_escape_neutralized}/${p.cases}**`,
    );
    lines.push("");
    lines.push("| Tier | Brief tokens (no labels) | Brief tokens (with labels) | Δ |");
    lines.push("| --- | ---: | ---: | ---: |");
    for (const d of report.trust.brief_token_delta) {
      const sign = d.delta_pct > 0 ? "+" : "";
      lines.push(
        `| ${d.tier} | ${d.before_tokens} | ${d.after_tokens} | ${sign}${d.delta_pct}% |`,
      );
    }
    lines.push("");
  }
  if (report.notes.length) {
    lines.push("## Notes");
    lines.push("");
    for (const n of report.notes) lines.push(`- ${n}`);
    lines.push("");
  }
  return lines.join("\n");
}

export function formatReportJson(report: BenchmarkReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
