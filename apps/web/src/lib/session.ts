import { headers } from "next/headers";
import {
  authContextFromExternalIds,
  EngramError,
  provisionEngramTenant,
  type AuthContext,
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

export async function requireDashboardAuth(): Promise<{
  authContext: AuthContext;
  session: SessionResult;
}> {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });
  if (!session?.user) {
    throw new EngramError("unauthorized", "Not signed in", 401);
  }

  let orgId =
    (session.session as { activeOrganizationId?: string | null })
      .activeOrganizationId ?? null;

  if (!orgId) {
    const pool = getAuthPool();
    const member = await pool.query<{ organization_id: string }>(
      `
      SELECT "organizationId" AS organization_id
      FROM member
      WHERE "userId" = $1
      ORDER BY "createdAt" ASC
      LIMIT 1
      `,
      [session.user.id],
    );
    orgId = member.rows[0]?.organization_id ?? null;
  }

  if (!orgId) {
    throw new EngramError(
      "forbidden",
      "No active organization — complete sign-up provisioning",
      403,
    );
  }

  // Heal Engram mapping if signup hook raced or was skipped.
  await provisionEngramTenant(getAuthPool(), {
    external_auth_id: session.user.id,
    email: session.user.email,
    external_org_id: orgId,
    workspace_slug: slugify(
      `${slugify(session.user.name || session.user.email)}-${orgId.slice(0, 8)}`,
    ),
    workspace_name: session.user.name || session.user.email,
  });

  const authContext = await authContextFromExternalIds(
    getAppPool(),
    session.user.id,
    orgId,
    { permissions: ["read", "write"], allowUserLessonsWrite: true },
  );

  return { authContext, session };
}
