/**
 * Offline deterministic hash / bag-of-words embedder + optional live provider.
 *
 * Offline mode is intentionally simple and reproducible — not a claim that
 * hash embeddings match production OpenAI quality. Topic groups bridge
 * paraphrase queries to golden docs so the vector path (cosine < 0.75) is
 * exercised without network calls.
 */

import { createHash } from "node:crypto";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  OpenAICompatibleEmbeddingProvider,
  embeddingProviderFromEnv,
  type EmbeddingProvider,
} from "@engram/core";

export const OFFLINE_EMBEDDING_MODEL = "benchmark/hash-bow-v1";

/**
 * Bidirectional topic groups: if any member appears in text, all members are
 * added before hashing so paraphrases share dimensions with golden docs.
 */
const TOPIC_GROUPS: readonly (readonly string[])[] = [
  [
    "rls",
    "tenant",
    "isolation",
    "isolated",
    "force",
    "row",
    "level",
    "security",
    "customer",
    "workspace",
  ],
  [
    "compact",
    "brief",
    "tokens",
    "prompt",
    "progressive",
    "disclosure",
    "indexed",
    "budget",
  ],
  [
    "rrf",
    "hybrid",
    "fts",
    "halfvec",
    "cosine",
    "embedding",
    "vector",
    "keyword",
    "ranking",
    "rankings",
    "fusion",
  ],
  [
    "apns",
    "ios",
    "push",
    "notifications",
    "apple",
    "simulator",
    "sandbox",
  ],
  ["neon", "pooling", "pooled", "prepared", "serverless"],
  ["select", "update", "locking", "queue", "claim", "claiming", "jobs"],
];

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\s./-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function expandTokens(tokens: string[]): string[] {
  const set = new Set(tokens);
  for (const group of TOPIC_GROUPS) {
    if (group.some((t) => set.has(t))) {
      for (const t of group) set.add(t);
    }
  }
  return [...set];
}

function hashDim(token: string, dim: number): { index: number; sign: number } {
  const buf = createHash("sha256").update(token).digest();
  const index = buf.readUInt32BE(0) % dim;
  const sign = buf[4]! & 1 ? 1 : -1;
  return { index, sign };
}

/**
 * Signed feature-hashing bag-of-words → unit vector.
 * Identical inputs ⇒ identical vectors on every machine.
 */
export class HashBagOfWordsEmbeddingProvider implements EmbeddingProvider {
  readonly model = OFFLINE_EMBEDDING_MODEL;
  readonly dimensions: number;

  constructor(dimensions = DEFAULT_EMBEDDING_DIMENSIONS) {
    this.dimensions = dimensions;
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.embedOne(text));
  }

  private embedOne(text: string): number[] {
    const vec = new Array<number>(this.dimensions).fill(0);
    const tokens = expandTokens(tokenize(text));
    if (tokens.length === 0) {
      vec[0] = 1;
      return vec;
    }
    for (const token of tokens) {
      const { index, sign } = hashDim(token, this.dimensions);
      vec[index] += sign;
    }
    let norm = 0;
    for (const v of vec) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! / norm;
    return vec;
  }
}

export function resolveBenchmarkEmbeddings(opts: {
  live: boolean;
}): {
  provider: EmbeddingProvider;
  mode: "offline-hash" | "live";
  model: string;
} {
  if (opts.live) {
    const live = embeddingProviderFromEnv();
    if (live) {
      return { provider: live, mode: "live", model: live.model };
    }
    const key =
      process.env["AI_GATEWAY_API_KEY"]?.trim() ||
      process.env["OPENAI_API_KEY"]?.trim() ||
      "";
    if (!key) {
      throw new Error(
        "--live-embeddings requested but AI_GATEWAY_API_KEY / OPENAI_API_KEY / EMBEDDING_* is unset",
      );
    }
    const provider = new OpenAICompatibleEmbeddingProvider({ apiKey: key });
    return { provider, mode: "live", model: provider.model };
  }
  const provider = new HashBagOfWordsEmbeddingProvider();
  return { provider, mode: "offline-hash", model: provider.model };
}
