import { z } from "zod";
import {
  MAX_CODE_REFS,
  normalizeCodePath,
  normalizeCodeRefs,
} from "./code-refs.js";
import {
  MemoryOriginSchema,
  MemoryScopeSchema,
  MemoryTypeSchema,
  UuidSchema,
} from "./types.js";

/** Logical key for project context: lowercase path-like segments. */
export const LogicalKeySchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9/_-]+$/, {
    message: "logical key must match /^[a-z0-9/_-]+$/",
  });

export type LogicalKey = z.infer<typeof LogicalKeySchema>;

/** Tags are lowercase kebab tokens (no spaces/underscores). */
export const TagSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/, {
    message: "tag must match /^[a-z0-9-]+$/",
  });

export type Tag = z.infer<typeof TagSchema>;

/**
 * Shared tag list for memories and project.default_tags:
 * same Tag tokens, max 10 items, deduplicated (order-preserving).
 */
export const TagsListSchema = z
  .array(TagSchema)
  .max(10)
  .transform((tags) => Array.from(new Set(tags)));

export type TagsList = z.infer<typeof TagsListSchema>;

const TitleSchema = z.string().min(3).max(140);

export const IsoTimestampSchema = z.string().datetime({ offset: true });
export const ExpiresAtInputSchema = IsoTimestampSchema.nullable().optional();
export const TtlSecondsSchema = z.number().int().min(60).max(31_536_000).optional();
export const DedupeModeSchema = z.enum(["warn", "auto", "off"]);
export type DedupeMode = z.infer<typeof DedupeModeSchema>;

/** Repository-relative path, directory prefix, or glob (rejects `..`). */
export const CodePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .transform((value, ctx) => {
    try {
      return normalizeCodePath(value);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : "Invalid code path",
      });
      return z.NEVER;
    }
  });

export const CodeRefSchema = z.object({
  path: CodePathSchema,
  repo: z.string().trim().min(1).max(200).optional(),
  symbol: z.string().trim().min(1).max(160).optional(),
  git_sha: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{7,40}$/, {
      message: "git_sha must be a 7-40 char hex commit hash",
    })
    .optional(),
});

export const CodeRefsListSchema = z
  .array(CodeRefSchema)
  .max(MAX_CODE_REFS)
  .transform((refs) => normalizeCodeRefs(refs));

export const ChangedCodeFileSchema = z.object({
  path: CodePathSchema,
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  previous_path: CodePathSchema.optional(),
});

export const CheckDriftInputSchema = z.object({
  changed_files: z.array(ChangedCodeFileSchema).max(1000),
  project_slug: z.string().min(1).optional(),
  mark_stale: z.boolean().default(false),
});

export type CheckDriftInput = z.infer<typeof CheckDriftInputSchema>;

export const GetBriefInputSchema = z
  .object({
    project_slug: z.string().min(1).optional(),
    repo_url: z.string().min(1).optional(),
    tags: TagsListSchema.optional(),
    include_personal_lessons: z.boolean().default(true),
    max_tokens: z.number().int().min(300).max(4000).default(1800),
    /** Optional repository paths/globs to boost/include code-grounded memories. */
    paths: z.array(CodePathSchema).max(MAX_CODE_REFS).optional(),
    /** Optional FTS / hybrid relevance hint for workspace + user lessons. */
    task_hint: z.string().trim().min(1).max(500).optional(),
    /**
     * Progressive disclosure: compact keeps full bodies only for
     * status/current + handoff/latest; other selected items become 1-line indexes.
     */
    detail: z.enum(["compact", "full"]).default("compact"),
    /** Wire encoding preference (MCP layer may render markdown text). */
    format: z.enum(["markdown", "json"]).default("markdown"),
  })
  .refine((v) => Boolean(v.project_slug || v.repo_url), {
    message: "project_slug or repo_url is required",
  });

export type GetBriefInput = z.infer<typeof GetBriefInputSchema>;

export const SearchInputSchema = z.object({
  query: z.string().min(1),
  project_slug: z.string().min(1).optional(),
  scopes: z
    .array(MemoryScopeSchema)
    .min(1)
    .default(["project", "workspace", "user"]),
  tags: TagsListSchema.optional(),
  paths: z.array(CodePathSchema).max(MAX_CODE_REFS).optional(),
  memory_type: MemoryTypeSchema.optional(),
  updated_after: IsoTimestampSchema.optional(),
  updated_before: IsoTimestampSchema.optional(),
  include_expired: z.boolean().default(false),
  /**
   * When false (default), only current (active) versions are returned.
   * When true, superseded rows are included, labeled, and down-weighted.
   */
  include_superseded: z.boolean().default(false),
  limit: z.number().int().min(1).max(25).default(10),
});

export type SearchInput = z.infer<typeof SearchInputSchema>;

/**
 * memory_get — fetch full bodies by UUID (Layer 2 after compact brief indexes).
 * Dedupes ids while preserving first-seen order; max 20 at the boundary.
 */
export const GetMemoriesInputSchema = z.object({
  ids: z
    .array(UuidSchema)
    .min(1)
    .max(20)
    .transform((ids) => Array.from(new Set(ids))),
  /** Wire encoding preference (MCP layer may render markdown text). */
  format: z.enum(["markdown", "json"]).default("markdown"),
});

export type GetMemoriesInput = z.infer<typeof GetMemoriesInputSchema>;

/** Project context upsert — content hard-capped at 8000 chars. */
export const UpsertContextInputSchema = z.object({
  project_slug: z.string().min(1),
  key: LogicalKeySchema,
  title: TitleSchema,
  content: z.string().min(1).max(8000),
  tags: TagsListSchema.default([]),
  source_agent: z.string().min(1),
  origin: MemoryOriginSchema.optional().default("agent"),
  memory_type: MemoryTypeSchema.nullable().optional(),
  code_refs: CodeRefsListSchema.optional(),
  expires_at: ExpiresAtInputSchema,
  ttl_seconds: TtlSecondsSchema,
  /**
   * Optimistic concurrency: number of existing `memory_revisions` rows for this
   * logical key (0 on first create). When provided and mismatched, returns 409
   * conflict with current version + content for merge/retry.
   */
  expected_version: z.number().int().min(0).optional(),
});

export type UpsertContextInput = z.infer<typeof UpsertContextInputSchema>;

/** Alias matching Phase 2 migration naming. */
export const UpsertProjectContextInputSchema = UpsertContextInputSchema;
export type UpsertProjectContextInput = UpsertContextInput;

const LessonFieldsSchema = z.object({
  title: TitleSchema,
  content: z.string().min(1).max(4000),
  tags: TagsListSchema.refine((tags) => tags.length >= 1, {
    message: "at least one tag required",
  }),
  source_agent: z.string().min(1),
  origin: MemoryOriginSchema.optional().default("agent"),
  pinned: z.boolean().default(false),
  memory_type: MemoryTypeSchema.nullable().optional(),
  code_refs: CodeRefsListSchema.optional(),
  expires_at: ExpiresAtInputSchema,
  ttl_seconds: TtlSecondsSchema,
  dedupe: DedupeModeSchema.default("warn"),
  supersedes_id: UuidSchema.optional(),
});

export const SaveLessonInputSchema = LessonFieldsSchema.extend({
  /** workspace = team lesson; user = personal lesson (RLS-enforced write). */
  scope: z.enum(["workspace", "user"]).default("workspace"),
});

export type SaveLessonInput = z.infer<typeof SaveLessonInputSchema>;

/** Back-compat for import scripts (always user-scoped at the call site). */
export const SavePersonalLessonInputSchema = LessonFieldsSchema;
export type SavePersonalLessonInput = z.infer<
  typeof SavePersonalLessonInputSchema
>;

export const ArchiveInputSchema = z.object({
  memory_id: UuidSchema,
  superseded_by: UuidSchema.optional(),
});

export type ArchiveInput = z.infer<typeof ArchiveInputSchema>;

/** Project slug: trimmed lowercase kebab, 1–64 chars. */
export const ProjectSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, {
    message: "slug must match /^[a-z0-9][a-z0-9-]{0,63}$/",
  });

export type ProjectSlug = z.infer<typeof ProjectSlugSchema>;

/** project_list — active projects by default; opt in to archived. */
export const ProjectListInputSchema = z
  .object({
    include_archived: z.boolean().optional().default(false),
  })
  .strict();

export type ProjectListInput = z.infer<typeof ProjectListInputSchema>;

/**
 * project_upsert input.
 * - `repo_url` omitted → keep existing on update; explicit `null` clears to NULL.
 * - `default_tags` omitted → keep existing; `[]` clears to `{}`.
 */
export const ProjectUpsertInputSchema = z.object({
  slug: ProjectSlugSchema,
  name: z.string().trim().min(1).max(120),
  repo_url: z.string().min(3).max(240).nullable().optional(),
  default_tags: TagsListSchema.optional(),
});

export type ProjectUpsertInput = z.infer<typeof ProjectUpsertInputSchema>;
