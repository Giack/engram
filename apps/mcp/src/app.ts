import { Hono } from "hono";
import type { Pool } from "pg";
import {
  oauthProtectedResourceMetadata,
  resolveOauthConfigFromEnv,
  wwwAuthenticateResourceMetadata,
  type EmbeddingProvider,
  type OauthConfig,
  type QuotaEnforcer,
  type RateLimiter,
} from "@engram/core";
import {
  checkPostgresHealth,
  DEFAULT_HEALTHZ_TIMEOUT_MS,
} from "./healthz.js";
import { handleJsonRpc, getSkillMarkdownFile } from "./mcp.js";
import { defaultSkillsRoot } from "./skills.js";

export interface CreateAppOptions {
  pool: Pool;
  skillsRoot?: string;
  embeddings?: EmbeddingProvider | null;
  /** Override readiness probe timeout (tests). */
  healthzTimeoutMs?: number;
  /**
   * OAuth dual-auth config. `undefined` → resolve from env;
   * `null` → force API-key-only (no metadata / JWT).
   */
  oauth?: OauthConfig | null;
  /** Optional cloud rate limiter (`undefined` → edition default, `null` → disable). */
  rateLimiter?: RateLimiter | null;
  /** Optional cloud quota enforcer (`undefined` → edition default, `null` → disable). */
  quotas?: QuotaEnforcer | null;
}

function resolveOauth(
  opts: CreateAppOptions,
): OauthConfig | null {
  if (opts.oauth !== undefined) return opts.oauth;
  return resolveOauthConfigFromEnv();
}

export function createApp(opts: CreateAppOptions): Hono {
  const app = new Hono();
  const skillsRoot = opts.skillsRoot ?? defaultSkillsRoot();
  const healthzTimeoutMs =
    opts.healthzTimeoutMs ?? DEFAULT_HEALTHZ_TIMEOUT_MS;
  const oauth = resolveOauth(opts);

  // Liveness (no DB) — kept for existing clients / Vercel probes.
  app.get("/health", (c) => c.json({ ok: true, service: "engram" }, 200));

  // Readiness — verifies Postgres connectivity; unauthenticated.
  app.get("/healthz", async (c) => {
    const result = await checkPostgresHealth(opts.pool, healthzTimeoutMs);
    return c.json({ ok: result.ok }, result.status);
  });

  const serveProtectedResourceMetadata = (c: {
    json: (body: unknown, status?: number) => Response;
  }) => {
    if (!oauth) {
      return c.json({ error: "Not Found" }, 404);
    }
    return c.json(oauthProtectedResourceMetadata(oauth), 200);
  };

  // RFC 9728 OAuth 2.0 Protected Resource Metadata (when OAuth configured).
  app.get(
    "/.well-known/oauth-protected-resource",
    serveProtectedResourceMetadata,
  );
  app.get(
    "/.well-known/oauth-protected-resource/mcp",
    serveProtectedResourceMetadata,
  );

  app.get("/skills/shared-memory/SKILL.md", (c) => {
    const md = getSkillMarkdownFile(skillsRoot);
    return c.body(md, 200, {
      "content-type": "text/markdown; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  app.post("/mcp", async (c) => {
    const authorization = c.req.header("authorization");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        },
        400,
      );
    }

    // Stateless Streamable HTTP: single JSON-RPC object per POST.
    // Accept application/json responses (no SSE required for Phase 1 tools).
    if (Array.isArray(body)) {
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: "Batch requests are not supported in stateless mode",
          },
        },
        400,
      );
    }

    const result = await handleJsonRpc(
      body as {
        jsonrpc: "2.0";
        id?: string | number | null;
        method: string;
        params?: Record<string, unknown>;
      },
      authorization,
      {
        pool: opts.pool,
        skillsRoot,
        embeddings: opts.embeddings,
        oauth,
        rateLimiter: opts.rateLimiter,
        quotas: opts.quotas,
      },
    );

    if (result.status === 202) {
      return c.body(null, 202, result.headers);
    }

    if (result.status === 401) {
      const headers: Record<string, string> = { ...(result.headers ?? {}) };
      if (oauth) {
        headers["WWW-Authenticate"] = wwwAuthenticateResourceMetadata(
          new URL(c.req.url).origin,
        );
      }
      return c.json(result.response, 401, headers);
    }

    if (result.status === 403) {
      return c.json(result.response, 403, result.headers);
    }

    if (result.status === 429) {
      return c.json(result.response, 429, result.headers);
    }

    return c.json(
      result.response,
      result.status as 200 | 400 | 500,
      result.headers,
    );
  });

  // Optional GET on /mcp for Streamable HTTP probe (stateless: no SSE stream).
  app.get("/mcp", (c) =>
    c.json(
      {
        error: "Method Not Allowed",
        message:
          "Engram MCP is stateless Streamable HTTP; use POST /mcp with JSON-RPC",
      },
      405,
    ),
  );

  // Streamable HTTP clients may DELETE /mcp on session teardown.
  app.delete("/mcp", (c) => c.body(null, 204));

  return app;
}
