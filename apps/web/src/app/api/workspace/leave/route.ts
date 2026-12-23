import { headers } from "next/headers";
import { APIError } from "better-auth";
import { removeWorkspaceMembership } from "@engram/core";
import { getAuth } from "@/lib/auth";
import { getAuthPool } from "@/lib/db";
import { jsonError, jsonOk } from "@/lib/http";
import { listUserWorkspaces, requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
  try {
    const { session, organizationId } = await requireDashboardAuth();

    try {
      await getAuth().api.leaveOrganization({
        headers: await headers(),
        body: { organizationId },
      });
    } catch (err) {
      if (err instanceof APIError) {
        return jsonOk(
          {
            error: {
              code: err.body?.code ?? "leave_failed",
              message: err.body?.message ?? err.message,
            },
          },
          err.statusCode || 400,
        );
      }
      throw err;
    }

    const authPool = getAuthPool();
    await removeWorkspaceMembership(authPool, {
      external_auth_id: session.user.id,
      external_org_id: organizationId,
      revoke_api_keys: true,
    });

    const remaining = await listUserWorkspaces(session.user.id);
    const nextOrgId = remaining[0]?.organizationId ?? null;

    await authPool.query(
      `UPDATE session SET "activeOrganizationId" = $2 WHERE id = $1`,
      [session.session.id, nextOrgId],
    );

    return jsonOk({ left: true, next_organization_id: nextOrgId });
  } catch (err) {
    return jsonError(err);
  }
}
