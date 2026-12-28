/**
 * Fast honesty checks for the benchmark suite (no Postgres required).
 */

import { describe, expect, it } from "vitest";
import {
  assertDatasetIntegrity,
  BENCHMARK_SEED,
  buildDataset,
  buildMemories,
  buildQueries,
  goldenMemories,
} from "../benchmarks/dataset.js";
import { HashBagOfWordsEmbeddingProvider } from "../benchmarks/embeddings.js";
import {
  countLeaks,
  falsePositiveOnNegative,
  percentile,
  recallAtK,
  reciprocalRank,
} from "../benchmarks/metrics.js";
import {
  buildProjectMemoryMd,
  buildWorkspaceMemoryMd,
  searchMemoryMd,
} from "../benchmarks/memory-md.js";
import { SCALE_TARGETS } from "../benchmarks/types.js";

describe("benchmark dataset", () => {
  it("golden corpus fits in the small tier", () => {
    expect(goldenMemories().length).toBeLessThanOrEqual(SCALE_TARGETS.small);
  });

  it("builds exact scale sizes deterministically", () => {
    for (const tier of ["small", "medium", "large"] as const) {
      const a = buildMemories(tier, BENCHMARK_SEED);
      const b = buildMemories(tier, BENCHMARK_SEED);
      expect(a.length).toBe(SCALE_TARGETS[tier]);
      expect(a.map((m) => m.corpus_id)).toEqual(b.map((m) => m.corpus_id));
      expect(a.map((m) => m.content)).toEqual(b.map((m) => m.content));
    }
  });

  it("passes integrity for every tier", () => {
    for (const tier of ["small", "medium", "large"] as const) {
      expect(() => assertDatasetIntegrity(buildDataset(tier))).not.toThrow();
    }
  });

  it("covers all required query kinds with ground-truth ids", () => {
    const queries = buildQueries();
    expect(queries.length).toBeGreaterThanOrEqual(15);
    const kinds = new Set(queries.map((q) => q.kind));
    for (const k of [
      "exact",
      "multiword",
      "semantic",
      "negative",
      "expired",
      "isolation",
    ]) {
      expect(kinds.has(k as never)).toBe(true);
    }
  });
});

describe("benchmark metrics", () => {
  it("computes Recall@5 and MRR honestly", () => {
    const hits = [
      { corpus_id: "a", title: "A", content: "", score: 3 },
      { corpus_id: "x", title: "X", content: "", score: 2 },
      { corpus_id: "b", title: "B", content: "", score: 1 },
    ];
    expect(recallAtK(hits, ["a", "b"], 5)).toBe(1);
    expect(recallAtK(hits, ["a", "b", "c"], 5)).toBeCloseTo(2 / 3);
    expect(reciprocalRank(hits, ["b"])).toBeCloseTo(1 / 3);
    expect(reciprocalRank(hits, ["missing"])).toBe(0);
  });

  it("flags false positives and leak counts", () => {
    expect(
      falsePositiveOnNegative([
        { corpus_id: "noise", title: "n", content: "", score: 1 },
      ]),
    ).toBe(true);
    expect(falsePositiveOnNegative([])).toBe(false);
    expect(
      countLeaks(
        [
          { corpus_id: "golden:expired-incident", title: "e", content: "", score: 1 },
          { corpus_id: "ok", title: "o", content: "", score: 1 },
        ],
        ["golden:expired-incident"],
      ),
    ).toBe(1);
  });

  it("percentile is monotonic", () => {
    const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(xs, 50)).toBe(5.5);
    expect(percentile(xs, 95)).toBeGreaterThan(percentile(xs, 50));
  });
});

describe("MEMORY.md baseline", () => {
  it("includes corpus markers and ranks exact symbols", () => {
    const ds = buildDataset("small");
    const md = buildWorkspaceMemoryMd(ds);
    expect(md).toContain("corpus_id=golden:db-url");
    expect(buildProjectMemoryMd(ds, "backend-api")).toContain("DATABASE_APP_URL");

    const q = ds.queries.find((x) => x.id === "exact-db-app-url")!;
    const { hits } = searchMemoryMd(ds, q);
    const topIds = hits.slice(0, 3).map((h) => h.corpus_id);
    expect(topIds).toContain("golden:db-url");
    // Title match should rank the dedicated lesson at #1 over status mentions.
    expect(hits[0]?.corpus_id).toBe("golden:db-url");
  });

  it("can leak expired memories (honest flat-file behavior)", () => {
    const ds = buildDataset("small");
    const q = ds.queries.find((x) => x.id === "expired-outage")!;
    const { hits } = searchMemoryMd(ds, q);
    expect(hits.some((h) => h.corpus_id === "golden:expired-incident")).toBe(
      true,
    );
  });
});

describe("offline hash embeddings", () => {
  it("is deterministic and bridges paraphrase topics", async () => {
    const p = new HashBagOfWordsEmbeddingProvider(64);
    const a = (await p.embed(["FORCE ROW LEVEL SECURITY tenant isolation"]))[0]!;
    const b = (await p.embed(["FORCE ROW LEVEL SECURITY tenant isolation"]))[0]!;
    expect(a).toEqual(b);

    const q = (
      await p.embed(["how do we keep customer data isolated in postgres?"])
    )[0]!;
    const doc = (
      await p.embed([
        "FORCE ROW LEVEL SECURITY on all tenant tables. App role engram_app.",
      ])
    )[0]!;
    // Cosine distance = 1 - dot for unit vectors
    let dot = 0;
    for (let i = 0; i < q.length; i++) dot += q[i]! * doc[i]!;
    const dist = 1 - dot;
    expect(dist).toBeLessThan(0.75);
  });
});
