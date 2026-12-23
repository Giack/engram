import {
  UpdateWorkspaceInputSchema,
  getWorkspace,
  updateWorkspace,
} from "@engram/core";
import { getAppPool } from "@/lib/db";
import { jsonError, jsonOk } from "@/lib/http";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    const result = await getWorkspace(getAppPool(), authContext);
    return jsonOk({ ...result, role: authContext.role ?? "member" });
  } catch (err) {
    return jsonError(err);
  }
}

export async function PATCH(req: Request): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    const body = UpdateWorkspaceInputSchema.parse(await req.json());
    const result = await updateWorkspace(getAppPool(), authContext, body);
    return jsonOk({ ...result, role: authContext.role ?? "member" });
  } catch (err) {
    return jsonError(err);
  }
}
