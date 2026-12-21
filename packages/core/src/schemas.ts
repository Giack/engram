import { z } from "zod";
import { MemoryScopeSchema, UuidSchema } from "./types.js";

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

const TitleSchema = z.string().min(3).max(140);

export const GetBriefInputSchema = z
  .object({
    project_slug: z.string().min(1).optional(),
    repo_url: z.string().min(1).optional(),
    tags: z.array(TagSchema).optional(),
    include_personal_lessons: z.boolean().default(true),
    max_tokens: z.number().int().min(300).max(4000).default(1800),
    /** Optional FTS / hybrid relevance hint for workspace + user lessons. */
    task_hint: z.string().trim().min(1).max(500).optional(),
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
  tags: z.array(TagSchema).optional(),
  limit: z.number().int().min(1).max(25).default(10),
});

export type SearchInput = z.infer<typeof SearchInputSchema>;

/** Project context upsert — content hard-capped at 8000 chars. */
export const UpsertContextInputSchema = z.object({
  project_slug: z.string().min(1),
  key: LogicalKeySchema,
  title: TitleSchema,
  content: z.string().min(1).max(8000),
  tags: z.array(TagSchema).default([]),
  source_agent: z.string().min(1),
});

export type UpsertContextInput = z.infer<typeof UpsertContextInputSchema>;

/** Alias matching Phase 2 migration naming. */
export const UpsertProjectContextInputSchema = UpsertContextInputSchema;
export type UpsertProjectContextInput = UpsertContextInput;

export const SaveLessonInputSchema = z.object({
  title: TitleSchema,
  content: z.string().min(1).max(4000),
  tags: z.array(TagSchema).min(1),
  source_agent: z.string().min(1),
  pinned: z.boolean().default(false),
});

export type SaveLessonInput = z.infer<typeof SaveLessonInputSchema>;

export const SavePersonalLessonInputSchema = SaveLessonInputSchema;
export type SavePersonalLessonInput = z.infer<
  typeof SavePersonalLessonInputSchema
>;

export const ArchiveInputSchema = z.object({
  memory_id: UuidSchema,
  superseded_by: UuidSchema.optional(),
});

export type ArchiveInput = z.infer<typeof ArchiveInputSchema>;
