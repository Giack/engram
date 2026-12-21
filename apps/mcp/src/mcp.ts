import type { Pool } from "pg";
import {
  EngramError,
  GetBriefInputSchema,
  GetMemoriesInputSchema,
  authenticateBearer,
  formatBriefMarkdown,
  formatMemoriesMarkdown,
  memoryOps,
  type AuthContext,
  type EmbeddingProvider,
  type MemoryOpsDeps,
  type OauthConfig,
} from "@engram/core";
import { SERVER_INSTRUCTIONS, TOOL_DEFINITIONS } from "./tools.js";
import {
  getSkill,
  listSkills,
  readSkillMarkdown,
  readSkillResource,
  SKILL_URI,
  defaultSkillsRoot,
} from "./skills.js";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2026-07-28",
] as const;

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

interface JsonRpcFailure {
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

/** Compact JSON (no pretty-print) to cut wire tokens. */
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

function toolMarkdown(text: string, structured: unknown) {
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
  };
}

function toolError(err: unknown) {
  if (err instanceof EngramError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            code: err.code,
            message: err.message,
          }),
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
  pool: Pool,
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
        return toolMarkdown(formatBriefMarkdown(brief), brief);
      }
      return toolText(brief);
    }
    case "memory_get": {
      const input = GetMemoriesInputSchema.parse(args);
      const result = await memoryOps.get(pool, auth, args);
      if (input.format === "markdown") {
        return toolMarkdown(formatMemoriesMarkdown(result.memories), result);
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
  pool: Pool;
  skillsRoot?: string;
  embeddings?: EmbeddingProvider | null;
  /** Dual-auth OAuth config (null/undefined = API-key only). */
  oauth?: OauthConfig | null;
}

export async function handleJsonRpc(
  body: JsonRpcRequest,
  authorization: string | undefined,
  opts: McpHandlerOptions,
): Promise<{ status: number; response: JsonRpcResponse | null }> {
  const id = (body.id ?? null) as JsonRpcId;
  const isNotification = body.id === undefined;

  if (body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return {
      status: 400,
      response: fail(id, -32600, "Invalid Request"),
    };
  }

  // All MCP methods require a valid Bearer credential (API key and/or OAuth JWT).
  let auth: AuthContext;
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

  const skillsRoot = opts.skillsRoot ?? defaultSkillsRoot();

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
            version: "0.1.0",
          },
          instructions: SERVER_INSTRUCTIONS,
        };
        return { status: 200, response: ok(id, result) };
      }

      case "notifications/initialized":
      case "notifications/cancelled":
        return { status: 202, response: null };

      case "ping":
        return { status: 200, response: ok(id, {}) };

      case "tools/list":
        return {
          status: 200,
          response: ok(id, { tools: TOOL_DEFINITIONS }),
        };

      case "tools/call": {
        const params = body.params ?? {};
        const name = String(params["name"] ?? "");
        const args = params["arguments"] ?? {};
        try {
          const deps: MemoryOpsDeps = { embeddings: opts.embeddings ?? null };
          const result = await callTool(opts.pool, auth, name, args, deps);
          return { status: 200, response: ok(id, result) };
        } catch (err) {
          return { status: 200, response: ok(id, toolError(err)) };
        }
      }

      case "resources/list":
        return {
          status: 200,
          response: ok(id, {
            resources: [
              {
                uri: SKILL_URI,
                name: "shared-memory",
                description:
                  "Engram shared-memory Agent Skill (SKILL.md)",
                mimeType: "text/markdown",
              },
            ],
          }),
        };

      case "resources/read": {
        const uri = String((body.params ?? {})["uri"] ?? "");
        const resource = readSkillResource(uri, skillsRoot);
        if (!resource) {
          return {
            status: 200,
            response: fail(id, -32002, `Resource not found: ${uri}`),
          };
        }
        return {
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
        };
      }

      case "skills/list":
        return {
          status: 200,
          response: ok(id, listSkills(skillsRoot)),
        };

      case "skills/get": {
        const uri = String((body.params ?? {})["uri"] ?? "");
        const skill = getSkill(uri, skillsRoot);
        if (!skill) {
          return {
            status: 200,
            response: fail(id, -32002, `Skill not found: ${uri}`),
          };
        }
        return { status: 200, response: ok(id, { skill }) };
      }

      default:
        if (isNotification) {
          return { status: 202, response: null };
        }
        return {
          status: 200,
          response: fail(id, -32601, `Method not found: ${body.method}`),
        };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { status: 500, response: fail(id, -32603, message) };
  }
}

export function getSkillMarkdownFile(skillsRoot?: string): string {
  return readSkillMarkdown(skillsRoot ?? defaultSkillsRoot());
}
