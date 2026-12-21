import { z } from "zod";
import { MemoryScopeSchema, UuidSchema } from "./types.js";

export const GetBriefInputSchema = z
  .object({
    project_slug: z.string().min(1).optional(),
    repo_url: z.string().min(1).optional(),
    tags: z.array(z.string().min(1)).optional(),
    include_personal_lessons: z.boolean().default(true),
    max_tokens: z.number().int().min(300).max(4000).default(1800),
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
  tags: z.array(z.string().min(1)).optional(),
  limit: z.number().int().min(1).max(25).default(10),
});

export type SearchInput = z.infer<typeof SearchInputSchema>;

export const UpsertContextInputSchema = z.object({
  project_slug: z.string().min(1),
  key: z.string().min(1),
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string().min(1)).default([]),
  source_agent: z.string().min(1),
});

export type UpsertContextInput = z.infer<typeof UpsertContextInputSchema>;

export const SaveLessonInputSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string().min(1)).min(1),
  source_agent: z.string().min(1),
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
