/**
 * Vercel / Hono entrypoint — default-export the Hono app for Node.js Fluid Compute.
 * Local Docker / long-running process uses `src/node.ts` instead.
 *
 * On Vercel Fluid Compute, `VERCEL_OIDC_TOKEN` is injected per request (not at
 * module boot). When no static embedding key is configured, resolve OIDC via
 * `@vercel/oidc` on each embed call so AI Gateway auth keeps working.
 */
import {
  DEFAULT_AI_GATEWAY_BASE_URL,
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
  OpenAICompatibleEmbeddingProvider,
  embeddingProviderFromEnv,
  type EmbeddingProvider,
} from "@engram/core";
import { getVercelOidcToken } from "@vercel/oidc";
import { createApp } from "./app.js";
import { getPool } from "./pool.js";
import { defaultSkillsRoot } from "./skills.js";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

/** Env static keys first; on Vercel fall back to per-call OIDC. */
function resolveEmbeddings(): EmbeddingProvider | null {
  const fromEnv = embeddingProviderFromEnv();
  if (fromEnv) return fromEnv;
  if (process.env["VERCEL"] !== "1") return null;

  const baseUrl =
    process.env["EMBEDDING_BASE_URL"]?.trim() || DEFAULT_AI_GATEWAY_BASE_URL;
  const model =
    process.env["EMBEDDING_MODEL"]?.trim() || DEFAULT_EMBEDDING_MODEL;
  const dimensions = parsePositiveInt(
    process.env["EMBEDDING_DIMENSIONS"],
    DEFAULT_EMBEDDING_DIMENSIONS,
  );

  return new OpenAICompatibleEmbeddingProvider({
    baseUrl,
    model,
    dimensions,
    getApiKey: async () => getVercelOidcToken(),
  });
}

const app = createApp({
  pool: getPool(),
  skillsRoot: defaultSkillsRoot(),
  embeddings: resolveEmbeddings(),
});

export default app;
