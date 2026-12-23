import { MintApiKeyInputSchema, listApiKeys, mintApiKey } from "@engram/core";
import { getAppPool } from "@/lib/db";
import { enforceApiRateLimit } from "@/lib/extensions";
import { jsonError, jsonOk } from "@/lib/http";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    await enforceApiRateLimit(authContext.workspaceId);
    const result = await listApiKeys(getAppPool(), authContext);
    return jsonOk({
      ...result,
      role: authContext.role ?? "member",
      current_user_id: authContext.userId,
    });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(req: Request): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    await enforceApiRateLimit(authContext.workspaceId);
    const body = MintApiKeyInputSchema.parse(await req.json());
    const result = await mintApiKey(getAppPool(), authContext, body);
    // secret is returned once — never stored or logged by callers.
    return jsonOk(result, 201);
  } catch (err) {
    return jsonError(err);
  }
}
