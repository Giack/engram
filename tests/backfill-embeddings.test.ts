import { describe, expect, it, vi } from "vitest";
import {
  clampBatchSize,
  embedWithRetry,
  parseBackfillArgs,
  resolveBackfillDatabaseUrl,
} from "../scripts/lib/backfill-embeddings.js";
import type { EmbeddingProvider } from "@engram/core";

describe("backfill CLI helpers", () => {
  it("parses flags", () => {
    expect(
      parseBackfillArgs([
        "--dry-run",
        "--workspace",
        "acme",
        "--batch-size",
        "32",
      ]),
    ).toEqual({ dryRun: true, workspaceSlug: "acme", batchSize: 32 });
  });

  it("clamps batch size to max 128", () => {
    expect(clampBatchSize(999)).toBe(128);
    expect(clampBatchSize(0)).toBe(64);
  });

  it("prefers DATABASE_URL (admin/BYPASSRLS) over DATABASE_APP_URL", () => {
    expect(
      resolveBackfillDatabaseUrl({
        DATABASE_URL: "postgres://admin/db",
        DATABASE_APP_URL: "postgres://app/db",
      }),
    ).toBe("postgres://admin/db");
    expect(
      resolveBackfillDatabaseUrl({
        DATABASE_APP_URL: "postgres://app/db",
      }),
    ).toBe("postgres://app/db");
    expect(resolveBackfillDatabaseUrl({})).toBeUndefined();
  });
});

describe("embedWithRetry", () => {
  it("retries transient HTTP 429 then succeeds", async () => {
    const sleepMs = vi.fn(async () => {});
    let calls = 0;
    const provider: EmbeddingProvider = {
      model: "openai/text-embedding-3-small",
      dimensions: 3,
      embed: async () => {
        calls += 1;
        if (calls < 3) throw new Error("embedding provider HTTP 429: slow down");
        return [[0.1, 0.2, 0.3]];
      },
    };

    const out = await embedWithRetry(provider, ["a"], {
      maxRetries: 3,
      sleepMs,
    });
    expect(out).toEqual([[0.1, 0.2, 0.3]]);
    expect(calls).toBe(3);
    expect(sleepMs).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-transient errors", async () => {
    const provider: EmbeddingProvider = {
      model: "m",
      dimensions: 3,
      embed: async () => {
        throw new Error("embedding provider HTTP 400: bad request");
      },
    };
    await expect(
      embedWithRetry(provider, ["a"], { maxRetries: 3, sleepMs: async () => {} }),
    ).rejects.toThrow(/HTTP 400/);
  });
});
