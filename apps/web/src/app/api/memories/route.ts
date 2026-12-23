import {
  ArchiveInputSchema,
  EngramError,
  ListMemoriesInputSchema,
  MemoryScopeSchema,
  SaveLessonInputSchema,
  UpsertContextInputSchema,
  listMemories,
  memoryOps,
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
    const scopesRaw = url.searchParams.get("scopes");
    const scopes = scopesRaw
      ? scopesRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => MemoryScopeSchema.parse(s))
      : undefined;
    const tagsRaw = url.searchParams.get("tags");
    const tags = tagsRaw
      ? tagsRaw
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined;

    const input = ListMemoriesInputSchema.parse({
      project_slug: url.searchParams.get("project_slug") ?? undefined,
      scopes,
      tags,
      query: url.searchParams.get("query") ?? undefined,
      status: url.searchParams.get("status") ?? undefined,
      limit: url.searchParams.get("limit")
        ? Number(url.searchParams.get("limit"))
        : undefined,
      offset: url.searchParams.get("offset")
        ? Number(url.searchParams.get("offset"))
        : undefined,
    });

    const result = await listMemories(getAppPool(), authContext, input);
    return jsonOk(result);
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(req: Request): Promise<Response> {
  try {
    const { authContext } = await requireDashboardAuth();
    await enforceApiRateLimit(authContext.workspaceId);
    const body = (await req.json()) as { kind?: string } & Record<
      string,
      unknown
    >;
    const kind = body.kind ?? "lesson";

    if (kind === "context") {
      const input = UpsertContextInputSchema.parse(body);
      const result = await memoryOps.upsertContext(
        getAppPool(),
        authContext,
        input,
      );
      return jsonOk(result, 201);
    }

    if (kind === "lesson") {
      const input = SaveLessonInputSchema.parse(body);
      const result = await memoryOps.saveLesson(
        getAppPool(),
        authContext,
        input,
      );
      return jsonOk(result, 201);
    }

    if (kind === "archive") {
      const input = ArchiveInputSchema.parse(body);
      const result = await memoryOps.archive(getAppPool(), authContext, input);
      return jsonOk(result);
    }

    throw new EngramError(
      "validation_error",
      "kind must be context|lesson|archive",
      400,
    );
  } catch (err) {
    return jsonError(err);
  }
}
