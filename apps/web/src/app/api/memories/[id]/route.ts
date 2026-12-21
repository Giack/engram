import {
  ArchiveInputSchema,
  SetMemoryPinnedInputSchema,
  UpdateMemoryInputSchema,
  memoryOps,
  setMemoryPinned,
  updateMemory,
} from "@engram/core";
import { getAppPool } from "@/lib/db";
import { jsonError, jsonOk } from "@/lib/http";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function PATCH(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    const { id } = await ctx.params;
    const body = (await req.json()) as Record<string, unknown>;

    if (typeof body.pinned === "boolean" && Object.keys(body).length === 1) {
      const input = SetMemoryPinnedInputSchema.parse({
        memory_id: id,
        pinned: body.pinned,
      });
      const result = await setMemoryPinned(getAppPool(), authContext, input);
      return jsonOk(result);
    }

    const input = UpdateMemoryInputSchema.parse({
      memory_id: id,
      ...body,
    });
    const result = await updateMemory(getAppPool(), authContext, input);
    return jsonOk(result);
  } catch (err) {
    return jsonError(err);
  }
}

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    const { id } = await ctx.params;
    const input = ArchiveInputSchema.parse({ memory_id: id });
    const result = await memoryOps.archive(getAppPool(), authContext, input);
    return jsonOk(result);
  } catch (err) {
    return jsonError(err);
  }
}
