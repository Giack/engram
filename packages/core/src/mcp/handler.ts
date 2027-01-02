import { authenticateBearer } from "../auth.js";
import { formatBriefMarkdown } from "../brief.js";
import type { DbPool } from "../db.js";
import type { EmbeddingProvider } from "../embeddings.js";
import type { OauthConfig } from "../oauth.js";
import {
  formatMemoriesMarkdown,
  memoryOps,
  type MemoryOpsDeps,
} from "../ops.js";
import {
  createDefaultQuotaEnforcer,
  type QuotaEnforcer,
} from "../quotas.js";
import {
  createDefaultRateLimiter,
  rateLimitHeaders,
  type RateLimiter,
} from "../rate-limit.js";
import { GetBriefInputSchema, GetMemoriesInputSchema } from "../schemas.js";
import { EngramError, type AuthContext } from "../types.js";
import {
  SKILL_URI,
  getSkillFromRoot,
  listSkillsFromRoot,
  readSkillResourceFromRoot,
  type SkillMarkdownReader,
} from "./skills.js";
import { SERVER_INSTRUCTIONS, TOOL_DEFINITIONS } from "./tools.js";

export const ENGRAM_VERSION = "0.7.0";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2026-07-28",
] as const;

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

function ok(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function fail(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcFailure {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

/**
 * Compact JSON (no pretty-print) to cut wire tokens.
 * Always includes structuredContent — used for format=json and non-format tools.
 */
function toolText(payload: unknown) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
  };
}

/**
 * Markdown tool result: content only.
 * Omitting structuredContent for format=markdown avoids doubling tokens when
 * clients feed both fields into context.
 */
function toolMarkdown(text: string) {
  return {
    content: [{ type: "text", text }],
  };
}

function toolError(err: unknown) {
  if (err instanceof EngramError) {
    const payload: Record<string, unknown> = {
      code: err.code,
      message: err.message,
    };
    if (
      err.causeDetail &&
      typeof err.causeDetail === "object" &&
      !Array.isArray(err.causeDetail)
    ) {
      const { headers: _headers, ...rest } = err.causeDetail as Record<
        string,
        unknown
      >;
      if (Object.keys(rest).length > 0) {
        payload["details"] = rest;
      }
    }
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(payload),
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

async function callTool(
  pool: DbPool,
  auth: AuthContext,
  name: string,
  args: unknown,
  deps: MemoryOpsDeps,
): Promise<unknown> {
  switch (name) {
    case "memory_get_brief": {
      const input = GetBriefInputSchema.parse(args);
      const brief = await memoryOps.getBrief(pool, auth, args, deps);
      if (input.format === "markdown") {
        return toolMarkdown(formatBriefMarkdown(brief));
      }
      return toolText(brief);
    }
    case "memory_get": {
      const input = GetMemoriesInputSchema.parse(args);
      const result = await memoryOps.get(pool, auth, args);
      if (input.format === "markdown") {
        return toolMarkdown(formatMemoriesMarkdown(result.memories));
      }
      return toolText(result);
    }
    case "memory_search":
      return toolText(await memoryOps.search(pool, auth, args, deps));
    case "memory_upsert_context":
      return toolText(await memoryOps.upsertContext(pool, auth, args, deps));
    case "memory_save_lesson":
      return toolText(await memoryOps.saveLesson(pool, auth, args, deps));
    case "memory_archive":
      return toolText(await memoryOps.archive(pool, auth, args));
    case "project_list":
      return toolText(await memoryOps.projectList(pool, auth, args));
    case "project_upsert":
      return toolText(await memoryOps.projectUpsert(pool, auth, args));
    default:
      throw new EngramError("method_not_found", `Unknown tool: ${name}`, 404);
  }
}

export interface McpHandlerOptions {
  pool: DbPool;
  skillsRoot?: string;
  /** Optional custom reader for bundled SKILL.md (used by Vercel NFT wrapper). */
  readSkillMarkdown?: SkillMarkdownReader;
  embeddings?: EmbeddingProvider | null;
  /** Dual-auth OAuth config (null/undefined = API-key only). */
  oauth?: OauthConfig | null;
  /**
   * Pre-authenticated tenant context for trusted local transports (e.g. stdio).
   * When set, `authenticateBearer` is skipped.
   */
  preAuthenticatedAuth?: AuthContext | null;
  /** Optional cloud rate limiter (`undefined` → edition default, `null` → disable). */
  rateLimiter?: RateLimiter | null;
  /** Optional cloud quota enforcer (`undefined` → edition default, `null` → disable). */
  quotas?: QuotaEnforcer | null;
}

export async function handleJsonRpc(
  body: JsonRpcRequest,
  authorization: string | undefined,
  opts: McpHandlerOptions,
): Promise<{
  status: number;
  response: JsonRpcResponse | null;
  headers?: Record<string, string>;
}> {
  const id = (body.id ?? null) as JsonRpcId;
  const isNotification = body.id === undefined;

  if (body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return {
      status: 400,
      response: fail(id, -32600, "Invalid Request"),
    };
  }

  let auth: AuthContext;
  if (opts.preAuthenticatedAuth) {
    auth = opts.preAuthenticatedAuth;
  } else {
    try {
      auth = await authenticateBearer(opts.pool, authorization, {
        oauth: opts.oauth ?? null,
      });
    } catch (err) {
      if (err instanceof EngramError && err.status === 401) {
        return {
          status: 401,
          response: fail(id, -32001, err.message, { code: err.code }),
        };
      }
      if (err instanceof EngramError && err.status === 403) {
        return {
          status: 403,
          response: fail(id, -32003, err.message, { code: err.code }),
        };
      }
      throw err;
    }
  }

  const limiter =
    opts.rateLimiter === undefined
      ? createDefaultRateLimiter()
      : opts.rateLimiter;
  let rlHeaders: Record<string, string> = {};
  if (limiter) {
    const rl = await limiter.consume({
      tenantId: auth.workspaceId,
      bucket: "mcp",
    });
    rlHeaders = rateLimitHeaders(rl);
    if (!rl.allowed) {
      return {
        status: 429,
        headers: rlHeaders,
        response: fail(id, -32029, "Rate limit exceeded", {
          code: "rate_limited",
          retry_after_seconds: rl.retryAfterSeconds,
        }),
      };
    }
  }

  const withHeaders = (res: {
    status: number;
    response: JsonRpcResponse | null;
  }) =>
    Object.keys(rlHeaders).length > 0 ? { ...res, headers: rlHeaders } : res;

  const skillsRoot = opts.skillsRoot ?? "";
  const skillReader = opts.readSkillMarkdown;

  try {
    switch (body.method) {
      case "initialize": {
        const requested = body.params?.protocolVersion;
        const protocolVersion =
          typeof requested === "string" &&
          (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
        const result = {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
            extensions: {
              "io.modelcontextprotocol/skills": {},
            },
          },
          serverInfo: {
            name: "engram",
            version: ENGRAM_VERSION,
          },
          instructions: SERVER_INSTRUCTIONS,
        };
        return withHeaders({ status: 200, response: ok(id, result) });
      }

      case "notifications/initialized":
      case "notifications/cancelled":
        return withHeaders({ status: 202, response: null });

      case "ping":
        return withHeaders({ status: 200, response: ok(id, {}) });

      case "tools/list":
        return withHeaders({
          status: 200,
          response: ok(id, { tools: TOOL_DEFINITIONS }),
        });

      case "tools/call": {
        const params = body.params ?? {};
        const name = String(params["name"] ?? "");
        const args = params["arguments"] ?? {};
        try {
          const quotas =
            opts.quotas === undefined
              ? createDefaultQuotaEnforcer()
              : opts.quotas;
          if (quotas) {
            await quotas.assert("monthly_tool_calls", {
              workspaceId: auth.workspaceId,
              userId: auth.userId,
              pool: opts.pool,
            });
          }
          const deps: MemoryOpsDeps = {
            embeddings: opts.embeddings ?? null,
            quotas,
          };
          const result = await callTool(opts.pool, auth, name, args, deps);
          return withHeaders({ status: 200, response: ok(id, result) });
        } catch (err) {
          return withHeaders({ status: 200, response: ok(id, toolError(err)) });
        }
      }

      case "resources/list":
        return withHeaders({
          status: 200,
          response: ok(id, {
            resources: [
              {
                uri: SKILL_URI,
                name: "shared-memory",
                description: "Engram shared-memory Agent Skill (SKILL.md)",
                mimeType: "text/markdown",
              },
            ],
          }),
        });

      case "resources/read": {
        const uri = String((body.params ?? {})["uri"] ?? "");
        const resource = readSkillResourceFromRoot(uri, skillsRoot, skillReader);
        if (!resource) {
          return withHeaders({
            status: 200,
            response: fail(id, -32002, `Resource not found: ${uri}`),
          });
        }
        return withHeaders({
          status: 200,
          response: ok(id, {
            contents: [
              {
                uri: resource.uri,
                mimeType: resource.mimeType,
                text: resource.text,
              },
            ],
          }),
        });
      }

      case "skills/list":
        return withHeaders({
          status: 200,
          response: ok(id, listSkillsFromRoot(skillsRoot, skillReader)),
        });

      case "skills/get": {
        const uri = String((body.params ?? {})["uri"] ?? "");
        const skill = getSkillFromRoot(uri, skillsRoot, skillReader);
        if (!skill) {
          return withHeaders({
            status: 200,
            response: fail(id, -32002, `Skill not found: ${uri}`),
          });
        }
        return withHeaders({ status: 200, response: ok(id, { skill }) });
      }

      default:
        if (isNotification) {
          return withHeaders({ status: 202, response: null });
        }
        return withHeaders({
          status: 200,
          response: fail(id, -32601, `Method not found: ${body.method}`),
        });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return withHeaders({ status: 500, response: fail(id, -32603, message) });
  }
}
