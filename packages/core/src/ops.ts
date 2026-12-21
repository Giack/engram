import type { Pool, PoolClient } from "pg";
import { assertProjectAllowed, requirePermission } from "./auth.js";
import { packBrief, rankCandidates, type BriefResult } from "./brief.js";
import { contentHash, normalizeRepoUrl } from "./hash.js";
import { meterRead, meterWrite } from "./metering.js";
import {
  ArchiveInputSchema,
  GetBriefInputSchema,
  SaveLessonInputSchema,
  SavePersonalLessonInputSchema,
  SearchInputSchema,
  UpsertContextInputSchema,
  type ArchiveInput,
  type GetBriefInput,
  type SaveLessonInput,
  type SavePersonalLessonInput,
  type SearchInput,
  type UpsertContextInput,
} from "./schemas.js";
import { withTenantTx } from "./tenant.js";
import {
  EngramError,
  isRlsViolation,
  type AuthContext,
  type Memory,
  type Project,
} from "./types.js";

function mapMemory(row: Record<string, unknown>): Memory {
  return {
    id: String(row.id),
    scope: row.scope as Memory["scope"],
    workspace_id: (row.workspace_id as string | null) ?? null,
    project_id: (row.project_id as string | null) ?? null,
    owner_user_id: String(row.owner_user_id),
    logical_key: (row.logical_key as string | null) ?? null,
    title: String(row.title),
    content: String(row.content),
    tags: (row.tags as string[]) ?? [],
    status: row.status as Memory["status"],
    superseded_by: (row.superseded_by as string | null) ?? null,
    source_agent: String(row.source_agent),
    content_hash: String(row.content_hash),
    created_at: new Date(row.created_at as string | Date),
    updated_at: new Date(row.updated_at as string | Date),
  };
}

async function resolveProject(
  client: PoolClient,
  auth: AuthContext,
  opts: { project_slug?: string; repo_url?: string },
): Promise<Project> {
  let row: Record<string, unknown> | undefined;

  if (opts.project_slug) {
    const res = await client.query(
      `SELECT * FROM projects WHERE workspace_id = $1 AND slug = $2 LIMIT 1`,
      [auth.workspaceId, opts.project_slug],
    );
    row = res.rows[0] as Record<string, unknown> | undefined;
  } else if (opts.repo_url) {
    const normalized = normalizeRepoUrl(opts.repo_url);
    const res = await client.query(
      `
      SELECT * FROM projects
      WHERE workspace_id = $1
        AND repo_url IS NOT NULL
        AND lower(regexp_replace(regexp_replace(repo_url, '\\.git$', '', 'i'), '/$', '')) = $2
      LIMIT 1
      `,
      [auth.workspaceId, normalized],
    );
    row = res.rows[0] as Record<string, unknown> | undefined;
  }

  if (!row) {
    throw new EngramError("not_found", "Project not found", 404);
  }

  const project: Project = {
    id: String(row.id),
    workspace_id: String(row.workspace_id),
    slug: String(row.slug),
    name: String(row.name),
    repo_url: (row.repo_url as string | null) ?? null,
    default_tags: (row.default_tags as string[]) ?? [],
    created_at: new Date(row.created_at as string | Date),
  };

  assertProjectAllowed(auth, project.id);
  return project;
}

async function loadActiveProjectMemories(
  client: PoolClient,
  projectId: string,
  tags?: string[],
): Promise<Memory[]> {
  const params: unknown[] = [projectId];
  let tagClause = "";
  if (tags && tags.length > 0) {
    params.push(tags);
    tagClause = `AND tags && $${params.length}::text[]`;
  }
  const res = await client.query(
    `
    SELECT * FROM memories
    WHERE scope = 'project'
      AND project_id = $1
      AND status = 'active'
      ${tagClause}
    ORDER BY updated_at DESC
    `,
    params,
  );
  return res.rows.map((r) => mapMemory(r as Record<string, unknown>));
}

async function loadActiveLessons(
  client: PoolClient,
  scope: "workspace" | "user",
  workspaceId: string | null,
  ownerUserId: string | null,
  tags?: string[],
): Promise<Memory[]> {
  const params: unknown[] = [];
  const clauses: string[] = [
    `scope = $${params.push(scope)}`,
    `status = 'active'`,
  ];

  if (scope === "workspace") {
    clauses.push(`workspace_id = $${params.push(workspaceId)}`);
  } else {
    clauses.push(`owner_user_id = $${params.push(ownerUserId)}`);
  }

  if (tags && tags.length > 0) {
    clauses.push(`tags && $${params.push(tags)}::text[]`);
  }

  const res = await client.query(
    `
    SELECT * FROM memories
    WHERE ${clauses.join(" AND ")}
    ORDER BY updated_at DESC
    `,
    params,
  );
  return res.rows.map((r) => mapMemory(r as Record<string, unknown>));
}

export async function getBrief(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<BriefResult> {
  requirePermission(auth, "read");
  const input: GetBriefInput = GetBriefInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const project = await resolveProject(client, auth, input);
    const projectMemories = await loadActiveProjectMemories(
      client,
      project.id,
      input.tags,
    );

    const workspaceLessons = await loadActiveLessons(
      client,
      "workspace",
      auth.workspaceId,
      null,
      input.tags,
    );

    let userLessons: Memory[] = [];
    if (input.include_personal_lessons && auth.allowUserLessonsRead) {
      userLessons = await loadActiveLessons(
        client,
        "user",
        null,
        auth.userId,
        input.tags,
      );
    }

    const candidates = rankCandidates(
      projectMemories,
      workspaceLessons,
      userLessons,
    );
    const brief = packBrief(
      { id: project.id, slug: project.slug, name: project.name },
      candidates,
      input.max_tokens,
    );

    await meterRead(client, auth.workspaceId, brief.tokens_used);
    return brief;
  });
}

export interface SearchHit {
  id: string;
  scope: Memory["scope"];
  title: string;
  content: string;
  tags: string[];
  score: number;
  logical_key: string | null;
  project_id: string | null;
}

export async function searchMemories(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ hits: SearchHit[] }> {
  requirePermission(auth, "read");
  const input: SearchInput = SearchInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    let projectId: string | null = null;
    if (input.project_slug) {
      const project = await resolveProject(client, auth, {
        project_slug: input.project_slug,
      });
      projectId = project.id;
    }

    const scopes = input.scopes.filter((s) => {
      if (s === "user" && !auth.allowUserLessonsRead) return false;
      return true;
    });

    if (scopes.length === 0) {
      await meterRead(client, auth.workspaceId, 0);
      return { hits: [] };
    }

    const params: unknown[] = [input.query, scopes];
    const clauses: string[] = [
      `status = 'active'`,
      `scope = ANY($2::text[])`,
      `tsv @@ plainto_tsquery('simple', $1)`,
    ];

    if (projectId) {
      params.push(projectId);
      clauses.push(`(scope <> 'project' OR project_id = $${params.length})`);
    }

    if (input.tags && input.tags.length > 0) {
      params.push(input.tags);
      clauses.push(`tags && $${params.length}::text[]`);
    }

    params.push(input.limit);

    // FTS ranking; RRF hook exposes fts_rank for future vector fusion.
    const res = await client.query(
      `
      SELECT
        id, scope, title, content, tags, logical_key, project_id,
        ts_rank_cd(tsv, plainto_tsquery('simple', $1)) AS fts_rank
      FROM memories
      WHERE ${clauses.join(" AND ")}
      ORDER BY fts_rank DESC, updated_at DESC
      LIMIT $${params.length}
      `,
      params,
    );

    const hits: SearchHit[] = res.rows.map((r, idx) => {
      const ftsRank = Number(r.fts_rank);
      const rrf = 1 / (60 + (idx + 1));
      return {
        id: String(r.id),
        scope: r.scope as Memory["scope"],
        title: String(r.title),
        content: String(r.content),
        tags: (r.tags as string[]) ?? [],
        // vector term reserved for Phase 2: + vectorRrf
        score: ftsRank + rrf * 0,
        logical_key: (r.logical_key as string | null) ?? null,
        project_id: (r.project_id as string | null) ?? null,
      };
    });

    await meterRead(client, auth.workspaceId, 0);
    return { hits };
  });
}

export async function upsertContext(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memory: Memory; created: boolean; revised: boolean }> {
  requirePermission(auth, "write");
  const input: UpsertContextInput = UpsertContextInputSchema.parse(rawInput);
  const hash = contentHash(input.title, input.content);

  return withTenantTx(pool, auth, async (client) => {
    const project = await resolveProject(client, auth, {
      project_slug: input.project_slug,
    });

    const existingRes = await client.query(
      `
      SELECT * FROM memories
      WHERE workspace_id = $1
        AND project_id = $2
        AND logical_key = $3
        AND scope = 'project'
        AND status = 'active'
      LIMIT 1
      `,
      [auth.workspaceId, project.id, input.key],
    );
    const existing = existingRes.rows[0] as Record<string, unknown> | undefined;

    if (existing) {
      const mem = mapMemory(existing);
      if (mem.content_hash === hash && mem.title === input.title) {
        await meterWrite(client, auth.workspaceId);
        return { memory: mem, created: false, revised: false };
      }

      await client.query(
        `
        INSERT INTO memory_revisions (
          memory_id, workspace_id, owner_user_id, title, content, source_agent
        ) VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [
          mem.id,
          auth.workspaceId,
          auth.userId,
          mem.title,
          mem.content,
          mem.source_agent,
        ],
      );

      const updated = await client.query(
        `
        UPDATE memories SET
          title = $2,
          content = $3,
          tags = $4,
          source_agent = $5,
          content_hash = $6,
          updated_at = now()
        WHERE id = $1
        RETURNING *
        `,
        [
          mem.id,
          input.title,
          input.content,
          input.tags,
          input.source_agent,
          hash,
        ],
      );
      await meterWrite(client, auth.workspaceId);
      return {
        memory: mapMemory(updated.rows[0] as Record<string, unknown>),
        created: false,
        revised: true,
      };
    }

    const inserted = await client.query(
      `
      INSERT INTO memories (
        scope, workspace_id, project_id, owner_user_id, logical_key,
        title, content, tags, source_agent, content_hash
      ) VALUES (
        'project', $1, $2, $3, $4, $5, $6, $7, $8, $9
      )
      RETURNING *
      `,
      [
        auth.workspaceId,
        project.id,
        auth.userId,
        input.key,
        input.title,
        input.content,
        input.tags,
        input.source_agent,
        hash,
      ],
    );
    await meterWrite(client, auth.workspaceId);
    return {
      memory: mapMemory(inserted.rows[0] as Record<string, unknown>),
      created: true,
      revised: false,
    };
  });
}

export async function saveLesson(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memory: Memory; deduped: boolean }> {
  requirePermission(auth, "write");
  const input: SaveLessonInput = SaveLessonInputSchema.parse(rawInput);
  const hash = contentHash(input.title, input.content);

  return withTenantTx(pool, auth, async (client) => {
    const existing = await client.query(
      `
      SELECT * FROM memories
      WHERE scope = 'workspace'
        AND workspace_id = $1
        AND owner_user_id = $2
        AND content_hash = $3
        AND status = 'active'
      LIMIT 1
      `,
      [auth.workspaceId, auth.userId, hash],
    );
    if (existing.rows[0]) {
      await meterWrite(client, auth.workspaceId);
      return {
        memory: mapMemory(existing.rows[0] as Record<string, unknown>),
        deduped: true,
      };
    }

    const inserted = await client.query(
      `
      INSERT INTO memories (
        scope, workspace_id, project_id, owner_user_id,
        title, content, tags, source_agent, content_hash
      ) VALUES (
        'workspace', $1, NULL, $2, $3, $4, $5, $6, $7
      )
      RETURNING *
      `,
      [
        auth.workspaceId,
        auth.userId,
        input.title,
        input.content,
        input.tags,
        input.source_agent,
        hash,
      ],
    );
    await meterWrite(client, auth.workspaceId);
    return {
      memory: mapMemory(inserted.rows[0] as Record<string, unknown>),
      deduped: false,
    };
  });
}

export async function savePersonalLesson(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memory: Memory; deduped: boolean }> {
  requirePermission(auth, "write");
  const input: SavePersonalLessonInput =
    SavePersonalLessonInputSchema.parse(rawInput);
  const hash = contentHash(input.title, input.content);

  // RLS enforces allow_user_write. App must not soft-block the INSERT —
  // when allow_user_lessons_write=false the DB rejects with an RLS error.
  try {
    return await withTenantTx(pool, auth, async (client) => {
      const existing = await client.query(
        `
        SELECT * FROM memories
        WHERE scope = 'user'
          AND owner_user_id = $1
          AND content_hash = $2
          AND status = 'active'
        LIMIT 1
        `,
        [auth.userId, hash],
      );
      if (existing.rows[0]) {
        await meterWrite(client, auth.workspaceId);
        return {
          memory: mapMemory(existing.rows[0] as Record<string, unknown>),
          deduped: true,
        };
      }

      const inserted = await client.query(
        `
        INSERT INTO memories (
          scope, workspace_id, project_id, owner_user_id,
          title, content, tags, source_agent, content_hash
        ) VALUES (
          'user', NULL, NULL, $1, $2, $3, $4, $5, $6
        )
        RETURNING *
        `,
        [
          auth.userId,
          input.title,
          input.content,
          input.tags,
          input.source_agent,
          hash,
        ],
      );
      await meterWrite(client, auth.workspaceId);
      return {
        memory: mapMemory(inserted.rows[0] as Record<string, unknown>),
        deduped: false,
      };
    });
  } catch (err) {
    if (isRlsViolation(err)) {
      throw new EngramError(
        "rls_violation",
        "Row-level security rejected personal lesson write",
        403,
        err,
      );
    }
    throw err;
  }
}

export async function archiveMemory(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memory: Memory }> {
  requirePermission(auth, "write");
  const input: ArchiveInput = ArchiveInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const status = input.superseded_by ? "superseded" : "archived";
    const res = await client.query(
      `
      UPDATE memories SET
        status = $2,
        superseded_by = $3,
        updated_at = now()
      WHERE id = $1
      RETURNING *
      `,
      [input.memory_id, status, input.superseded_by ?? null],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "Memory not found", 404);
    }
    await meterWrite(client, auth.workspaceId);
    return { memory: mapMemory(res.rows[0] as Record<string, unknown>) };
  });
}

export const memoryOps = {
  getBrief,
  search: searchMemories,
  upsertContext,
  saveLesson,
  savePersonalLesson,
  archive: archiveMemory,
};
