import { describe, expect, it, vi } from "vitest";
import {
  OpenAIEmbeddingProvider,
  embeddingProviderFromEnv,
  rrfScore,
  rrfTerm,
  toVectorLiteral,
} from "./embeddings.js";

describe("rrf", () => {
  it("computes reciprocal rank fusion terms", () => {
    expect(rrfTerm(1)).toBeCloseTo(1 / 61);
    expect(rrfTerm(null)).toBe(0);
    expect(rrfScore(1, 2)).toBeCloseTo(1 / 61 + 1 / 62);
    expect(rrfScore(3, null)).toBeCloseTo(1 / 63);
  });
});

describe("toVectorLiteral", () => {
  it("formats pgvector literals", () => {
    expect(toVectorLiteral([0.1, -0.2, 0.3])).toBe("[0.1,-0.2,0.3]");
  });
});

describe("OpenAIEmbeddingProvider", () => {
  it("posts to embeddings API and returns ordered vectors", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [
            { index: 1, embedding: Array(3).fill(0.2) },
            { index: 0, embedding: Array(3).fill(0.1) },
          ],
        }),
        { status: 200 },
      );
    });

    const provider = new OpenAIEmbeddingProvider({
      apiKey: "test-key",
      dimensions: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const vectors = await provider.embed(["a", "b"]);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]?.[0]).toBe(0.1);
    expect(vectors[1]?.[0]).toBe(0.2);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("aborts on timeout", async () => {
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );

    const provider = new OpenAIEmbeddingProvider({
      apiKey: "test-key",
      dimensions: 3,
      timeoutMs: 20,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.embed(["slow"])).rejects.toThrow();
  });
});

describe("embeddingProviderFromEnv", () => {
  it("returns null without API key", () => {
    expect(embeddingProviderFromEnv({})).toBeNull();
  });

  it("prefers ENGRAM_EMBEDDING_API_KEY", () => {
    const p = embeddingProviderFromEnv({
      ENGRAM_EMBEDDING_API_KEY: "eng-key",
      OPENAI_API_KEY: "openai-key",
    });
    expect(p).not.toBeNull();
  });
});
