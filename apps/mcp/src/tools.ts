import { z } from "zod";
import {
  ArchiveInputSchema,
  GetBriefInputSchema,
  ProjectListInputSchema,
  ProjectUpsertInputSchema,
  SaveLessonInputSchema,
  SavePersonalLessonInputSchema,
  SearchInputSchema,
  UpsertContextInputSchema,
} from "@engram/core";

/** Zod → JSON Schema (draft-07 subset) for MCP tool inputSchema. */
function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  if (schema instanceof z.ZodDefault) {
    return zodToJsonSchema(schema._def.innerType as z.ZodTypeAny);
  }
  if (schema instanceof z.ZodOptional) {
    return zodToJsonSchema(schema._def.innerType as z.ZodTypeAny);
  }
  if (schema instanceof z.ZodNullable) {
    const inner = zodToJsonSchema(schema._def.innerType as z.ZodTypeAny);
    const innerType = inner["type"];
    if (typeof innerType === "string") {
      return { ...inner, type: [innerType, "null"] };
    }
    return { anyOf: [inner, { type: "null" }] };
  }
  if (schema instanceof z.ZodEffects) {
    return zodToJsonSchema(schema._def.schema as z.ZodTypeAny);
  }
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, value] of Object.entries(shape)) {
      properties[key] = zodToJsonSchema(value);
      const isOptional =
        value instanceof z.ZodOptional ||
        value instanceof z.ZodDefault ||
        (value instanceof z.ZodEffects &&
          ((value._def.schema as z.ZodTypeAny) instanceof z.ZodOptional ||
            (value._def.schema as z.ZodTypeAny) instanceof z.ZodDefault));
      if (!isOptional) required.push(key);
    }
    return {
      type: "object",
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    };
  }
  if (schema instanceof z.ZodString) {
    const out: Record<string, unknown> = { type: "string" };
    if (schema._def.checks) {
      for (const c of schema._def.checks) {
        if (c.kind === "uuid") out["format"] = "uuid";
        if (c.kind === "min") out["minLength"] = c.value;
        if (c.kind === "max") out["maxLength"] = c.value;
        if (c.kind === "regex") out["pattern"] = c.regex.source;
      }
    }
    return out;
  }
  if (schema instanceof z.ZodNumber) {
    const out: Record<string, unknown> = { type: "number" };
    if (schema._def.checks) {
      for (const c of schema._def.checks) {
        if (c.kind === "int") out["type"] = "integer";
        if (c.kind === "min") out["minimum"] = c.value;
        if (c.kind === "max") out["maximum"] = c.value;
      }
    }
    return out;
  }
  if (schema instanceof z.ZodBoolean) {
    return { type: "boolean" };
  }
  if (schema instanceof z.ZodArray) {
    const out: Record<string, unknown> = {
      type: "array",
      items: zodToJsonSchema(schema._def.type as z.ZodTypeAny),
    };
    if (schema._def.minLength?.value !== undefined) {
      out["minItems"] = schema._def.minLength.value;
    }
    if (schema._def.maxLength?.value !== undefined) {
      out["maxItems"] = schema._def.maxLength.value;
    }
    return out;
  }
  if (schema instanceof z.ZodEnum) {
    return { type: "string", enum: schema._def.values };
  }
  return {};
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
      "Load a token-budgeted project brief (project context first, then relevant workspace/user lessons). Pass project_slug or repo_url. Optional task_hint for lesson relevance. Returns omitted_lessons_count when lessons were gated or quota-trimmed — then call memory_search. Strictly enforces max_tokens (300–4000, default 1800) with 65%/20%/15% scope quotas.",
    inputSchema: zodToJsonSchema(GetBriefInputSchema),
  },
  {
    name: "memory_search",
    description:
      "Hybrid search (tsvector + optional halfvec RRF) across project/workspace/user memories within the authenticated tenant. Optional project_slug, scopes, tags, limit.",
    inputSchema: zodToJsonSchema(SearchInputSchema),
  },
  {
    name: "memory_upsert_context",
    description:
      "Idempotent upsert of project context by logical key (use handoff/latest for session handoffs). Identical content is a no-op; changes create a revision. Requires write permission.",
    inputSchema: zodToJsonSchema(UpsertContextInputSchema),
  },
  {
    name: "memory_save_lesson",
    description:
      "Save a workspace-scoped lesson (tags required, min 1). Optional pinned=true keeps it always eligible for briefs. Deduplicated by content hash.",
    inputSchema: zodToJsonSchema(SaveLessonInputSchema),
  },
  {
    name: "memory_save_personal_lesson",
    description:
      "Save a user-scoped personal lesson (tags required, min 1). Optional pinned=true. Enforced by DB RLS — rejected when the API key lacks allow_user_lessons_write.",
    inputSchema: zodToJsonSchema(SavePersonalLessonInputSchema),
  },
  {
    name: "memory_archive",
    description:
      "Archive or supersede a memory by id within tenant boundaries. Optional superseded_by uuid.",
    inputSchema: zodToJsonSchema(ArchiveInputSchema),
  },
  {
    name: "project_list",
    description:
      "List projects in the authenticated workspace (slug ASC). Soft-archived projects are hidden unless include_archived=true. Honors allowed_project_ids when the API key is project-scoped. Requires read permission.",
    inputSchema: zodToJsonSchema(ProjectListInputSchema),
  },
  {
    name: "project_upsert",
    description:
      "Create or update a project by slug (idempotent on workspace+slug). Use before memory_upsert_context on a new project, or to set repo_url / default_tags. Requires write permission; project-scoped keys cannot create projects.",
    inputSchema: zodToJsonSchema(ProjectUpsertInputSchema),
  },
];

export const SERVER_INSTRUCTIONS = `Engram shared memory MCP. Prefer memory_get_brief at task start (pass task_hint when useful). When omitted_lessons_count > 0, call memory_search. Discover or create projects with project_list / project_upsert before memory_upsert_context on a new slug. Persist durable project state and session handoffs with memory_upsert_context (handoff/latest). Save team knowledge with memory_save_lesson; personal preferences with memory_save_personal_lesson (requires personal-write key). Download skill://shared-memory/SKILL.md for full workflow guidance.`;
