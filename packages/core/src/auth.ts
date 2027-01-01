import type { DbClient, DbPool } from "./db.js";
import { sha256Hex } from "./hash.js";
import {
  looksLikeJwt,
  oauthOrgIdFromClaims,
  permissionsFromOauthScope,
  verifyOauthAccessToken,
  type OauthConfig,
} from "./oauth.js";
import {
  EngramError,
  type AuthContext,
  type MemberRole,
  type Permission,
} from "./types.js";

interface AuthLookupRow {
  api_key_id: string;
  workspace_id: string;
  workspace_slug: string;
  user_id: string;
  member_role: string | null;
  permissions: string[];
  allowed_project_ids: string[] | null;
  allow_user_lessons_read: boolean;
  allow_user_lessons_write: boolean;
  key_prefix: string;
  revoked_at: Date | null;
  expires_at: Date | null;
  allow_personal_lessons_overlay: boolean;
}

interface OauthLookupRow {
  user_id: string;
  workspace_id: string;
  workspace_slug: string;
  allow_personal_lessons_overlay: boolean;
  member_role: string | null;
  is_member: boolean;
}

const AUTH_SQL = `
  SELECT
    k.id AS api_key_id,
    k.workspace_id,
    w.slug AS workspace_slug,
    k.user_id,
    m.role AS member_role,
    k.permissions,
    k.allowed_project_ids,
    k.allow_user_lessons_read,
    k.allow_user_lessons_write,
    k.key_prefix,
    k.revoked_at,
    k.expires_at,
    w.allow_personal_lessons_overlay
  FROM api_keys k
  JOIN workspaces w ON w.id = k.workspace_id
  LEFT JOIN workspace_members m
    ON m.workspace_id = k.workspace_id AND m.user_id = k.user_id
  WHERE k.key_hash = $1
  LIMIT 1
`;

const OAUTH_LOOKUP_SQL = `
  SELECT
    u.id AS user_id,
    w.id AS workspace_id,
    w.slug AS workspace_slug,
    w.allow_personal_lessons_overlay,
    m.role AS member_role,
    (m.user_id IS NOT NULL) AS is_member
  FROM users u
  CROSS JOIN workspaces w
  LEFT JOIN workspace_members m
    ON m.workspace_id = w.id AND m.user_id = u.id
  WHERE u.external_auth_id = $1
    AND w.external_org_id = $2
  LIMIT 1
`;

export interface AuthenticateBearerOptions {
  /** When set, JWT bearers are verified via JWKS (dual-auth). */
  oauth?: OauthConfig | null;
}

function extractBearer(authorization: string | undefined | null): string {
  if (!authorization) {
    throw new EngramError("unauthorized", "Missing Authorization header", 401);
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!match?.[1]) {
    throw new EngramError("unauthorized", "Invalid Authorization header", 401);
  }
  return match[1].trim();
}

async function authenticateApiKey(
  db: DbPool | DbClient,
  raw: string,
): Promise<AuthContext> {
  // Never log or persist `raw`.
  const keyHash = sha256Hex(raw);

  const { rows } = await db.query<AuthLookupRow>(AUTH_SQL, [keyHash]);
  const row = rows[0];
  if (!row) {
    throw new EngramError("unauthorized", "Invalid API key", 401);
  }
  if (row.revoked_at) {
    throw new EngramError("unauthorized", "API key revoked", 401);
  }
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) {
    throw new EngramError("unauthorized", "API key expired", 401);
  }

  const permissions = (row.permissions ?? []).filter(
    (p): p is Permission => p === "read" || p === "write",
  );

  // Touch last_used_at without exposing the secret.
  await db.query(`UPDATE api_keys SET last_used_at = now() WHERE id = $1`, [
    row.api_key_id,
  ]);

  return {
    apiKeyId: row.api_key_id,
    workspaceId: row.workspace_id,
    workspaceSlug: row.workspace_slug,
    userId: row.user_id,
    role: (row.member_role as MemberRole | null) ?? undefined,
    permissions,
    allowedProjectIds: row.allowed_project_ids,
    allowUserLessonsRead:
      row.allow_user_lessons_read && row.allow_personal_lessons_overlay,
    allowUserLessonsWrite: row.allow_user_lessons_write,
    keyPrefix: row.key_prefix,
  };
}

async function authenticateOauthJwt(
  db: DbPool | DbClient,
  raw: string,
  oauth: OauthConfig,
): Promise<AuthContext> {
  const payload = await verifyOauthAccessToken(raw, oauth);
  const sub = payload.sub;
  if (!sub) {
    throw new EngramError(
      "unauthorized",
      "OAuth token missing subject",
      401,
    );
  }
  const orgId = oauthOrgIdFromClaims(payload);
  if (!orgId) {
    throw new EngramError(
      "unauthorized",
      "OAuth token missing organization claim",
      401,
    );
  }

  const permissions = permissionsFromOauthScope(payload.scope);
  if (permissions.length === 0) {
    throw new EngramError(
      "unauthorized",
      "OAuth token missing read/write scope",
      401,
    );
  }

  const { rows } = await db.query<OauthLookupRow>(OAUTH_LOOKUP_SQL, [
    sub,
    orgId,
  ]);
  const row = rows[0];
  if (!row) {
    throw new EngramError(
      "unauthorized",
      "Unknown OAuth subject or organization",
      401,
    );
  }
  if (!row.is_member) {
    throw new EngramError(
      "forbidden",
      "OAuth user is not a member of this workspace",
      403,
    );
  }

  return {
    apiKeyId: null,
    workspaceId: row.workspace_id,
    workspaceSlug: row.workspace_slug,
    userId: row.user_id,
    role: (row.member_role as MemberRole | null) ?? undefined,
    permissions,
    allowedProjectIds: null,
    allowUserLessonsRead:
      row.allow_personal_lessons_overlay && permissions.includes("read"),
    // Personal lesson writes stay API-key gated; OAuth defaults to false.
    allowUserLessonsWrite: false,
    keyPrefix: "oauth",
  };
}

/**
 * Authenticate `Authorization: Bearer …`.
 * - Opaque API keys (`sk_…`, `eng_…`, …) → SHA-256 lookup in `api_keys`.
 * - JWT (when `options.oauth` is set) → JWKS verify + external id mapping.
 */
export async function authenticateBearer(
  db: DbPool | DbClient,
  authorization: string | undefined | null,
  options?: AuthenticateBearerOptions,
): Promise<AuthContext> {
  const raw = extractBearer(authorization);
  const oauth = options?.oauth ?? null;
  if (oauth && looksLikeJwt(raw)) {
    return authenticateOauthJwt(db, raw, oauth);
  }
  return authenticateApiKey(db, raw);
}

export function requirePermission(auth: AuthContext, perm: Permission): void {
  if (!auth.permissions.includes(perm)) {
    throw new EngramError(
      "forbidden",
      `API key lacks '${perm}' permission`,
      403,
    );
  }
}

/**
 * Discriminated project-access mode for API-key allowlists.
 * - `null` → all projects in the workspace
 * - `[]` → no projects allowed (hard filter; never "no filter")
 * - non-empty uuid[] → allowlist only
 */
export type ProjectAccessMode =
  | { kind: "all" }
  | { kind: "none" }
  | { kind: "allowlist"; ids: readonly string[] };

export function projectAccessMode(
  allowedProjectIds: string[] | null | undefined,
): ProjectAccessMode {
  if (allowedProjectIds == null) return { kind: "all" };
  if (allowedProjectIds.length === 0) return { kind: "none" };
  return { kind: "allowlist", ids: allowedProjectIds };
}

export function isProjectAllowed(
  auth: AuthContext,
  projectId: string | null | undefined,
): boolean {
  if (!projectId) return false;
  const mode = projectAccessMode(auth.allowedProjectIds);
  switch (mode.kind) {
    case "all":
      return true;
    case "none":
      return false;
    case "allowlist":
      return mode.ids.includes(projectId);
    default: {
      const _exhaustive: never = mode;
      void _exhaustive;
      return false;
    }
  }
}

export function assertProjectAllowed(
  auth: AuthContext,
  projectId: string,
): void {
  if (!isProjectAllowed(auth, projectId)) {
    throw new EngramError(
      "forbidden",
      "API key is not allowed to access this project",
      403,
    );
  }
}

export const ADMIN_ROLES: readonly MemberRole[] = ["owner", "admin"];

export function isWorkspaceAdmin(role: MemberRole | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function requireWorkspaceRole(
  auth: AuthContext,
  allowed: readonly MemberRole[],
  action = "perform this action",
): MemberRole {
  if (!auth.role || !allowed.includes(auth.role)) {
    throw new EngramError(
      "forbidden",
      `Insufficient workspace role to ${action} (requires ${allowed.join(" or ")})`,
      403,
    );
  }
  return auth.role;
}

/** Normalize Better Auth comma-separated role strings into the highest Engram role. */
export function normalizeMemberRole(raw: string | null | undefined): MemberRole {
  if (!raw) return "member";
  const roles = raw
    .split(",")
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  if (roles.includes("owner")) return "owner";
  if (roles.includes("admin")) return "admin";
  return "member";
}
