import type { Pool, PoolClient } from "pg";
import { sha256Hex } from "./hash.js";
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

export async function authenticateBearer(
  db: Pool | PoolClient,
  authorization: string | undefined | null,
): Promise<AuthContext> {
  const raw = extractBearer(authorization);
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
