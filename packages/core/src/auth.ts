import type { Pool, PoolClient } from "pg";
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
  type Permission,
} from "./types.js";

interface AuthLookupRow {
  api_key_id: string;
  workspace_id: string;
  workspace_slug: string;
  user_id: string;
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
  is_member: boolean;
}

const AUTH_SQL = `
  SELECT
    k.id AS api_key_id,
    k.workspace_id,
    w.slug AS workspace_slug,
    k.user_id,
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
  WHERE k.key_hash = $1
  LIMIT 1
`;

const OAUTH_LOOKUP_SQL = `
  SELECT
    u.id AS user_id,
    w.id AS workspace_id,
    w.slug AS workspace_slug,
    w.allow_personal_lessons_overlay,
    EXISTS (
      SELECT 1
      FROM workspace_members m
      WHERE m.workspace_id = w.id
        AND m.user_id = u.id
    ) AS is_member
  FROM users u
  CROSS JOIN workspaces w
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
  db: Pool | PoolClient,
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
    permissions,
    allowedProjectIds: row.allowed_project_ids,
    allowUserLessonsRead:
      row.allow_user_lessons_read && row.allow_personal_lessons_overlay,
    allowUserLessonsWrite: row.allow_user_lessons_write,
    keyPrefix: row.key_prefix,
  };
}

async function authenticateOauthJwt(
  db: Pool | PoolClient,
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
  db: Pool | PoolClient,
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

export function assertProjectAllowed(
  auth: AuthContext,
  projectId: string,
): void {
  if (
    auth.allowedProjectIds !== null &&
    auth.allowedProjectIds.length > 0 &&
    !auth.allowedProjectIds.includes(projectId)
  ) {
    throw new EngramError(
      "forbidden",
      "API key is not allowed to access this project",
      403,
    );
  }
}
