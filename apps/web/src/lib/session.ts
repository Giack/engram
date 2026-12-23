import { headers } from "next/headers";
import {
  authContextFromExternalIds,
  EngramError,
  normalizeMemberRole,
  syncWorkspaceMembership,
  type AuthContext,
  type MemberRole,
} from "@engram/core";
import { getAuth, type EngramAuth } from "./auth";
import { getAppPool, getAuthPool } from "./db";

function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s.length > 0 ? s : "workspace";
}

type SessionResult = NonNullable<
  Awaited<ReturnType<EngramAuth["api"]["getSession"]>>
>;

export interface UserWorkspaceSummary {
  organizationId: string;
  name: string;
  slug: string;
  role: MemberRole;
  plan: string;
}

export async function listUserWorkspaces(
  userId: string,
): Promise<UserWorkspaceSummary[]> {
  const pool = getAuthPool();
  const { rows } = await pool.query<{
    organization_id: string;
    org_name: string;
    org_slug: string;
    role: string;
    plan: string | null;
  }>(
    `
    SELECT
      o.id AS organization_id,
      o.name AS org_name,
      o.slug AS org_slug,
      m.role AS role,
      w.plan AS plan
    FROM member m
    JOIN organization o ON o.id = m."organizationId"
    LEFT JOIN workspaces w ON w.external_org_id = o.id
    WHERE m."userId" = $1
    ORDER BY m."createdAt" ASC
    `,
    [userId],
  );
  return rows.map((row) => ({
    organizationId: row.organization_id,
    name: row.org_name,
    slug: row.org_slug,
    role: normalizeMemberRole(row.role),
    plan: row.plan ?? "free",
  }));
}

interface MembershipRow {
  organization_id: string;
  role: string;
  org_slug: string;
  org_name: string;
}

export async function requireDashboardAuth(): Promise<{
  authContext: AuthContext;
  session: SessionResult;
  organizationId: string;
}> {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });
  if (!session?.user) {
    throw new EngramError("unauthorized", "Not signed in", 401);
  }

  const authPool = getAuthPool();
  const activeOrgId =
    (session.session as { activeOrganizationId?: string | null })
      .activeOrganizationId ?? null;

  let membership: MembershipRow | undefined;

  if (activeOrgId) {
    const res = await authPool.query<MembershipRow>(
      `
      SELECT
        m."organizationId" AS organization_id,
        m.role AS role,
        o.slug AS org_slug,
        o.name AS org_name
      FROM member m
      JOIN organization o ON o.id = m."organizationId"
      WHERE m."userId" = $1
        AND m."organizationId" = $2
      LIMIT 1
      `,
      [session.user.id, activeOrgId],
    );
    membership = res.rows[0];
  }

  if (!membership) {
    const fallbackRes = await authPool.query<MembershipRow>(
      `
      SELECT
        m."organizationId" AS organization_id,
        m.role AS role,
        o.slug AS org_slug,
        o.name AS org_name
      FROM member m
      JOIN organization o ON o.id = m."organizationId"
      WHERE m."userId" = $1
      ORDER BY m."createdAt" ASC
      LIMIT 1
      `,
      [session.user.id],
    );
    membership = fallbackRes.rows[0];

    if (membership) {
      await authPool.query(
        `UPDATE session SET "activeOrganizationId" = $2 WHERE id = $1`,
        [session.session.id, membership.organization_id],
      );
    }
  }

  if (!membership) {
    throw new EngramError(
      "forbidden",
      "No active organization — join or create a workspace",
      403,
    );
  }

  // Keep Engram user/workspace/role synchronized with authoritative Better Auth membership.
  await syncWorkspaceMembership(authPool, {
    external_auth_id: session.user.id,
    email: session.user.email,
    external_org_id: membership.organization_id,
    workspace_slug: slugify(membership.org_slug || membership.org_name),
    workspace_name: membership.org_name,
    role: normalizeMemberRole(membership.role),
  });

  const authContext = await authContextFromExternalIds(
    getAppPool(),
    session.user.id,
    membership.organization_id,
    { permissions: ["read", "write"], allowUserLessonsWrite: true },
  );

  return {
    authContext,
    session,
    organizationId: membership.organization_id,
  };
}
