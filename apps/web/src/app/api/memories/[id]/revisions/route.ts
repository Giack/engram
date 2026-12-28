import {
  ListMemoryRevisionsInputSchema,
  listMemoryRevisions,
} from "@engram/core";
import { getAppPool } from "@/lib/db";
import { jsonError, jsonOk } from "@/lib/http";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    const { id } = await ctx.params;
    const input = ListMemoryRevisionsInputSchema.parse({ memory_id: id });
    const result = await listMemoryRevisions(getAppPool(), authContext, input);
    return jsonOk(result);
  } catch (err) {
    return jsonError(err);
  }
}
