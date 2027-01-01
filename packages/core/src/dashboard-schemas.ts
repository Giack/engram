import { z } from "zod";
import {
  CodeRefsListSchema,
  ExpiresAtInputSchema,
  LogicalKeySchema,
  ProjectSlugSchema,
  TagsListSchema,
} from "./schemas.js";
import {
  EmbeddingsModeSchema,
  MemberRoleSchema,
  MemoryOriginSchema,
  MemoryScopeSchema,
  MemoryTypeSchema,
  SecretScanModeSchema,
  UuidSchema,
} from "./types.js";

export const ProjectArchiveInputSchema = z
  .object({
    slug: ProjectSlugSchema,
    archived: z.boolean(),
  })
  .strict();

export type ProjectArchiveInput = z.infer<typeof ProjectArchiveInputSchema>;

export const ListMemoriesInputSchema = z
  .object({
    project_slug: z.string().min(1).optional(),
    scopes: z
      .array(MemoryScopeSchema)
      .min(1)
      .default(["project", "workspace", "user"]),
    tags: TagsListSchema.optional(),
    query: z.string().min(1).max(500).optional(),
    memory_type: MemoryTypeSchema.optional(),
    include_expired: z.boolean().default(false),
    stale_days: z.number().int().min(1).max(3650).optional(),
    only_stale: z.boolean().default(false),
    expiring_within_days: z.number().int().min(1).max(365).optional(),
    status: z
      .enum(["active", "archived", "superseded", "all"])
      .default("active"),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type ListMemoriesInput = z.infer<typeof ListMemoriesInputSchema>;

export const UpdateMemoryInputSchema = z
  .object({
    memory_id: UuidSchema,
    title: z.string().min(3).max(140).optional(),
    content: z.string().min(1).max(8000).optional(),
    tags: TagsListSchema.optional(),
    pinned: z.boolean().optional(),
    memory_type: MemoryTypeSchema.nullable().optional(),
    origin: MemoryOriginSchema.optional(),
    code_refs: CodeRefsListSchema.optional(),
    mark_verified: z.boolean().optional(),
    expires_at: ExpiresAtInputSchema,
  })
  .strict()
  .refine(
    (v) =>
      v.title !== undefined ||
      v.content !== undefined ||
      v.tags !== undefined ||
      v.pinned !== undefined ||
      v.memory_type !== undefined ||
      v.origin !== undefined ||
      v.code_refs !== undefined ||
      v.mark_verified !== undefined ||
      v.expires_at !== undefined,
    { message: "at least one field to update is required" },
  );

export type UpdateMemoryInput = z.infer<typeof UpdateMemoryInputSchema>;

export const SetMemoryPinnedInputSchema = z
  .object({
    memory_id: UuidSchema,
    pinned: z.boolean(),
  })
  .strict();

export type SetMemoryPinnedInput = z.infer<typeof SetMemoryPinnedInputSchema>;

export const ListMemoryRevisionsInputSchema = z
  .object({
    memory_id: UuidSchema,
    limit: z.number().int().min(1).max(100).default(50),
  })
  .strict();

export type ListMemoryRevisionsInput = z.infer<
  typeof ListMemoryRevisionsInputSchema
>;

export const MintApiKeyInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    permissions: z
      .array(z.enum(["read", "write"]))
      .min(1)
      .default(["read", "write"]),
    allow_user_lessons_read: z.boolean().default(true),
    allow_user_lessons_write: z.boolean().default(false),
    allowed_project_ids: z.array(UuidSchema).nullable().optional(),
  })
  .strict();

export type MintApiKeyInput = z.infer<typeof MintApiKeyInputSchema>;

export const RevokeApiKeyInputSchema = z
  .object({
    api_key_id: UuidSchema,
  })
  .strict();

export type RevokeApiKeyInput = z.infer<typeof RevokeApiKeyInputSchema>;

export const UpdateWorkspaceInputSchema = z
  .object({
    embeddings_mode: EmbeddingsModeSchema.optional(),
    allow_personal_lessons_overlay: z.boolean().optional(),
    secret_scan_mode: SecretScanModeSchema.optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.embeddings_mode !== undefined ||
      v.allow_personal_lessons_overlay !== undefined ||
      v.secret_scan_mode !== undefined,
    { message: "at least one workspace setting is required" },
  );

export type UpdateWorkspaceInput = z.infer<typeof UpdateWorkspaceInputSchema>;

export const ProvisionTenantInputSchema = z
  .object({
    external_auth_id: z.string().min(1),
    email: z.string().email(),
    external_org_id: z.string().min(1),
    workspace_slug: ProjectSlugSchema,
    workspace_name: z.string().trim().min(1).max(120),
    role: MemberRoleSchema.default("owner"),
  })
  .strict();

export type ProvisionTenantInput = z.infer<typeof ProvisionTenantInputSchema>;

export const SyncWorkspaceMembershipInputSchema = z
  .object({
    external_auth_id: z.string().min(1),
    email: z.string().email(),
    external_org_id: z.string().min(1),
    workspace_slug: ProjectSlugSchema,
    workspace_name: z.string().trim().min(1).max(120),
    role: MemberRoleSchema,
  })
  .strict();

export type SyncWorkspaceMembershipInput = z.infer<
  typeof SyncWorkspaceMembershipInputSchema
>;

export const RemoveWorkspaceMembershipInputSchema = z
  .object({
    external_auth_id: z.string().min(1),
    external_org_id: z.string().min(1),
    revoke_api_keys: z.boolean().default(true),
  })
  .strict();

export type RemoveWorkspaceMembershipInput = z.infer<
  typeof RemoveWorkspaceMembershipInputSchema
>;

/** Re-export for dashboard create-context forms. */
export { LogicalKeySchema, ProjectSlugSchema, TagsListSchema };
