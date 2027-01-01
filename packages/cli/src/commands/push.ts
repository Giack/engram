import { openLocalStorage } from "../storage/local.js";
import { createRemoteMcpClient } from "../storage/mcp-client.js";
import { loadSnapshotFromDb, type SnapshotData } from "./data-access.js";

export interface PushCommandOptions {
  url: string;
  apiKey?: string;
  projectSlug?: string;
  skipUserLessons?: boolean;
  dryRun?: boolean;
  dataDir?: string;
  fetchImpl?: typeof fetch;
  /** Optional pre-loaded snapshot (internal/testing). */
  snapshot?: SnapshotData;
}

export interface PushResult {
  dryRun: boolean;
  endpoint: string;
  projectsPushed: number;
  contextsCreated: number;
  contextsRevised: number;
  contextsUnchanged: number;
  workspaceLessonsNew: number;
  workspaceLessonsDeduped: number;
  userLessonsNew: number;
  userLessonsDeduped: number;
  userLessonsSkipped: number;
}

/**
 * Push active memories from local PGLite to a remote Engram Team / Cloud
 * instance over Streamable HTTP MCP, preserving metadata (`memory_type`,
 * `origin`, `pinned`, `tags`, `expires_at`, `source_agent`).
 */
export async function runPush(opts: PushCommandOptions): Promise<PushResult> {
  const dryRun = Boolean(opts.dryRun);
  const skipUserLessons = Boolean(opts.skipUserLessons);

  if (!dryRun && !opts.apiKey) {
    throw new Error("ENGRAM_API_KEY (or --api-key) is required for engram push");
  }

  let snapshot: SnapshotData;
  if (opts.snapshot) {
    snapshot = opts.snapshot;
  } else {
    const local = await openLocalStorage({ dataDir: opts.dataDir });
    try {
      snapshot = await loadSnapshotFromDb(local.pool, local.auth, {
        projectSlug: opts.projectSlug,
        includePersonal: !skipUserLessons,
      });
    } finally {
      await local.close();
    }
  }

  const client = createRemoteMcpClient({
    url: opts.url,
    apiKey: opts.apiKey ?? "dry-run",
    fetchImpl: opts.fetchImpl,
  });

  if (dryRun) {
    return {
      dryRun: true,
      endpoint: client.endpoint,
      projectsPushed: snapshot.projects.length,
      contextsCreated: snapshot.projectContexts.length,
      contextsRevised: 0,
      contextsUnchanged: 0,
      workspaceLessonsNew: snapshot.workspaceLessons.length,
      workspaceLessonsDeduped: 0,
      userLessonsNew: skipUserLessons ? 0 : snapshot.userLessons.length,
      userLessonsDeduped: 0,
      userLessonsSkipped: skipUserLessons ? snapshot.userLessons.length : 0,
    };
  }

  let contextsCreated = 0;
  let contextsRevised = 0;
  let contextsUnchanged = 0;
  let workspaceLessonsNew = 0;
  let workspaceLessonsDeduped = 0;
  let userLessonsNew = 0;
  let userLessonsDeduped = 0;

  for (const project of snapshot.projects) {
    await client.callTool("project_upsert", {
      slug: project.slug,
      name: project.name,
      ...(project.repo_url ? { repo_url: project.repo_url } : {}),
      ...(project.default_tags.length > 0
        ? { default_tags: project.default_tags }
        : {}),
    });
  }

  for (const item of snapshot.projectContexts) {
    const m = item.memory;
    const res = await client.callTool<{ created?: boolean; revised?: boolean }>(
      "memory_upsert_context",
      {
        project_slug: item.project_slug,
        key: m.logical_key,
        title: m.title,
        content: m.content,
        tags: m.tags,
        source_agent: m.source_agent,
        origin: m.origin,
        ...(m.memory_type ? { memory_type: m.memory_type } : {}),
        ...(m.code_refs.length > 0 ? { code_refs: m.code_refs } : {}),
        ...(m.expires_at ? { expires_at: m.expires_at.toISOString() } : {}),
      },
    );
    if (res.created) contextsCreated += 1;
    else if (res.revised) contextsRevised += 1;
    else contextsUnchanged += 1;
  }

  for (const m of snapshot.workspaceLessons) {
    const res = await client.callTool<{ deduped?: boolean }>(
      "memory_save_lesson",
      {
        scope: "workspace",
        title: m.title,
        content: m.content,
        tags: m.tags.length > 0 ? m.tags : ["general"],
        source_agent: m.source_agent,
        origin: m.origin,
        pinned: m.pinned,
        ...(m.memory_type ? { memory_type: m.memory_type } : {}),
        ...(m.code_refs.length > 0 ? { code_refs: m.code_refs } : {}),
        ...(m.expires_at ? { expires_at: m.expires_at.toISOString() } : {}),
      },
    );
    if (res.deduped) workspaceLessonsDeduped += 1;
    else workspaceLessonsNew += 1;
  }

  if (!skipUserLessons) {
    for (const m of snapshot.userLessons) {
      const res = await client.callTool<{ deduped?: boolean }>(
        "memory_save_lesson",
        {
          scope: "user",
          title: m.title,
          content: m.content,
          tags: m.tags.length > 0 ? m.tags : ["personal"],
          source_agent: m.source_agent,
          origin: m.origin,
          pinned: m.pinned,
          ...(m.memory_type ? { memory_type: m.memory_type } : {}),
          ...(m.code_refs.length > 0 ? { code_refs: m.code_refs } : {}),
          ...(m.expires_at ? { expires_at: m.expires_at.toISOString() } : {}),
        },
      );
      if (res.deduped) userLessonsDeduped += 1;
      else userLessonsNew += 1;
    }
  }

  return {
    dryRun: false,
    endpoint: client.endpoint,
    projectsPushed: snapshot.projects.length,
    contextsCreated,
    contextsRevised,
    contextsUnchanged,
    workspaceLessonsNew,
    workspaceLessonsDeduped,
    userLessonsNew,
    userLessonsDeduped,
    userLessonsSkipped: skipUserLessons ? snapshot.userLessons.length : 0,
  };
}
