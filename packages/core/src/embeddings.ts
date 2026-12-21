/**
 * Minimal OpenAI-compatible embedding provider (AI Gateway / OpenAI / Ollama / TEI).
 * Writes never fail on provider errors — callers store NULL instead.
 */

export const DEFAULT_AI_GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v1";
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_EMBEDDING_MODEL = "openai/text-embedding-3-small";
export const DEFAULT_OPENAI_EMBEDDING_MODEL = "text-embedding-3-small";
export const DEFAULT_EMBEDDING_DIMENSIONS = 1536;
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 3000;
export const RRF_K = 60;

export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

export interface OpenAICompatibleEmbeddingProviderOptions {
  /** Bearer token; omit/empty for unauthenticated local Ollama/TEI. */
  apiKey?: string;
  /**
   * Resolve a bearer token on each `embed()` call (e.g. rotating Vercel OIDC).
   * When provided, a missing/empty result or thrown error fails the call with a
   * clear message (callers in ops.ts catch and store NULL instead).
   * When omitted, `apiKey` is used as today (including empty = no Authorization).
   */
  getApiKey?: () => Promise<string | undefined> | string | undefined;
  model?: string;
  dimensions?: number;
  timeoutMs?: number;
  /** Override fetch for tests. */
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

/** @deprecated Use OpenAICompatibleEmbeddingProviderOptions. */
export type OpenAIEmbeddingProviderOptions =
  OpenAICompatibleEmbeddingProviderOptions;

export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly getApiKey:
    | (() => Promise<string | undefined> | string | undefined)
    | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAICompatibleEmbeddingProviderOptions) {
    this.apiKey = opts.apiKey?.trim() ?? "";
    this.getApiKey = opts.getApiKey;
    this.model = opts.model ?? DEFAULT_EMBEDDING_MODEL;
    this.dimensions = opts.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_AI_GATEWAY_BASE_URL).replace(
      /\/$/,
      "",
    );
  }

  private async resolveApiKey(): Promise<string> {
    if (!this.getApiKey) return this.apiKey;

    let resolved: string | undefined;
    try {
      resolved = await this.getApiKey();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`embedding getApiKey failed: ${message}`);
    }

    const apiKey = resolved?.trim() ?? "";
    if (!apiKey) {
      throw new Error("embedding getApiKey returned an empty token");
    }
    return apiKey;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const apiKey = await this.resolveApiKey();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }

      const res = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers,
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

/** Backwards-compatible alias. */
export const OpenAIEmbeddingProvider = OpenAICompatibleEmbeddingProvider;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(
      `EMBEDDING_DIMENSIONS must be a positive integer (got ${JSON.stringify(raw)})`,
    );
  }
  return n;
}

type KeySource =
  | "embedding"
  | "oidc"
  | "ai_gateway"
  | "openai"
  | "none";

function resolveApiKey(env: NodeJS.ProcessEnv): {
  apiKey: string;
  source: KeySource;
} {
  const embeddingKey =
    env["EMBEDDING_API_KEY"]?.trim() ||
    env["ENGRAM_EMBEDDING_API_KEY"]?.trim() ||
    "";
  if (embeddingKey) return { apiKey: embeddingKey, source: "embedding" };

  const oidc = env["VERCEL_OIDC_TOKEN"]?.trim() || "";
  if (oidc) return { apiKey: oidc, source: "oidc" };

  const gateway = env["AI_GATEWAY_API_KEY"]?.trim() || "";
  if (gateway) return { apiKey: gateway, source: "ai_gateway" };

  const openai = env["OPENAI_API_KEY"]?.trim() || "";
  if (openai) return { apiKey: openai, source: "openai" };

  return { apiKey: "", source: "none" };
}

/** Build a provider from env, or null when neither key nor EMBEDDING_BASE_URL is set. */
export function embeddingProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingProvider | null {
  const { apiKey, source } = resolveApiKey(env);
  const explicitBaseUrl =
    env["EMBEDDING_BASE_URL"]?.trim() ||
    env["ENGRAM_EMBEDDING_BASE_URL"]?.trim() ||
    "";

  if (!apiKey && !explicitBaseUrl) return null;

  const baseUrl =
    explicitBaseUrl ||
    (source === "openai"
      ? DEFAULT_OPENAI_BASE_URL
      : DEFAULT_AI_GATEWAY_BASE_URL);

  const normalizedBase = baseUrl.replace(/\/$/, "");
  const isOpenAiBase = normalizedBase === DEFAULT_OPENAI_BASE_URL;

  const model =
    env["EMBEDDING_MODEL"]?.trim() ||
    env["ENGRAM_EMBEDDING_MODEL"]?.trim() ||
    (isOpenAiBase
      ? DEFAULT_OPENAI_EMBEDDING_MODEL
      : DEFAULT_EMBEDDING_MODEL);

  const dimensions = parsePositiveInt(
    env["EMBEDDING_DIMENSIONS"] ?? env["ENGRAM_EMBEDDING_DIMENSIONS"],
    DEFAULT_EMBEDDING_DIMENSIONS,
  );

  return new OpenAICompatibleEmbeddingProvider({
    apiKey,
    baseUrl: normalizedBase,
    model,
    dimensions,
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
