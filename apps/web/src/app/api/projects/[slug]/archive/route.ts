import { ProjectArchiveInputSchema, projectSetArchived } from "@engram/core";
import { getAppPool } from "@/lib/db";
import { jsonError, jsonOk } from "@/lib/http";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ slug: string }> },
): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    const { slug } = await ctx.params;
    const body = (await req.json().catch(() => ({}))) as {
      archived?: boolean;
    };
    const input = ProjectArchiveInputSchema.parse({
      slug,
      archived: body.archived ?? true,
    });
    const result = await projectSetArchived(getAppPool(), authContext, input);
    return jsonOk(result);
  } catch (err) {
    return jsonError(err);
  }
}
