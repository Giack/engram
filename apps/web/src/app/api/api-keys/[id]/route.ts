import { RevokeApiKeyInputSchema, revokeApiKey } from "@engram/core";
import { getAppPool } from "@/lib/db";
import { jsonError, jsonOk } from "@/lib/http";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    const { id } = await ctx.params;
    const input = RevokeApiKeyInputSchema.parse({ api_key_id: id });
    const result = await revokeApiKey(getAppPool(), authContext, input);
    return jsonOk(result);
  } catch (err) {
    return jsonError(err);
  }
}
