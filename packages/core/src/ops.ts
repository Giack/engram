import type { Pool, PoolClient } from "pg";
import { assertProjectAllowed, requirePermission } from "./auth.js";
import {
  applyBriefDetail,
  isLessonRelevant,
  packBriefWithQuotas,
  rankLessonCandidates,
  rankProjectCandidates,
  tagOverlapCount,
  type BriefResult,
} from "./brief.js";
import {
  rrfScore,
  toVectorLiteral,
  type EmbeddingProvider,
} from "./embeddings.js";
import {
  contentHash,
  normalizeRepoUrl,
  normalizeRepoUrlSql,
} from "./hash.js";
import { meterRead, meterWrite } from "./metering.js";
import type { QuotaEnforcer } from "./quotas.js";
import {
  ArchiveInputSchema,
  GetBriefInputSchema,
  GetMemoriesInputSchema,
  ProjectListInputSchema,
  ProjectUpsertInputSchema,
  SaveLessonInputSchema,
  SavePersonalLessonInputSchema,
  SearchInputSchema,
  UpsertContextInputSchema,
  type ArchiveInput,
  type GetBriefInput,
  type GetMemoriesInput,
  type ProjectListInput,
  type ProjectUpsertInput,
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
  type EmbeddingsMode,
  type Memory,
  type Project,
} from "./types.js";

/** Public project shape returned by project_list / project_upsert. */
export interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  repo_url: string | null;
  default_tags: string[];
  archived_at: Date | null;
  created_at: Date;
}

export function mapProjectSummary(row: Record<string, unknown>): ProjectSummary {
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    repo_url: (row.repo_url as string | null) ?? null,
    default_tags: (row.default_tags as string[]) ?? [],
    archived_at: row.archived_at
      ? new Date(row.archived_at as string | Date)
      : null,
    created_at: new Date(row.created_at as string | Date),
  };
}

function isUniqueViolation(err: unknown, constraint?: string): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; constraint?: string };
  if (e.code !== "23505") return false;
  if (!constraint) return true;
  return e.constraint === constraint;
}

export interface MemoryOpsDeps {
  /** Injected embedder; null disables vector path even when mode !== none. */
  embeddings?: EmbeddingProvider | null;
  /** Optional cloud quota enforcer; undefined / NoopQuotaEnforcer skips all checks. */
  quotas?: QuotaEnforcer | null;
}

export function mapMemory(row: Record<string, unknown>): Memory {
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
    pinned: Boolean(row.pinned),
    last_hit_at: row.last_hit_at
      ? new Date(row.last_hit_at as string | Date)
      : null,
    created_at: new Date(row.created_at as string | Date),
    updated_at: new Date(row.updated_at as string | Date),
  };
}

let embeddingColumnCache: boolean | null = null;

/** Detect halfvec embedding column (cached per process). */
export async function hasEmbeddingColumn(
  client: PoolClient,
): Promise<boolean> {
  if (embeddingColumnCache !== null) return embeddingColumnCache;
  const res = await client.query<{ ok: boolean }>(
    `
    SELECT (
      to_regtype('halfvec') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'memories'
          AND column_name = 'embedding'
      )
    ) AS ok
    `,
  );
  embeddingColumnCache = Boolean(res.rows[0]?.ok);
  return embeddingColumnCache;
}

/** Test helper — reset cached halfvec detection. */
export function resetEmbeddingColumnCache(): void {
  embeddingColumnCache = null;
}

async function getWorkspaceEmbeddingsMode(
  client: PoolClient,
  workspaceId: string,
): Promise<EmbeddingsMode> {
  const res = await client.query<{ embeddings_mode: EmbeddingsMode }>(
    `SELECT embeddings_mode FROM workspaces WHERE id = $1 LIMIT 1`,
    [workspaceId],
  );
  return res.rows[0]?.embeddings_mode ?? "none";
}

async function maybeEmbedText(
  deps: MemoryOpsDeps | undefined,
  mode: EmbeddingsMode,
  text: string,
): Promise<number[] | null> {
  if (mode === "none") return null;
  const provider = deps?.embeddings;
  if (!provider) return null;
  try {
    const [vec] = await provider.embed([text]);
    return vec ?? null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[engram] embedding failed:", message);
    return null;
  }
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
        AND ${normalizeRepoUrlSql("repo_url")} = $2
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
    archived_at: row.archived_at
      ? new Date(row.archived_at as string | Date)
      : null,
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

interface LessonMatchScores {
  matchedIds: Set<string>;
  scores: Map<string, number>;
}

/**
 * Match lessons against task_hint via FTS, or hybrid RRF when embeddings are live.
 */
async function matchLessonsByTaskHint(
  client: PoolClient,
  auth: AuthContext,
  scope: "workspace" | "user",
  taskHint: string,
  deps: MemoryOpsDeps | undefined,
): Promise<LessonMatchScores> {
  const mode = await getWorkspaceEmbeddingsMode(client, auth.workspaceId);
  const canEmbed =
    mode !== "none" &&
    Boolean(deps?.embeddings) &&
    (await hasEmbeddingColumn(client));

  let queryVec: number[] | null = null;
  if (canEmbed) {
    queryVec = await maybeEmbedText(deps, mode, taskHint);
  }

  const params: unknown[] = [taskHint, scope];
  const scopeClause =
    scope === "workspace"
      ? `workspace_id = $${params.push(auth.workspaceId)}`
      : `owner_user_id = $${params.push(auth.userId)}`;

  const provider = deps?.embeddings;
  if (queryVec && provider) {
    params.push(toVectorLiteral(queryVec));
    const embParam = params.length;
    params.push(provider.model);
    const modelParam = params.length;
    const res = await client.query(
      `
      WITH base AS (
        SELECT id, tsv, embedding, embedding_model
        FROM memories
        WHERE status = 'active'
          AND scope = $2
          AND ${scopeClause}
      ),
      fts AS (
        SELECT id,
               row_number() OVER (
                 ORDER BY ts_rank_cd(tsv, plainto_tsquery('simple', $1)) DESC,
                          id
               ) AS rank_fts
        FROM base
        WHERE tsv @@ plainto_tsquery('simple', $1)
      ),
      vec AS (
        SELECT id,
               row_number() OVER (
                 ORDER BY embedding <=> $${embParam}::halfvec(1536),
                          id
               ) AS rank_vec
        FROM base
        WHERE embedding IS NOT NULL
          AND embedding_model = $${modelParam}
      )
      SELECT
        coalesce(fts.id, vec.id) AS id,
        fts.rank_fts,
        vec.rank_vec
      FROM fts
      FULL OUTER JOIN vec ON vec.id = fts.id
      `,
      params,
    );

    const matchedIds = new Set<string>();
    const scores = new Map<string, number>();
    for (const row of res.rows) {
      const id = String(row.id);
      matchedIds.add(id);
      scores.set(
        id,
        rrfScore(
          row.rank_fts != null ? Number(row.rank_fts) : null,
          row.rank_vec != null ? Number(row.rank_vec) : null,
        ),
      );
    }
    return { matchedIds, scores };
  }

  const res = await client.query(
    `
    SELECT
      id,
      ts_rank_cd(tsv, plainto_tsquery('simple', $1)) AS fts_rank,
      row_number() OVER (
        ORDER BY ts_rank_cd(tsv, plainto_tsquery('simple', $1)) DESC,
                 updated_at DESC
      ) AS rank_fts
    FROM memories
    WHERE status = 'active'
      AND scope = $2
      AND ${scopeClause}
      AND tsv @@ plainto_tsquery('simple', $1)
    `,
    params,
  );

  const matchedIds = new Set<string>();
  const scores = new Map<string, number>();
  for (const row of res.rows) {
    const id = String(row.id);
    matchedIds.add(id);
    scores.set(id, rrfScore(Number(row.rank_fts), null));
  }
  return { matchedIds, scores };
}

/**
 * Update last_hit_at on returned lessons without failing the read.
 * Workspace lessons require write permission; user lessons require allowUserLessonsWrite.
 */
async function touchLastHitAtSafe(
  client: PoolClient,
  auth: AuthContext,
  lessons: Memory[],
): Promise<void> {
  const ids: string[] = [];
  const canWriteWorkspace = auth.permissions.includes("write");
  for (const m of lessons) {
    if (m.scope === "workspace" && canWriteWorkspace) {
      ids.push(m.id);
    } else if (m.scope === "user" && auth.allowUserLessonsWrite) {
      ids.push(m.id);
    }
  }
  if (ids.length === 0) return;
  try {
    await client.query(
      `UPDATE memories SET last_hit_at = now() WHERE id = ANY($1::uuid[])`,
      [ids],
    );
  } catch {
    // Never let last_hit_at tracking fail a brief read.
  }
}

function unionTags(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])];
}

export async function getBrief(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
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
    );

    let userLessons: Memory[] = [];
    if (input.include_personal_lessons && auth.allowUserLessonsRead) {
      userLessons = await loadActiveLessons(
        client,
        "user",
        null,
        auth.userId,
      );
    }

    const relevanceTags = unionTags(project.default_tags, input.tags ?? []);

    let wsHint: LessonMatchScores | null = null;
    let userHint: LessonMatchScores | null = null;
    if (input.task_hint) {
      wsHint = await matchLessonsByTaskHint(
        client,
        auth,
        "workspace",
        input.task_hint,
        deps,
      );
      if (userLessons.length > 0) {
        userHint = await matchLessonsByTaskHint(
          client,
          auth,
          "user",
          input.task_hint,
          deps,
        );
      }
    }

    const relevantWs = workspaceLessons.filter((m) =>
      isLessonRelevant({
        memory: m,
        relevanceTags,
        taskHintMatchedIds: wsHint?.matchedIds ?? null,
      }),
    );
    const relevantUser = userLessons.filter((m) =>
      isLessonRelevant({
        memory: m,
        relevanceTags,
        taskHintMatchedIds: userHint?.matchedIds ?? null,
      }),
    );

    const relevanceScores = new Map<string, number>();
    if (input.task_hint) {
      for (const [id, score] of wsHint?.scores ?? []) {
        relevanceScores.set(id, score);
      }
      for (const [id, score] of userHint?.scores ?? []) {
        relevanceScores.set(id, score);
      }
    } else {
      for (const m of [...relevantWs, ...relevantUser]) {
        relevanceScores.set(m.id, tagOverlapCount(m.tags, relevanceTags));
      }
    }

    const brief = packBriefWithQuotas(
      { id: project.id, slug: project.slug, name: project.name },
      rankProjectCandidates(projectMemories),
      rankLessonCandidates(relevantWs, { relevanceTags, relevanceScores }),
      rankLessonCandidates(relevantUser, { relevanceTags, relevanceScores }),
      input.max_tokens,
      0,
    );

    const includedLessonIds = new Set(
      brief.items.filter((i) => i.scope !== "project").map((i) => i.id),
    );
    const withOmitted: BriefResult = {
      ...brief,
      omitted_lessons_count:
        workspaceLessons.length + userLessons.length - includedLessonIds.size,
    };
    const result = applyBriefDetail(withOmitted, input.detail);

    const hitLessons = [...relevantWs, ...relevantUser].filter((m) =>
      includedLessonIds.has(m.id),
    );
    await touchLastHitAtSafe(client, auth, hitLessons);

    await meterRead(client, auth.workspaceId, result.tokens_used);
    return result;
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

/** Public memory shape returned by memory_get (active rows only). */
export interface MemoryGetItem {
  id: string;
  scope: Memory["scope"];
  title: string;
  content: string;
  tags: string[];
  logical_key: string | null;
  project_id: string | null;
  pinned: boolean;
  updated_at: Date;
}

/**
 * Fetch full memory bodies by UUID.
 * Missing / cross-tenant / non-allowlisted project / disallowed user-lesson
 * ids are omitted (no existence oracle). Results preserve request order after
 * dedupe. Only `status = 'active'` rows are returned (same as memory_search).
 */
export async function getMemoriesByIds(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memories: MemoryGetItem[] }> {
  requirePermission(auth, "read");
  const input: GetMemoriesInput = GetMemoriesInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      SELECT id, scope, title, content, tags, logical_key, project_id,
             pinned, updated_at
      FROM memories
      WHERE id = ANY($1::uuid[])
        AND status = 'active'
      `,
      [input.ids],
    );

    const byId = new Map<string, MemoryGetItem>();
    for (const row of res.rows) {
      const r = row as Record<string, unknown>;
      const scope = r.scope as Memory["scope"];
      const projectId = (r.project_id as string | null) ?? null;

      // Defense in depth: RLS already hides other workspaces / other users'
      // lessons and user rows when allow_user_read is false. App-layer
      // allowlist is not in RLS — silently omit non-allowed project memories.
      if (scope === "user" && !auth.allowUserLessonsRead) {
        continue;
      }
      if (scope === "project" && auth.allowedProjectIds !== null) {
        if (
          !projectId ||
          !auth.allowedProjectIds.includes(projectId)
        ) {
          continue;
        }
      }

      byId.set(String(r.id), {
        id: String(r.id),
        scope,
        title: String(r.title),
        content: String(r.content),
        tags: (r.tags as string[]) ?? [],
        logical_key: (r.logical_key as string | null) ?? null,
        project_id: projectId,
        pinned: Boolean(r.pinned),
        updated_at: new Date(r.updated_at as string | Date),
      });
    }

    const memories = input.ids
      .map((id) => byId.get(id))
      .filter((m): m is MemoryGetItem => m !== undefined);

    await meterRead(client, auth.workspaceId, 0);
    return { memories };
  });
}

/** Compact Markdown encoding of memory_get results. */
export function formatMemoriesMarkdown(memories: MemoryGetItem[]): string {
  if (memories.length === 0) {
    return "memories=0\n";
  }
  const lines: string[] = [`memories=${memories.length}`, ""];
  for (const m of memories) {
    const key = m.logical_key ?? m.scope;
    const tags = m.tags.length > 0 ? ` (${m.tags.join(", ")})` : "";
    lines.push(`### [${m.id}] ${key}: ${m.title}${tags}`);
    lines.push("");
    lines.push(m.content);
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

export async function searchMemories(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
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

    const mode = await getWorkspaceEmbeddingsMode(client, auth.workspaceId);
    const canEmbed =
      mode !== "none" &&
      Boolean(deps?.embeddings) &&
      (await hasEmbeddingColumn(client));

    let queryVec: number[] | null = null;
    if (canEmbed) {
      queryVec = await maybeEmbedText(deps, mode, input.query);
    }

    const params: unknown[] = [input.query, scopes];
    const baseFilters: string[] = [
      `status = 'active'`,
      `scope = ANY($2::text[])`,
    ];

    if (projectId) {
      params.push(projectId);
      baseFilters.push(
        `(scope <> 'project' OR project_id = $${params.length})`,
      );
    }

    if (input.tags && input.tags.length > 0) {
      params.push(input.tags);
      baseFilters.push(`tags && $${params.length}::text[]`);
    }

    const whereBase = baseFilters.join(" AND ");

    const provider = deps?.embeddings;
    if (queryVec && provider) {
      params.push(toVectorLiteral(queryVec));
      const embParam = params.length;
      params.push(provider.model);
      const modelParam = params.length;
      params.push(input.limit);
      const limitParam = params.length;

      const res = await client.query(
        `
        WITH base AS (
          SELECT id, scope, title, content, tags, logical_key, project_id,
                 tsv, embedding, embedding_model, updated_at
          FROM memories
          WHERE ${whereBase}
        ),
        fts AS (
          SELECT id,
                 row_number() OVER (
                   ORDER BY ts_rank_cd(tsv, plainto_tsquery('simple', $1)) DESC,
                            updated_at DESC
                 ) AS rank_fts
          FROM base
          WHERE tsv @@ plainto_tsquery('simple', $1)
        ),
        vec AS (
          SELECT id,
                 row_number() OVER (
                   ORDER BY embedding <=> $${embParam}::halfvec(1536),
                            updated_at DESC
                 ) AS rank_vec
          FROM base
          WHERE embedding IS NOT NULL
            AND embedding_model = $${modelParam}
        ),
        fused AS (
          SELECT
            coalesce(fts.id, vec.id) AS id,
            fts.rank_fts,
            vec.rank_vec,
            (CASE WHEN fts.rank_fts IS NULL THEN 0 ELSE 1.0 / (60 + fts.rank_fts) END)
              + (CASE WHEN vec.rank_vec IS NULL THEN 0 ELSE 1.0 / (60 + vec.rank_vec) END)
              AS score
          FROM fts
          FULL OUTER JOIN vec ON vec.id = fts.id
        )
        SELECT
          m.id, m.scope, m.title, m.content, m.tags, m.logical_key, m.project_id,
          fused.score
        FROM fused
        JOIN memories m ON m.id = fused.id
        ORDER BY fused.score DESC, m.updated_at DESC
        LIMIT $${limitParam}
        `,
        params,
      );

      const hits: SearchHit[] = res.rows.map((r) => ({
        id: String(r.id),
        scope: r.scope as Memory["scope"],
        title: String(r.title),
        content: String(r.content),
        tags: (r.tags as string[]) ?? [],
        score: Number(r.score),
        logical_key: (r.logical_key as string | null) ?? null,
        project_id: (r.project_id as string | null) ?? null,
      }));

      await meterRead(client, auth.workspaceId, 0);
      return { hits };
    }

    // FTS-only path (embeddings_mode=none, no provider, or no halfvec column).
    params.push(input.limit);
    const res = await client.query(
      `
      SELECT
        id, scope, title, content, tags, logical_key, project_id,
        ts_rank_cd(tsv, plainto_tsquery('simple', $1)) AS fts_rank,
        row_number() OVER (
          ORDER BY ts_rank_cd(tsv, plainto_tsquery('simple', $1)) DESC,
                   updated_at DESC
        ) AS rank_fts
      FROM memories
      WHERE ${whereBase}
        AND tsv @@ plainto_tsquery('simple', $1)
      ORDER BY fts_rank DESC, updated_at DESC
      LIMIT $${params.length}
      `,
      params,
    );

    const hits: SearchHit[] = res.rows.map((r) => ({
      id: String(r.id),
      scope: r.scope as Memory["scope"],
      title: String(r.title),
      content: String(r.content),
      tags: (r.tags as string[]) ?? [],
      score: rrfScore(Number(r.rank_fts), null),
      logical_key: (r.logical_key as string | null) ?? null,
      project_id: (r.project_id as string | null) ?? null,
    }));

    await meterRead(client, auth.workspaceId, 0);
    return { hits };
  });
}

async function storeEmbeddingIfPossible(
  client: PoolClient,
  memoryId: string,
  embedding: number[] | null,
  model: string | null,
): Promise<void> {
  if (!(await hasEmbeddingColumn(client))) return;
  try {
    if (embedding && model) {
      await client.query(
        `
        UPDATE memories SET
          embedding = $2::halfvec(1536),
          embedding_model = $3,
          embedding_updated_at = now()
        WHERE id = $1
        `,
        [memoryId, toVectorLiteral(embedding), model],
      );
    } else {
      await client.query(
        `
        UPDATE memories SET
          embedding = NULL,
          embedding_model = NULL,
          embedding_updated_at = NULL
        WHERE id = $1
        `,
        [memoryId],
      );
    }
  } catch {
    // Embedding storage must never fail the write.
  }
}

function embeddingModelOrNull(
  deps: MemoryOpsDeps | undefined,
  embedding: number[] | null,
): string | null {
  if (!embedding) return null;
  return deps?.embeddings?.model ?? null;
}

export async function upsertContext(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
): Promise<{ memory: Memory; created: boolean; revised: boolean }> {
  requirePermission(auth, "write");
  const input: UpsertContextInput = UpsertContextInputSchema.parse(rawInput);
  const hash = contentHash(input.title, input.content);

  return withTenantTx(pool, auth, async (client) => {
    const project = await resolveProject(client, auth, {
      project_slug: input.project_slug,
    });
    const mode = await getWorkspaceEmbeddingsMode(client, auth.workspaceId);
    let canEmbed = Boolean(deps?.embeddings && mode !== "none");
    if (canEmbed && deps?.quotas) {
      const embedQuota = await deps.quotas.check("monthly_embeddings", {
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        client,
      });
      canEmbed = embedQuota.allowed;
    }
    const embedding = canEmbed
      ? await maybeEmbedText(deps, mode, `${input.title}\n${input.content}`)
      : null;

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
      const memory = mapMemory(updated.rows[0] as Record<string, unknown>);
      await storeEmbeddingIfPossible(
        client,
        memory.id,
        embedding,
        embeddingModelOrNull(deps, embedding),
      );
      await meterWrite(client, auth.workspaceId);
      return { memory, created: false, revised: true };
    }

    if (deps?.quotas) {
      await deps.quotas.assert("active_memories", {
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        client,
      });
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
    const memory = mapMemory(inserted.rows[0] as Record<string, unknown>);
    await storeEmbeddingIfPossible(
      client,
      memory.id,
      embedding,
      embeddingModelOrNull(deps, embedding),
    );
    await meterWrite(client, auth.workspaceId);
    return { memory, created: true, revised: false };
  });
}

async function insertLesson(
  pool: Pool,
  auth: AuthContext,
  input: SaveLessonInput,
  deps?: MemoryOpsDeps,
): Promise<{ memory: Memory; deduped: boolean }> {
  const hash = contentHash(input.title, input.content);
  const scope = input.scope;

  const run = async () =>
    withTenantTx(pool, auth, async (client) => {
      const existing =
        scope === "workspace"
          ? await client.query(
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
            )
          : await client.query(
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

      if (scope === "workspace" && deps?.quotas) {
        await deps.quotas.assert("active_memories", {
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          client,
        });
      }

      const mode = await getWorkspaceEmbeddingsMode(client, auth.workspaceId);
      let canEmbed = Boolean(deps?.embeddings && mode !== "none");
      if (canEmbed && deps?.quotas) {
        const embedQuota = await deps.quotas.check("monthly_embeddings", {
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          client,
        });
        canEmbed = embedQuota.allowed;
      }
      const embedding = canEmbed
        ? await maybeEmbedText(deps, mode, `${input.title}\n${input.content}`)
        : null;

      const inserted =
        scope === "workspace"
          ? await client.query(
              `
              INSERT INTO memories (
                scope, workspace_id, project_id, owner_user_id,
                title, content, tags, source_agent, content_hash, pinned
              ) VALUES (
                'workspace', $1, NULL, $2, $3, $4, $5, $6, $7, $8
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
                input.pinned,
              ],
            )
          : await client.query(
              `
              INSERT INTO memories (
                scope, workspace_id, project_id, owner_user_id,
                title, content, tags, source_agent, content_hash, pinned
              ) VALUES (
                'user', NULL, NULL, $1, $2, $3, $4, $5, $6, $7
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
                input.pinned,
              ],
            );

      const memory = mapMemory(inserted.rows[0] as Record<string, unknown>);
      await storeEmbeddingIfPossible(
        client,
        memory.id,
        embedding,
        embeddingModelOrNull(deps, embedding),
      );
      await meterWrite(client, auth.workspaceId);
      return { memory, deduped: false };
    });

  // RLS enforces allow_user_write for scope=user. App must not soft-block —
  // when allow_user_lessons_write=false the DB rejects with an RLS error.
  if (scope === "user") {
    try {
      return await run();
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

  return run();
}

export async function saveLesson(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
): Promise<{ memory: Memory; deduped: boolean }> {
  requirePermission(auth, "write");
  const input: SaveLessonInput = SaveLessonInputSchema.parse(rawInput);
  return insertLesson(pool, auth, input, deps);
}

/** @deprecated Prefer saveLesson({ ..., scope: "user" }). Kept for import scripts. */
export async function savePersonalLesson(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
): Promise<{ memory: Memory; deduped: boolean }> {
  requirePermission(auth, "write");
  const fields: SavePersonalLessonInput =
    SavePersonalLessonInputSchema.parse(rawInput);
  return insertLesson(
    pool,
    auth,
    { ...fields, scope: "user" },
    deps,
  );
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

function projectForbidden(): EngramError {
  return new EngramError(
    "forbidden",
    "API key is not allowed to create or modify this project",
    403,
  );
}

export async function projectList(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown = {},
): Promise<{ projects: ProjectSummary[] }> {
  requirePermission(auth, "read");
  const input: ProjectListInput = ProjectListInputSchema.parse(rawInput ?? {});

  return withTenantTx(pool, auth, async (client) => {
    // Empty allowlist is a hard filter (never "no filter").
    if (
      auth.allowedProjectIds !== null &&
      auth.allowedProjectIds.length === 0
    ) {
      await meterRead(client, auth.workspaceId, 0);
      return { projects: [] };
    }

    const params: unknown[] = [auth.workspaceId];
    let allowlistClause = "";
    if (auth.allowedProjectIds !== null) {
      params.push(auth.allowedProjectIds);
      allowlistClause = `AND id = ANY($${params.length}::uuid[])`;
    }
    const archivedClause = input.include_archived
      ? ""
      : "AND archived_at IS NULL";

    const res = await client.query(
      `
      SELECT id, slug, name, repo_url, default_tags, archived_at, created_at
      FROM projects
      WHERE workspace_id = $1
        ${allowlistClause}
        ${archivedClause}
      ORDER BY slug ASC
      `,
      params,
    );

    await meterRead(client, auth.workspaceId, 0);
    return {
      projects: res.rows.map((r) =>
        mapProjectSummary(r as Record<string, unknown>),
      ),
    };
  });
}

export async function projectUpsert(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ project: ProjectSummary; created: boolean }> {
  requirePermission(auth, "write");
  const input: ProjectUpsertInput = ProjectUpsertInputSchema.parse(rawInput);

  // Tri-state: omit | clear(null) | set(normalized string)
  const repoMode: "omit" | "set" =
    input.repo_url === undefined ? "omit" : "set";
  const repoValue =
    input.repo_url === undefined || input.repo_url === null
      ? null
      : normalizeRepoUrl(input.repo_url);

  const tagsMode: "omit" | "set" =
    input.default_tags === undefined ? "omit" : "set";
  const tagsValue = input.default_tags ?? [];

  return withTenantTx(pool, auth, async (client) => {
    try {
      // Project-scoped keys: SELECT FOR UPDATE only — never INSERT (no creation,
      // no slug enumeration via distinct error codes).
      if (auth.allowedProjectIds !== null) {
        const locked = await client.query(
          `
          SELECT id FROM projects
          WHERE workspace_id = $1 AND slug = $2
          FOR UPDATE
          `,
          [auth.workspaceId, input.slug],
        );
        const row = locked.rows[0] as { id: string } | undefined;
        if (
          !row ||
          !auth.allowedProjectIds.includes(String(row.id))
        ) {
          throw projectForbidden();
        }

        const updated = await client.query(
          `
          UPDATE projects SET
            name = $2,
            repo_url = CASE
              WHEN $3::text = 'omit' THEN repo_url
              ELSE $4
            END,
            default_tags = CASE
              WHEN $5::text = 'omit' THEN default_tags
              ELSE $6::text[]
            END
          WHERE id = $1
          RETURNING id, slug, name, repo_url, default_tags, archived_at, created_at
          `,
          [
            row.id,
            input.name,
            repoMode,
            repoValue,
            tagsMode,
            tagsValue,
          ],
        );
        await meterWrite(client, auth.workspaceId);
        return {
          project: mapProjectSummary(
            updated.rows[0] as Record<string, unknown>,
          ),
          created: false,
        };
      }

      // Full-workspace keys: atomic upsert; (xmax = 0) ⇒ inserted this statement.
      const upserted = await client.query(
        `
        INSERT INTO projects (workspace_id, slug, name, repo_url, default_tags)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (workspace_id, slug) DO UPDATE SET
          name = EXCLUDED.name,
          repo_url = CASE
            WHEN $6::text = 'omit' THEN projects.repo_url
            ELSE EXCLUDED.repo_url
          END,
          default_tags = CASE
            WHEN $7::text = 'omit' THEN projects.default_tags
            ELSE EXCLUDED.default_tags
          END
        RETURNING
          id, slug, name, repo_url, default_tags, archived_at, created_at,
          (xmax = 0) AS created
        `,
        [
          auth.workspaceId,
          input.slug,
          input.name,
          // Insert value: omit → null, clear → null, set → normalized
          repoValue,
          // Insert value: omit → [], set → provided (including [])
          tagsMode === "omit" ? [] : tagsValue,
          repoMode,
          tagsMode,
        ],
      );

      const row = upserted.rows[0] as Record<string, unknown>;
      await meterWrite(client, auth.workspaceId);
      return {
        project: mapProjectSummary(row),
        created: Boolean(row.created),
      };
    } catch (err) {
      if (err instanceof EngramError) throw err;
      if (isUniqueViolation(err, "projects_workspace_repo_url_uidx")) {
        throw new EngramError(
          "conflict",
          "A project with this repo_url already exists in the workspace",
          409,
          err,
        );
      }
      throw err;
    }
  });
}

export const memoryOps = {
  getBrief,
  get: getMemoriesByIds,
  search: searchMemories,
  upsertContext,
  saveLesson,
  savePersonalLesson,
  archive: archiveMemory,
  projectList,
  projectUpsert,
};
