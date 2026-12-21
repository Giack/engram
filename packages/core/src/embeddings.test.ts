import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_AI_GATEWAY_BASE_URL,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_EMBEDDING_MODEL,
  OpenAICompatibleEmbeddingProvider,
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

describe("OpenAICompatibleEmbeddingProvider", () => {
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

    const provider = new OpenAICompatibleEmbeddingProvider({
      apiKey: "test-key",
      dimensions: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(provider.model).toBe(DEFAULT_EMBEDDING_MODEL);
    const vectors = await provider.embed(["a", "b"]);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]?.[0]).toBe(0.1);
    expect(vectors[1]?.[0]).toBe(0.2);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(`${DEFAULT_AI_GATEWAY_BASE_URL}/embeddings`);
    expect((init as RequestInit).headers).toMatchObject({
      authorization: "Bearer test-key",
    });
  });

  it("omits Authorization when apiKey is empty (local Ollama/TEI)", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: Array(3).fill(0.1) }],
        }),
        { status: 200 },
      );
    });

    const provider = new OpenAICompatibleEmbeddingProvider({
      apiKey: "",
      baseUrl: "http://127.0.0.1:11434/v1",
      dimensions: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await provider.embed(["local"]);
    const headers = (fetchImpl.mock.calls[0]![1] as RequestInit)
      .headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it("rejects dimension mismatch", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: [0.1, 0.2] }],
        }),
        { status: 200 },
      );
    });

    const provider = new OpenAICompatibleEmbeddingProvider({
      apiKey: "test-key",
      dimensions: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.embed(["bad"])).rejects.toThrow(
      /dimensions mismatch/,
    );
  });

  it("surfaces HTTP errors", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response("nope", { status: 500 });
    });

    const provider = new OpenAICompatibleEmbeddingProvider({
      apiKey: "test-key",
      dimensions: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.embed(["x"])).rejects.toThrow(
      /embedding provider HTTP 500/,
    );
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

    const provider = new OpenAICompatibleEmbeddingProvider({
      apiKey: "test-key",
      dimensions: 3,
      timeoutMs: 20,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.embed(["slow"])).rejects.toThrow();
  });

  it("keeps OpenAIEmbeddingProvider as a compatible alias", () => {
    expect(OpenAIEmbeddingProvider).toBe(OpenAICompatibleEmbeddingProvider);
  });

  it("resolves getApiKey fresh on each embed call (token rotation)", async () => {
    const tokens = ["token-v1", "token-v2"];
    let call = 0;
    const getApiKey = vi.fn(() => tokens[call++]!);

    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: Array(3).fill(0.1) }],
        }),
        { status: 200 },
      );
    });

    const provider = new OpenAICompatibleEmbeddingProvider({
      dimensions: 3,
      getApiKey,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await provider.embed(["first"]);
    await provider.embed(["second"]);

    expect(getApiKey).toHaveBeenCalledTimes(2);
    const auth1 = (
      (fetchImpl.mock.calls[0]![1] as RequestInit).headers as Record<
        string,
        string
      >
    ).authorization;
    const auth2 = (
      (fetchImpl.mock.calls[1]![1] as RequestInit).headers as Record<
        string,
        string
      >
    ).authorization;
    expect(auth1).toBe("Bearer token-v1");
    expect(auth2).toBe("Bearer token-v2");
  });

  it("throws when getApiKey returns empty", async () => {
    const provider = new OpenAICompatibleEmbeddingProvider({
      dimensions: 3,
      getApiKey: () => "",
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });

    await expect(provider.embed(["x"])).rejects.toThrow(
      /getApiKey returned an empty token/,
    );
  });

  it("throws a clear error when getApiKey rejects", async () => {
    const provider = new OpenAICompatibleEmbeddingProvider({
      dimensions: 3,
      getApiKey: async () => {
        throw new Error("oidc unavailable");
      },
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });

    await expect(provider.embed(["x"])).rejects.toThrow(
      /embedding getApiKey failed: oidc unavailable/,
    );
  });

  it("supports async getApiKey returning a token", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: Array(3).fill(0.5) }],
        }),
        { status: 200 },
      );
    });

    const provider = new OpenAICompatibleEmbeddingProvider({
      dimensions: 3,
      getApiKey: async () => "async-oidc",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await provider.embed(["ok"]);
    const headers = (fetchImpl.mock.calls[0]![1] as RequestInit)
      .headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer async-oidc");
  });
});

describe("embeddingProviderFromEnv", () => {
  it("returns null without API key or EMBEDDING_BASE_URL", () => {
    expect(embeddingProviderFromEnv({})).toBeNull();
  });

  it("VERCEL_OIDC_TOKEN -> AI Gateway + openai/text-embedding-3-small", () => {
    const p = embeddingProviderFromEnv({
      VERCEL_OIDC_TOKEN: "oidc-token",
    }) as OpenAICompatibleEmbeddingProvider;
    expect(p).not.toBeNull();
    expect(p.baseUrl).toBe(DEFAULT_AI_GATEWAY_BASE_URL);
    expect(p.model).toBe(DEFAULT_EMBEDDING_MODEL);
    expect(p.dimensions).toBe(1536);
  });

  it("AI_GATEWAY_API_KEY -> AI Gateway + openai/text-embedding-3-small", () => {
    const p = embeddingProviderFromEnv({
      AI_GATEWAY_API_KEY: "gw-key",
    }) as OpenAICompatibleEmbeddingProvider;
    expect(p).not.toBeNull();
    expect(p.baseUrl).toBe(DEFAULT_AI_GATEWAY_BASE_URL);
    expect(p.model).toBe("openai/text-embedding-3-small");
  });

  it("OPENAI_API_KEY fallback -> api.openai.com + text-embedding-3-small", () => {
    const p = embeddingProviderFromEnv({
      OPENAI_API_KEY: "openai-key",
    }) as OpenAICompatibleEmbeddingProvider;
    expect(p).not.toBeNull();
    expect(p.baseUrl).toBe(DEFAULT_OPENAI_BASE_URL);
    expect(p.model).toBe(DEFAULT_OPENAI_EMBEDDING_MODEL);
  });

  it("prefers EMBEDDING_API_KEY / ENGRAM_EMBEDDING_API_KEY over OpenAI", () => {
    const p = embeddingProviderFromEnv({
      EMBEDDING_API_KEY: "emb-key",
      OPENAI_API_KEY: "openai-key",
    }) as OpenAICompatibleEmbeddingProvider;
    expect(p).not.toBeNull();
    expect(p.baseUrl).toBe(DEFAULT_AI_GATEWAY_BASE_URL);
    expect(p.model).toBe(DEFAULT_EMBEDDING_MODEL);
  });

  it("allows EMBEDDING_BASE_URL without API key (Ollama/TEI)", () => {
    const p = embeddingProviderFromEnv({
      EMBEDDING_BASE_URL: "http://127.0.0.1:8080/v1",
      EMBEDDING_MODEL: "nomic-embed-text",
      EMBEDDING_DIMENSIONS: "2",
    }) as OpenAICompatibleEmbeddingProvider;
    expect(p).not.toBeNull();
    expect(p.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(p.model).toBe("nomic-embed-text");
    expect(p.dimensions).toBe(2);
  });

  it("allows EMBEDDING_BASE_URL with API key", () => {
    const p = embeddingProviderFromEnv({
      EMBEDDING_BASE_URL: "https://tei.example/v1",
      EMBEDDING_API_KEY: "local-key",
      EMBEDDING_MODEL: "custom-model",
    }) as OpenAICompatibleEmbeddingProvider;
    expect(p).not.toBeNull();
    expect(p.baseUrl).toBe("https://tei.example/v1");
    expect(p.model).toBe("custom-model");
  });

  it("rejects invalid EMBEDDING_DIMENSIONS", () => {
    expect(() =>
      embeddingProviderFromEnv({
        AI_GATEWAY_API_KEY: "gw",
        EMBEDDING_DIMENSIONS: "0",
      }),
    ).toThrow(/positive integer/);
  });
});
