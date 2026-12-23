import {
  memoryOps,
  ProjectListInputSchema,
  ProjectUpsertInputSchema,
} from "@engram/core";
import { getAppPool } from "@/lib/db";
import { enforceApiRateLimit } from "@/lib/extensions";
import { jsonError, jsonOk } from "@/lib/http";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    await enforceApiRateLimit(authContext.workspaceId);
    const url = new URL(req.url);
    const input = ProjectListInputSchema.parse({
      include_archived: url.searchParams.get("include_archived") === "true",
    });
    const result = await memoryOps.projectList(
      getAppPool(),
      authContext,
      input,
    );
    return jsonOk({ ...result, role: authContext.role ?? "member" });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(req: Request): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    await enforceApiRateLimit(authContext.workspaceId);
    const body = ProjectUpsertInputSchema.parse(await req.json());
    const result = await memoryOps.projectUpsert(
      getAppPool(),
      authContext,
      body,
    );
    return jsonOk(result, result.created ? 201 : 200);
  } catch (err) {
    return jsonError(err);
  }
}
