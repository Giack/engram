/**
 * Minimal embedding provider for Phase 3 hybrid search.
 * Writes never fail on provider errors — callers store NULL instead.
 */

export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
export const DEFAULT_EMBEDDING_DIMENSIONS = 1536;
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 3000;
export const RRF_K = 60;

export interface EmbeddingProvider {
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

export interface OpenAIEmbeddingProviderOptions {
  apiKey: string;
  model?: string;
  dimensions?: number;
  timeoutMs?: number;
  /** Override fetch for tests. */
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions: number;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(opts: OpenAIEmbeddingProviderOptions) {
    this.apiKey = opts.apiKey;
    this.model = opts.model ?? DEFAULT_EMBEDDING_MODEL;
    this.dimensions = opts.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(
      /\/$/,
      "",
    );
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          input: texts,
          dimensions: this.dimensions,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(
          `embedding provider HTTP ${res.status}: ${body.slice(0, 200)}`,
        );
      }

      const json = (await res.json()) as {
        data?: Array<{ embedding?: number[]; index?: number }>;
      };
      const data = json.data ?? [];
      const sorted = [...data].sort(
        (a, b) => (a.index ?? 0) - (b.index ?? 0),
      );
      if (sorted.length !== texts.length) {
        throw new Error(
          `embedding provider returned ${sorted.length} vectors for ${texts.length} inputs`,
        );
      }
      return sorted.map((row) => {
        const vec = row.embedding;
        if (!vec || vec.length !== this.dimensions) {
          throw new Error(
            `embedding vector dimensions mismatch (got ${vec?.length ?? 0}, want ${this.dimensions})`,
          );
        }
        return vec;
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Build a provider from env, or null when no API key is configured. */
export function embeddingProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingProvider | null {
  const apiKey =
    env["ENGRAM_EMBEDDING_API_KEY"]?.trim() ||
    env["OPENAI_API_KEY"]?.trim() ||
    "";
  if (!apiKey) return null;
  return new OpenAIEmbeddingProvider({
    apiKey,
    model: env["ENGRAM_EMBEDDING_MODEL"]?.trim() || DEFAULT_EMBEDDING_MODEL,
  });
}

/** pgvector halfvec / vector literal. */
export function toVectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}

/** Reciprocal Rank Fusion term for a 1-based rank (or null if absent). */
export function rrfTerm(rank: number | null | undefined, k = RRF_K): number {
  if (rank == null || rank < 1) return 0;
  return 1 / (k + rank);
}

export function rrfScore(
  rankFts: number | null | undefined,
  rankVec: number | null | undefined,
  k = RRF_K,
): number {
  return rrfTerm(rankFts, k) + rrfTerm(rankVec, k);
}
