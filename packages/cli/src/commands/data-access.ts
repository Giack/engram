import {
  mapMemory,
  mapProjectSummary,
  parseCodeRefsRow,
  withTenantTx,
  type AuthContext,
  type CodeRef,
  type DbPool,
  type Memory,
  type ProjectSummary,
} from "@engram/core";
import type { RemoteMcpClient } from "../storage/mcp-client.js";

export interface SnapshotData {
  projects: ProjectSummary[];
  projectContexts: Array<{ project_slug: string; memory: Memory }>;
  workspaceLessons: Memory[];
  userLessons: Memory[];
}

export interface LoadSnapshotOptions {
  projectSlug?: string;
  includePersonal?: boolean;
}

/**
 * Load all active memories from a local or Postgres `DbPool` via `withTenantTx`
 * so RLS and tenant isolation apply identically.
 */
export async function loadSnapshotFromDb(
  pool: DbPool,
  auth: AuthContext,
  opts: LoadSnapshotOptions = {},
): Promise<SnapshotData> {
  return withTenantTx(pool, auth, async (client) => {
    const projectParams: unknown[] = [];
    let projectSql = `
      SELECT id, slug, name, repo_url, default_tags, archived_at, created_at
      FROM projects
      WHERE archived_at IS NULL
    `;
    if (opts.projectSlug) {
      projectParams.push(opts.projectSlug);
      projectSql += ` AND slug = $1`;
    }
    projectSql += ` ORDER BY slug ASC`;

    const projRes = await client.query<Record<string, unknown>>(
      projectSql,
      projectParams,
    );
    const projects = projRes.rows.map(mapProjectSummary);
    const slugByProjectId = new Map(projects.map((p) => [p.id, p.slug]));

    const projectContexts: Array<{ project_slug: string; memory: Memory }> = [];
    if (projects.length > 0) {
      const ids = projects.map((p) => p.id);
      const ctxRes = await client.query<Record<string, unknown>>(
        `
        SELECT
          id, scope, workspace_id, project_id, owner_user_id, logical_key,
          title, content, tags, status, superseded_by, source_agent, origin,
          content_hash, pinned, memory_type, expires_at, last_hit_at,
          code_refs, verified_at, stale_reason, stale_detected_at,
          created_at, updated_at
        FROM memories
        WHERE scope = 'project'
          AND status = 'active'
          AND (expires_at IS NULL OR expires_at > now())
          AND project_id = ANY($1::uuid[])
        ORDER BY logical_key ASC, updated_at DESC
        `,
        [ids],
      );
      for (const row of ctxRes.rows) {
        const mem = mapMemory(row);
        const slug = mem.project_id ? slugByProjectId.get(mem.project_id) : undefined;
        if (slug) {
          projectContexts.push({ project_slug: slug, memory: mem });
        }
      }
    }

    const wsRes = await client.query<Record<string, unknown>>(
      `
      SELECT
        id, scope, workspace_id, project_id, owner_user_id, logical_key,
        title, content, tags, status, superseded_by, source_agent, origin,
        content_hash, pinned, memory_type, expires_at, last_hit_at,
        code_refs, verified_at, stale_reason, stale_detected_at,
        created_at, updated_at
      FROM memories
      WHERE scope = 'workspace'
        AND status = 'active'
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY pinned DESC, updated_at DESC
      `,
    );
    const workspaceLessons = wsRes.rows.map(mapMemory);

    let userLessons: Memory[] = [];
    if (opts.includePersonal && auth.allowUserLessonsRead) {
      const userRes = await client.query<Record<string, unknown>>(
        `
        SELECT
          id, scope, workspace_id, project_id, owner_user_id, logical_key,
          title, content, tags, status, superseded_by, source_agent, origin,
          content_hash, pinned, memory_type, expires_at, last_hit_at,
          code_refs, verified_at, stale_reason, stale_detected_at,
          created_at, updated_at
        FROM memories
        WHERE scope = 'user'
          AND status = 'active'
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY pinned DESC, updated_at DESC
        `,
      );
      userLessons = userRes.rows.map(mapMemory);
    }

    return {
      projects,
      projectContexts,
      workspaceLessons,
      userLessons,
    };
  });
}

interface RemoteProject {
  id: string;
  slug: string;
  name: string;
  repo_url?: string | null;
  default_tags?: string[];
  archived_at?: string | null;
  created_at?: string;
}

interface RemoteBriefItem {
  id: string;
  scope: "project" | "workspace" | "user";
  title: string;
  content: string;
  tags: string[];
  logical_key: string | null;
  source_agent: string;
  origin?: "agent" | "user_stated" | "external_unverified";
  code_refs?: CodeRef[];
  stale_reason?: string | null;
  updated_at: string;
}

function toPseudoMemory(item: RemoteBriefItem, projectId: string | null): Memory {
  return {
    id: item.id,
    scope: item.scope,
    workspace_id: null,
    project_id: projectId,
    owner_user_id: "",
    logical_key: item.logical_key,
    title: item.title,
    content: item.content,
    tags: item.tags ?? [],
    status: "active",
    superseded_by: null,
    source_agent: item.source_agent ?? "remote",
    origin: item.origin ?? "agent",
    content_hash: "",
    pinned: false,
    memory_type: null,
    expires_at: null,
    last_hit_at: null,
    code_refs: parseCodeRefsRow(item.code_refs),
    verified_at: null,
    stale_reason: item.stale_reason ?? null,
    stale_detected_at: null,
    created_at: new Date(item.updated_at),
    updated_at: new Date(item.updated_at),
  };
}

/**
 * Load active project context and lessons from a remote Engram MCP endpoint.
 */
export async function loadSnapshotFromMcp(
  client: RemoteMcpClient,
  opts: LoadSnapshotOptions = {},
): Promise<SnapshotData> {
  const listRes = await client.callTool<{ projects?: RemoteProject[] }>(
    "project_list",
    { include_archived: false },
  );
  const allProjects = listRes.projects ?? [];
  const filtered = opts.projectSlug
    ? allProjects.filter((p) => p.slug === opts.projectSlug)
    : allProjects;

  const projects: ProjectSummary[] = filtered.map((p) => ({
    id: p.id,
    slug: p.slug,
    name: p.name,
    repo_url: p.repo_url ?? null,
    default_tags: p.default_tags ?? [],
    archived_at: p.archived_at ? new Date(p.archived_at) : null,
    created_at: p.created_at ? new Date(p.created_at) : new Date(0),
  }));

  const projectContexts: Array<{ project_slug: string; memory: Memory }> = [];
  const wsMap = new Map<string, Memory>();
  const userMap = new Map<string, Memory>();

  for (const project of projects) {
    const brief = await client.callTool<{ items?: RemoteBriefItem[] }>(
      "memory_get_brief",
      {
        project_slug: project.slug,
        detail: "full",
        format: "json",
        max_tokens: 4000,
        include_personal_lessons: Boolean(opts.includePersonal),
      },
    );
    for (const item of brief.items ?? []) {
      if (item.scope === "project") {
        projectContexts.push({
          project_slug: project.slug,
          memory: toPseudoMemory(item, project.id),
        });
      } else if (item.scope === "workspace" && !wsMap.has(item.id)) {
        wsMap.set(item.id, toPseudoMemory(item, null));
      } else if (
        item.scope === "user" &&
        opts.includePersonal &&
        !userMap.has(item.id)
      ) {
        userMap.set(item.id, toPseudoMemory(item, null));
      }
    }
  }

  return {
    projects,
    projectContexts,
    workspaceLessons: Array.from(wsMap.values()),
    userLessons: Array.from(userMap.values()),
  };
}
