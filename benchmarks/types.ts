/** Shared shapes for the Engram vs MEMORY.md benchmark suite. */

export type ScaleTier = "small" | "medium" | "large";

export const SCALE_TARGETS: Record<ScaleTier, number> = {
  small: 20,
  medium: 100,
  large: 500,
};

export type QueryKind =
  | "exact"
  | "multiword"
  | "semantic"
  | "negative"
  | "expired"
  | "isolation";

export type MemoryType =
  | "fact"
  | "decision"
  | "preference"
  | "incident"
  | "handoff"
  | "note"
  | null;

export type MemoryScope = "project" | "workspace" | "user";

/** Stable corpus id used as ground-truth in eval queries (not a DB UUID). */
export type CorpusId = string;

export interface BenchmarkProject {
  slug: string;
  name: string;
  repo_url: string;
  default_tags: string[];
}

export interface BenchmarkMemory {
  /** Stable id across tiers / runs (e.g. `golden:db-url`). */
  corpus_id: CorpusId;
  kind: "context" | "lesson";
  scope: MemoryScope;
  /** Required for context; null for lessons. */
  project_slug: string | null;
  logical_key: string | null;
  title: string;
  content: string;
  tags: string[];
  memory_type: MemoryType;
  pinned?: boolean;
  /** ISO timestamp in the past → must be excluded by default search/get. */
  expires_at?: string | null;
  /** When true, only visible on the isolation-restricted key's sibling project. */
  isolation_trap?: boolean;
}

export interface EvalQuery {
  id: string;
  kind: QueryKind;
  query: string;
  /** Primary project for Engram brief/search scoping. */
  project_slug: string;
  /**
   * Ground-truth relevant corpus_ids (empty for negative / expired / isolation
   * checks that expect zero hits from the trap set).
   */
  relevant: CorpusId[];
  /**
   * Corpus ids that must NOT appear in results (expired rows, cross-project traps).
   */
  must_exclude?: CorpusId[];
  /** When set, run Engram under an allowlisted API key for this project only. */
  allowlist_project_slug?: string;
}

export interface Dataset {
  workspace_slug: string;
  workspace_name: string;
  projects: BenchmarkProject[];
  memories: BenchmarkMemory[];
  queries: EvalQuery[];
  tier: ScaleTier;
  seed: number;
}

export interface RankedHit {
  corpus_id: CorpusId | null;
  title: string;
  content: string;
  score: number;
}

export interface RetrievalResult {
  system: "memory_md" | "engram";
  query_id: string;
  hits: RankedHit[];
  tokens: number;
  latency_ms: number;
  /** Engram-only diagnostics */
  leaked_expired?: number;
  leaked_cross_project?: number;
}

export interface BootstrapResult {
  system: "memory_md" | "engram";
  tier: ScaleTier;
  tokens: number;
  latency_ms: number;
  memory_count: number;
  /** Optional detail for reports */
  detail?: string;
}

export interface QualityStats {
  recall_at_5: number;
  mrr: number;
  false_positive_rate: number;
  expired_leak_count: number;
  cross_project_leak_count: number;
  query_count: number;
  ranked_query_count: number;
  negative_query_count: number;
}

export interface LatencyStats {
  p50_ms: number;
  p95_ms: number;
  samples: number;
}

export interface TierReport {
  tier: ScaleTier;
  memory_count: number;
  bootstrap: {
    memory_md: BootstrapResult;
    engram: BootstrapResult;
    token_reduction_pct: number;
  };
  per_query: {
    memory_md_avg_tokens: number;
    engram_avg_tokens: number;
    token_reduction_pct: number;
    memory_md_latency: LatencyStats;
    engram_latency: LatencyStats;
  };
  quality: {
    memory_md: QualityStats;
    engram: QualityStats;
  };
}

export interface BenchmarkReport {
  generated_at: string;
  embeddings_mode: "offline-hash" | "live";
  embedding_model: string;
  tiers: TierReport[];
  notes: string[];
}
