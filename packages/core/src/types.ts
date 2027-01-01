import { z } from "zod";

export const PlanSchema = z.enum(["free", "pro", "team", "enterprise"]);
export type Plan = z.infer<typeof PlanSchema>;

export const EmbeddingsModeSchema = z.enum(["none", "zero_retention", "standard"]);
export type EmbeddingsMode = z.infer<typeof EmbeddingsModeSchema>;

export const SecretScanModeSchema = z.enum(["block", "redact", "off"]);
export type SecretScanMode = z.infer<typeof SecretScanModeSchema>;

export const MemoryTypeSchema = z.enum([
  "fact",
  "decision",
  "preference",
  "incident",
  "handoff",
  "note",
]);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

export const MemberRoleSchema = z.enum(["owner", "admin", "member"]);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

export const MemoryScopeSchema = z.enum(["project", "workspace", "user"]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryStatusSchema = z.enum(["active", "superseded", "archived"]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

/** Trust label for how a memory was sourced. */
export const MemoryOriginSchema = z.enum([
  "agent",
  "user_stated",
  "external_unverified",
]);
export type MemoryOrigin = z.infer<typeof MemoryOriginSchema>;

export const PermissionSchema = z.enum(["read", "write"]);
export type Permission = z.infer<typeof PermissionSchema>;

export const UuidSchema = z.string().uuid();

export interface User {
  id: string;
  email: string;
  /** Better Auth / OIDC subject when linked. */
  external_auth_id: string | null;
  created_at: Date;
}

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  plan: Plan;
  allow_personal_lessons_overlay: boolean;
  embeddings_mode: EmbeddingsMode;
  secret_scan_mode: SecretScanMode;
  /** Better Auth / OIDC organization id when linked. */
  external_org_id: string | null;
  created_at: Date;
}

export interface Project {
  id: string;
  workspace_id: string;
  slug: string;
  name: string;
  repo_url: string | null;
  default_tags: string[];
  /** Soft-archive timestamp; null means active. */
  archived_at: Date | null;
  created_at: Date;
}

export interface ApiKeyRow {
  id: string;
  workspace_id: string;
  user_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  permissions: string[];
  allowed_project_ids: string[] | null;
  allow_user_lessons_read: boolean;
  allow_user_lessons_write: boolean;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
}

import type { CodeRef } from "./code-refs.js";

export type { CodeRef };

export interface Memory {
  id: string;
  scope: MemoryScope;
  workspace_id: string | null;
  project_id: string | null;
  owner_user_id: string;
  logical_key: string | null;
  title: string;
  content: string;
  tags: string[];
  status: MemoryStatus;
  superseded_by: string | null;
  source_agent: string;
  /** How the content was sourced; default `agent`. */
  origin: MemoryOrigin;
  content_hash: string;
  pinned: boolean;
  memory_type: MemoryType | null;
  expires_at: Date | null;
  last_hit_at: Date | null;
  /** Repository file paths / globs / symbols grounded to this memory. */
  code_refs: CodeRef[];
  verified_at: Date | null;
  stale_reason: string | null;
  stale_detected_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AuthContext {
  /**
   * API key row id when authenticated via `sk_…` / opaque bearer.
   * Null for OAuth JWT sessions (no `api_keys` row).
   */
  apiKeyId: string | null;
  workspaceId: string;
  workspaceSlug: string;
  userId: string;
  /** Workspace membership role when resolved from `workspace_members`. */
  role?: MemberRole;
  permissions: Permission[];
  allowedProjectIds: string[] | null;
  allowUserLessonsRead: boolean;
  allowUserLessonsWrite: boolean;
  /** Key prefix for API keys; `"oauth"` for JWT auth. */
  keyPrefix: string;
}

export class EngramError extends Error {
  readonly code: string;
  readonly status: number;
  readonly causeDetail?: unknown;

  constructor(code: string, message: string, status = 400, causeDetail?: unknown) {
    super(message);
    this.name = "EngramError";
    this.code = code;
    this.status = status;
    this.causeDetail = causeDetail;
  }
}

/** Soft-archived projects are rejected by resolveProject (except list/unarchive). */
export class ProjectArchivedError extends EngramError {
  constructor(slug?: string) {
    super(
      "project_archived",
      slug
        ? `Project '${slug}' is archived`
        : "Project is archived",
      409,
    );
    this.name = "ProjectArchivedError";
  }
}

export function isRlsViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; message?: string };
  return (
    e.code === "42501" ||
    (typeof e.message === "string" &&
      (e.message.includes("row-level security") || e.message.includes("RLS")))
  );
}
