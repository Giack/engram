import { z } from "zod";
import {
  ArchiveInputSchema,
  GetBriefInputSchema,
  GetMemoriesInputSchema,
  ProjectListInputSchema,
  ProjectUpsertInputSchema,
  SaveLessonInputSchema,
  SearchInputSchema,
  UpsertContextInputSchema,
} from "../schemas.js";

/** Zod v4 → JSON Schema (draft-07) for MCP tool inputSchema. */
function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  const { $schema: _meta, ...rest } = json;
  return rest;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: "memory_get_brief",
    description:
      "Token-budgeted project brief. Pass project_slug or repo_url; optional task_hint and paths (repo files/globs to boost code-grounded memories). Defaults detail=compact (full bodies only for status/current + handoff/latest) and format=markdown. Index/body lines include provenance, supersedes markers, and untrusted fences for origin=external_unverified. When omitted_lessons_count > 0, call memory_search.",
    inputSchema: zodToJsonSchema(GetBriefInputSchema),
  },
  {
    name: "memory_search",
    description:
      "Hybrid search (FTS + optional halfvec RRF with recency decay) across project/workspace/user scopes. Required query; optional project_slug, scopes, tags, paths (filter to code-grounded memories matching files/globs), memory_type, updated_after/updated_before, include_expired, include_superseded (default false; down-weights old versions), limit. Results include provenance, supersedes markers, origin, code_refs, and untrusted fences when applicable.",
    inputSchema: zodToJsonSchema(SearchInputSchema),
  },
  {
    name: "memory_get",
    description:
      "Fetch full memory bodies by UUID (1–20). Use to expand indexed ids from memory_get_brief. Missing/forbidden ids omitted. Optional format=markdown|json. Includes provenance, supersedes markers, origin, code_refs, and untrusted fences when applicable.",
    inputSchema: zodToJsonSchema(GetMemoriesInputSchema),
  },
  {
    name: "memory_upsert_context",
    description:
      "Idempotent project context upsert by key (handoff/latest for session handoffs). Optional code_refs ([{ path, repo?, symbol?, git_sha? }] for PR drift detection), origin (agent|user_stated|external_unverified), memory_type, expires_at or ttl_seconds, expected_version (optimistic concurrency; 409 conflict on mismatch). Identical content is a no-op; secret guardrail enforced.",
    inputSchema: zodToJsonSchema(UpsertContextInputSchema),
  },
  {
    name: "memory_save_lesson",
    description:
      "Save a lesson (tags min 1). scope=workspace (default) or user (RLS-enforced). Optional code_refs ([{ path, repo?, symbol?, git_sha? }] for PR drift detection), origin (agent|user_stated|external_unverified), pinned, memory_type, expires_at/ttl_seconds, dedupe (warn|auto|off), supersedes_id. Returns similar_memories on near-duplicates.",
    inputSchema: zodToJsonSchema(SaveLessonInputSchema),
  },
  {
    name: "memory_archive",
    description:
      "Archive or supersede a memory by id. Optional superseded_by uuid.",
    inputSchema: zodToJsonSchema(ArchiveInputSchema),
  },
  {
    name: "project_list",
    description:
      "List workspace projects (slug ASC). Soft-archived hidden unless include_archived=true. Honors allowed_project_ids.",
    inputSchema: zodToJsonSchema(ProjectListInputSchema),
  },
  {
    name: "project_upsert",
    description:
      "Create or update a project by slug. Use before memory_upsert_context on a new slug; optional repo_url / default_tags.",
    inputSchema: zodToJsonSchema(ProjectUpsertInputSchema),
  },
];

export const SERVER_INSTRUCTIONS = `Engram shared memory MCP. Prefer memory_get_brief at task start (pass task_hint when useful). Expand indexed brief ids with memory_get; when omitted_lessons_count > 0, call memory_search. Discover or create projects with project_list / project_upsert before memory_upsert_context on a new slug. Persist durable project state and session handoffs with memory_upsert_context (handoff/latest). Save team knowledge with memory_save_lesson; personal prefs with memory_save_lesson({ scope: "user" }) (requires personal-write key). Download skill://shared-memory/SKILL.md for full workflow guidance.`;
