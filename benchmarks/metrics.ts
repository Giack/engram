/**
 * Honest, falsifiable metric helpers. No smoothing that hides failures.
 */

import { estimateTokens } from "@engram/core";
import type {
  EvalQuery,
  LatencyStats,
  QualityStats,
  RankedHit,
  RetrievalResult,
} from "./types.js";

export { estimateTokens };

export function recallAtK(
  hits: RankedHit[],
  relevant: string[],
  k: number,
): number {
  if (relevant.length === 0) return 1; // vacuously perfect for negatives
  const top = new Set(
    hits
      .slice(0, k)
      .map((h) => h.corpus_id)
      .filter((id): id is string => Boolean(id)),
  );
  let hit = 0;
  for (const id of relevant) {
    if (top.has(id)) hit += 1;
  }
  return hit / relevant.length;
}

/** Mean reciprocal rank over the first relevant hit (0 if none). */
export function reciprocalRank(hits: RankedHit[], relevant: string[]): number {
  if (relevant.length === 0) return 1;
  const want = new Set(relevant);
  for (let i = 0; i < hits.length; i++) {
    const id = hits[i]?.corpus_id;
    if (id && want.has(id)) return 1 / (i + 1);
  }
  return 0;
}

export function falsePositiveOnNegative(hits: RankedHit[]): boolean {
  return hits.length > 0;
}

export function countLeaks(
  hits: RankedHit[],
  mustExclude: string[] | undefined,
): number {
  if (!mustExclude || mustExclude.length === 0) return 0;
  const banned = new Set(mustExclude);
  let n = 0;
  for (const h of hits) {
    if (h.corpus_id && banned.has(h.corpus_id)) n += 1;
  }
  return n;
}

export function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const idx = (p / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo]!;
  const w = idx - lo;
  return sortedAsc[lo]! * (1 - w) + sortedAsc[hi]! * w;
}

export function latencyStats(samplesMs: number[]): LatencyStats {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return {
    p50_ms: round1(percentile(sorted, 50)),
    p95_ms: round1(percentile(sorted, 95)),
    samples: sorted.length,
  };
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function pctReduction(baseline: number, improved: number): number {
  if (baseline <= 0) return 0;
  return round2(((baseline - improved) / baseline) * 100);
}

export function aggregateQuality(
  results: RetrievalResult[],
  queries: EvalQuery[],
): QualityStats {
  const byId = new Map(queries.map((q) => [q.id, q]));
  let recallSum = 0;
  let mrrSum = 0;
  let ranked = 0;
  let negatives = 0;
  let fp = 0;
  let expiredLeaks = 0;
  let crossLeaks = 0;

  for (const r of results) {
    const q = byId.get(r.query_id);
    if (!q) continue;

    expiredLeaks += r.leaked_expired ?? countLeaks(r.hits, q.kind === "expired" ? q.must_exclude : undefined);
    crossLeaks +=
      r.leaked_cross_project ??
      countLeaks(r.hits, q.kind === "isolation" ? q.must_exclude : undefined);

    if (q.kind === "negative") {
      negatives += 1;
      if (falsePositiveOnNegative(r.hits)) fp += 1;
      continue;
    }

    if (q.kind === "expired" || (q.kind === "isolation" && q.relevant.length === 0)) {
      // Treated as ranked-empty expectations: recall/MRR vacuous; leaks tracked above.
      ranked += 1;
      recallSum += recallAtK(r.hits, q.relevant, 5);
      mrrSum += reciprocalRank(r.hits, q.relevant);
      continue;
    }

    ranked += 1;
    recallSum += recallAtK(r.hits, q.relevant, 5);
    mrrSum += reciprocalRank(r.hits, q.relevant);
  }

  return {
    recall_at_5: ranked === 0 ? 0 : round2(recallSum / ranked),
    mrr: ranked === 0 ? 0 : round2(mrrSum / ranked),
    false_positive_rate: negatives === 0 ? 0 : round2(fp / negatives),
    expired_leak_count: expiredLeaks,
    cross_project_leak_count: crossLeaks,
    query_count: results.length,
    ranked_query_count: ranked,
    negative_query_count: negatives,
  };
}

export function avg(nums: number[]): number {
  if (nums.length === 0) return 0;
  return round1(nums.reduce((a, b) => a + b, 0) / nums.length);
}
