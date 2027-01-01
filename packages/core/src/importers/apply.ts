import type { DbPool } from "../db.js";
import { memoryOps } from "../ops.js";
import type { AuthContext } from "../types.js";
import { validateAgentImportPlan } from "./index.js";
import type { AgentImportPlan, ImportApplyResult } from "./types.js";

function assertValidPlan(plan: AgentImportPlan): void {
  const issues = validateAgentImportPlan(plan);
  if (issues.length > 0) {
    throw new Error(
      `Import plan failed schema validation:\n` +
        issues.map((i) => `[${i.kind}#${i.index}] ${i.message}`).join("\n"),
    );
  }
}

function userLessonPermissionError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to save personal lesson (scope="user"): ${msg}. ` +
      `Re-run with --skip-user-lessons or enable "Write personal lessons" on your API key.`,
  );
}

/** Apply a validated import plan directly via @engram/core ops and Postgres pool. */
export async function applyImportViaDb(
  pool: DbPool,
  auth: AuthContext,
  plan: AgentImportPlan,
  opts: { skipUserLessons?: boolean } = {},
): Promise<ImportApplyResult> {
  assertValidPlan(plan);

  const result: ImportApplyResult = {
    projectsEnsured: [],
    context: [],
    workspaceLessons: [],
    userLessons: [],
    skippedUserLessons: opts.skipUserLessons ? plan.userLessons.length : 0,
  };

  for (const project of plan.projects) {
    await memoryOps.projectUpsert(pool, auth, {
      slug: project.slug,
      name: project.name,
    });
    result.projectsEnsured.push(project.slug);
  }

  for (const item of plan.projectContexts) {
    const upserted = await memoryOps.upsertContext(pool, auth, {
      project_slug: item.project_slug,
      key: item.key,
      title: item.title,
      content: item.content,
      tags: item.tags,
      source_agent: plan.sourceAgent,
    });
    result.context.push({
      key: item.key,
      project_slug: item.project_slug,
      created: upserted.created,
      revised: upserted.revised,
    });
  }

  for (const lesson of plan.workspaceLessons) {
    const saved = await memoryOps.saveLesson(pool, auth, {
      scope: "workspace",
      title: lesson.title,
      content: lesson.content,
      tags: lesson.tags,
      source_agent: plan.sourceAgent,
      pinned: lesson.pinned ?? false,
    });
    result.workspaceLessons.push({
      title: lesson.title,
      deduped: saved.deduped,
    });
  }

  if (!opts.skipUserLessons) {
    for (const lesson of plan.userLessons) {
      try {
        const saved = await memoryOps.saveLesson(pool, auth, {
          scope: "user",
          title: lesson.title,
          content: lesson.content,
          tags: lesson.tags,
          source_agent: plan.sourceAgent,
          pinned: lesson.pinned ?? false,
        });
        result.userLessons.push({
          title: lesson.title,
          deduped: saved.deduped,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/forbidden|row-level security|permission|rls|user lessons/i.test(msg)) {
          throw userLessonPermissionError(err);
        }
        throw err;
      }
    }
  }

  return result;
}

interface McpToolCallResponse {
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
  };
  error?: { code: number; message: string };
}

export interface McpApplyOptions {
  url: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  skipUserLessons?: boolean;
}

function normalizeMcpUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/mcp") ? trimmed : `${trimmed}/mcp`;
}

/** Apply a validated import plan over Engram's Streamable HTTP MCP endpoint. */
export async function applyImportViaMcp(
  opts: McpApplyOptions,
  plan: AgentImportPlan,
): Promise<ImportApplyResult> {
  assertValidPlan(plan);

  const fetchImpl = opts.fetchImpl ?? fetch;
  const endpoint = normalizeMcpUrl(opts.url);
  let nextId = 1;

  async function callTool<T extends Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: {
          name,
          arguments: args,
        },
      }),
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(
        `MCP HTTP ${res.status} calling ${name} at ${endpoint}: ${rawText.slice(0, 300)}`,
      );
    }

    let body: McpToolCallResponse;
    try {
      body = JSON.parse(rawText) as McpToolCallResponse;
    } catch {
      throw new Error(
        `Invalid JSON response calling ${name} at ${endpoint}: ${rawText.slice(0, 300)}`,
      );
    }

    if (body.error) {
      throw new Error(
        `MCP JSON-RPC error (${body.error.code}) calling ${name}: ${body.error.message}`,
      );
    }

    const toolRes = body.result;
    if (!toolRes) {
      throw new Error(`Empty MCP result calling ${name}`);
    }

    if (toolRes.isError) {
      const errText =
        toolRes.content?.[0]?.text ?? JSON.stringify(toolRes);
      throw new Error(`MCP tool ${name} failed: ${errText}`);
    }

    if (toolRes.structuredContent) {
      return toolRes.structuredContent as T;
    }

    const text = toolRes.content?.[0]?.text;
    if (text) {
      return JSON.parse(text) as T;
    }

    return {} as T;
  }

  const result: ImportApplyResult = {
    projectsEnsured: [],
    context: [],
    workspaceLessons: [],
    userLessons: [],
    skippedUserLessons: opts.skipUserLessons ? plan.userLessons.length : 0,
  };

  for (const project of plan.projects) {
    await callTool("project_upsert", {
      slug: project.slug,
      name: project.name,
    });
    result.projectsEnsured.push(project.slug);
  }

  for (const item of plan.projectContexts) {
    const upserted = await callTool<{ created?: boolean; revised?: boolean }>(
      "memory_upsert_context",
      {
        project_slug: item.project_slug,
        key: item.key,
        title: item.title,
        content: item.content,
        tags: item.tags,
        source_agent: plan.sourceAgent,
      },
    );
    result.context.push({
      key: item.key,
      project_slug: item.project_slug,
      created: Boolean(upserted.created),
      revised: Boolean(upserted.revised),
    });
  }

  for (const lesson of plan.workspaceLessons) {
    const saved = await callTool<{ deduped?: boolean }>(
      "memory_save_lesson",
      {
        scope: "workspace",
        title: lesson.title,
        content: lesson.content,
        tags: lesson.tags,
        source_agent: plan.sourceAgent,
        pinned: lesson.pinned ?? false,
      },
    );
    result.workspaceLessons.push({
      title: lesson.title,
      deduped: Boolean(saved.deduped),
    });
  }

  if (!opts.skipUserLessons) {
    for (const lesson of plan.userLessons) {
      try {
        const saved = await callTool<{ deduped?: boolean }>(
          "memory_save_lesson",
          {
            scope: "user",
            title: lesson.title,
            content: lesson.content,
            tags: lesson.tags,
            source_agent: plan.sourceAgent,
            pinned: lesson.pinned ?? false,
          },
        );
        result.userLessons.push({
          title: lesson.title,
          deduped: Boolean(saved.deduped),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/forbidden|row-level security|permission|rls|user lessons/i.test(msg)) {
          throw userLessonPermissionError(err);
        }
        throw err;
      }
    }
  }

  return result;
}
