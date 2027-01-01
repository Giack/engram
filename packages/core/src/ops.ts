import type { DbClient, DbPool } from "./db.js";
import {
  assertProjectAllowed,
  isProjectAllowed,
  projectAccessMode,
  requirePermission,
} from "./auth.js";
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
  codeRefsEqual,
  evaluateCodeDrift,
  extractCodePaths,
  memoryMatchesAnyPath,
  parseCodeRefsRow,
  type CodeRef,
  type DriftReport,
} from "./code-refs.js";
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
import { applySecretGuardrail } from "./secrets.js";
import {
  ArchiveInputSchema,
  CheckDriftInputSchema,
  GetBriefInputSchema,
  GetMemoriesInputSchema,
  ProjectListInputSchema,
  ProjectUpsertInputSchema,
  SaveLessonInputSchema,
  SavePersonalLessonInputSchema,
  SearchInputSchema,
  UpsertContextInputSchema,
  type ArchiveInput,
  type CheckDriftInput,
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
  SUPERSEDED_RANK_WEIGHT,
  formatResultMeta,
  formatSupersededByLabel,
  renderMemoryBody,
  type SupersedesRef,
} from "./trust.js";
import {
  EngramError,
  ProjectArchivedError,
  isRlsViolation,
  type AuthContext,
  type EmbeddingsMode,
  type Memory,
  type MemoryOrigin,
  type MemoryType,
  type Project,
  type SecretScanMode,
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
  const originRaw = row.origin;
  const origin: MemoryOrigin =
    originRaw === "user_stated" || originRaw === "external_unverified"
      ? originRaw
      : "agent";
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
    origin,
    content_hash: String(row.content_hash),
    pinned: Boolean(row.pinned),
    memory_type: (row.memory_type as MemoryType | null) ?? null,
    expires_at: row.expires_at
      ? new Date(row.expires_at as string | Date)
      : null,
    last_hit_at: row.last_hit_at
      ? new Date(row.last_hit_at as string | Date)
      : null,
    code_refs: parseCodeRefsRow(row.code_refs),
    verified_at: row.verified_at
      ? new Date(row.verified_at as string | Date)
      : null,
    stale_reason: (row.stale_reason as string | null) ?? null,
    stale_detected_at: row.stale_detected_at
      ? new Date(row.stale_detected_at as string | Date)
      : null,
    created_at: new Date(row.created_at as string | Date),
    updated_at: new Date(row.updated_at as string | Date),
  };
}

/**
 * Reverse-lookup predecessors via `superseded_by` (no `supersedes_id` column).
 * When multiple old rows point at the same successor, keep the newest.
 */
async function loadSupersedesBySuccessorIds(
  client: DbClient,
  successorIds: string[],
): Promise<Map<string, SupersedesRef>> {
  const out = new Map<string, SupersedesRef>();
  if (successorIds.length === 0) return out;
  const res = await client.query<{
    id: string;
    title: string;
    updated_at: Date | string;
    superseded_by: string;
  }>(
    `
    SELECT id, title, updated_at, superseded_by
    FROM memories
    WHERE superseded_by = ANY($1::uuid[])
    ORDER BY updated_at DESC
    `,
    [successorIds],
  );
  for (const row of res.rows) {
    const successorId = String(row.superseded_by);
    if (out.has(successorId)) continue;
    out.set(successorId, {
      id: String(row.id),
      title: String(row.title),
      updated_at: new Date(row.updated_at),
    });
  }
  return out;
}

let embeddingColumnCache: boolean | null = null;
let pgTrgmCache: boolean | null = null;
let hnswIterativeScanCache: boolean | null = null;

/** Detect halfvec embedding column (cached per process). */
export async function hasEmbeddingColumn(
  db: DbPool | DbClient,
): Promise<boolean> {
  if (embeddingColumnCache !== null) return embeddingColumnCache;
  const res = await db.query<{ ok: boolean }>(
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

/** Detect pg_trgm extension availability (cached per process). */
export async function hasPgTrgm(client: DbClient): Promise<boolean> {
  if (pgTrgmCache !== null) return pgTrgmCache;
  const res = await client.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS ok`,
  );
  pgTrgmCache = Boolean(res.rows[0]?.ok);
  return pgTrgmCache;
}

/** Test helper — reset cached pg_trgm detection. */
export function resetPgTrgmCache(): void {
  pgTrgmCache = null;
}

/**
 * Enable pgvector 0.8+ iterative HNSW scans for better RLS post-filter recall.
 * Uses a savepoint so pgvector < 0.8 never aborts the active transaction.
 */
async function enableHnswIterativeScanIfSupported(
  client: DbClient,
): Promise<void> {
  if (hnswIterativeScanCache === false) return;
  try {
    await client.query("SAVEPOINT engram_hnsw_scan");
    await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
    await client.query("RELEASE SAVEPOINT engram_hnsw_scan");
    hnswIterativeScanCache = true;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT engram_hnsw_scan").catch(() => {});
    await client.query("RELEASE SAVEPOINT engram_hnsw_scan").catch(() => {});
    hnswIterativeScanCache = false;
  }
}

/** Test helper — reset cached hnsw.iterative_scan detection. */
export function resetHnswIterativeScanCache(): void {
  hnswIterativeScanCache = null;
}

export async function getWorkspacePolicy(
  db: DbPool | DbClient,
  workspaceId: string,
): Promise<{
  embeddings_mode: EmbeddingsMode;
  secret_scan_mode: SecretScanMode;
}> {
  const res = await db.query<{
    embeddings_mode: EmbeddingsMode;
    secret_scan_mode: SecretScanMode;
  }>(
    `SELECT embeddings_mode, secret_scan_mode FROM workspaces WHERE id = $1 LIMIT 1`,
    [workspaceId],
  );
  return {
    embeddings_mode: res.rows[0]?.embeddings_mode ?? "none",
    secret_scan_mode: res.rows[0]?.secret_scan_mode ?? "block",
  };
}

/**
 * Read workspace policy without holding a tenant transaction.
 * `workspaces` has no RLS — safe for pre-tx embedding / secret-scan prep.
 */
async function peekWorkspacePolicy(
  pool: DbPool,
  workspaceId: string,
): Promise<{
  embeddings_mode: EmbeddingsMode;
  secret_scan_mode: SecretScanMode;
}> {
  return getWorkspacePolicy(pool, workspaceId);
}

/** Version = count of memory_revisions rows (no schema migration required). */
async function memoryRevisionVersion(
  client: DbClient,
  memoryId: string,
): Promise<number> {
  const res = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM memory_revisions WHERE memory_id = $1`,
    [memoryId],
  );
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Cosine distance upper bound for `vec` candidates (`embedding <=> query`).
 * Distance 0 = identical, 1 ≈ orthogonal. Tune via retrieval benchmarks.
 */
export const SEARCH_VEC_MAX_COSINE_DISTANCE = 0.75;

/** HNSW-friendly candidate cap for the `vec` CTE. */
export function searchVecLimit(resultLimit: number): number {
  return Math.max(resultLimit * 5, 40);
}

const FTS_MIN_TOKEN_LEN = 3;

/** Very short / common tokens skipped when building the OR FTS fallback. */
const FTS_STOP_TOKENS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "if",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "is",
  "it",
  "as",
  "be",
  "by",
  "with",
  "from",
  "this",
  "that",
  "are",
  "was",
  "were",
  "been",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "not",
  "no",
  "so",
  "than",
  "then",
  "too",
  "very",
  "can",
  "could",
  "should",
  "would",
  "may",
  "might",
  "must",
  "will",
  "just",
  "about",
  "into",
  "over",
  "after",
  "before",
  "between",
  "through",
  "during",
  "without",
  "within",
  "how",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
]);

/**
 * Build a safe OR `to_tsquery('simple', …)` string from significant tokens.
 * Returns null when no usable tokens remain (caller skips the fallback CTE).
 * Tokens are restricted to `[a-z0-9]+` so the tsquery can never be malformed.
 */
export function buildOrTsQuery(query: string): string | null {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of query.toLowerCase().split(/[^a-z0-9]+/g)) {
    if (raw.length < FTS_MIN_TOKEN_LEN) continue;
    if (FTS_STOP_TOKENS.has(raw)) continue;
    if (!/^[a-z0-9]+$/.test(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    tokens.push(raw);
  }
  if (tokens.length === 0) return null;
  return tokens.join(" | ");
}

/**
 * Append SQL that restricts `scope = 'project'` rows by API-key allowlist.
 * When `projectId` is set (search within one project), pin to that id only.
 */
function appendProjectScopeAccessFilter(
  auth: AuthContext,
  params: unknown[],
  filters: string[],
  projectId: string | null,
): void {
  if (projectId) {
    params.push(projectId);
    filters.push(`(scope <> 'project' OR project_id = $${params.length})`);
    return;
  }
  const mode = projectAccessMode(auth.allowedProjectIds);
  switch (mode.kind) {
    case "all":
      return;
    case "none":
      filters.push(`scope <> 'project'`);
      return;
    case "allowlist":
      params.push(mode.ids);
      filters.push(
        `(scope <> 'project' OR project_id = ANY($${params.length}::uuid[]))`,
      );
      return;
    default: {
      const _exhaustive: never = mode;
      void _exhaustive;
    }
  }
}

function resolveExpiresAt(
  expiresAt: string | null | undefined,
  ttlSeconds: number | undefined,
): { provided: boolean; value: Date | null } {
  if (expiresAt !== undefined) {
    return {
      provided: true,
      value: expiresAt === null ? null : new Date(expiresAt),
    };
  }
  if (ttlSeconds !== undefined) {
    return {
      provided: true,
      value: new Date(Date.now() + ttlSeconds * 1000),
    };
  }
  return { provided: false, value: null };
}

function sameDate(a: Date | null, b: Date | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.getTime() === b.getTime();
}

function recencyDecaySql(alias: string): string {
  return `(0.7 + 0.3 * exp(-0.693147 * GREATEST(0, EXTRACT(EPOCH FROM (now() - GREATEST(${alias}.updated_at, COALESCE(${alias}.last_hit_at, ${alias}.updated_at)))) / 86400.0) / 60.0))`;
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
  client: DbClient,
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

  if (project.archived_at !== null) {
    throw new ProjectArchivedError(project.slug);
  }

  assertProjectAllowed(auth, project.id);
  return project;
}

async function loadActiveProjectMemories(
  client: DbClient,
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
      AND (expires_at IS NULL OR expires_at > now())
      ${tagClause}
    ORDER BY updated_at DESC
    `,
    params,
  );
  return res.rows.map((r) => mapMemory(r as Record<string, unknown>));
}

const BRIEF_LESSON_SQL_LIMIT = 200;

async function loadRelevantLessonsSql(
  client: DbClient,
  opts: {
    scope: "workspace" | "user";
    workspaceId: string | null;
    ownerUserId: string | null;
    relevanceTags: string[];
    taskHintMatchedIds: string[];
    includeCodeGrounded?: boolean;
  },
): Promise<{ lessons: Memory[]; totalCount: number }> {
  const baseParams: unknown[] = [];
  const baseClauses: string[] = [
    `scope = $${baseParams.push(opts.scope)}`,
    `status = 'active'`,
    `(expires_at IS NULL OR expires_at > now())`,
  ];
  if (opts.scope === "workspace") {
    baseClauses.push(`workspace_id = $${baseParams.push(opts.workspaceId)}`);
  } else {
    baseClauses.push(`owner_user_id = $${baseParams.push(opts.ownerUserId)}`);
  }
  const baseWhere = baseClauses.join(" AND ");

  const countRes = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM memories WHERE ${baseWhere}`,
    baseParams,
  );
  const totalCount = Number(countRes.rows[0]?.n ?? 0);
  if (totalCount === 0) {
    return { lessons: [], totalCount: 0 };
  }

  const selectParams = [...baseParams];
  const tagsParam = selectParams.push(opts.relevanceTags);
  const hintParam = selectParams.push(opts.taskHintMatchedIds);
  const codeClause = opts.includeCodeGrounded
    ? `OR cardinality(code_paths) > 0`
    : ``;
  const limitParam = selectParams.push(BRIEF_LESSON_SQL_LIMIT);

  const res = await client.query(
    `
    SELECT * FROM memories
    WHERE ${baseWhere}
      AND (
        pinned = true
        OR tags && $${tagsParam}::text[]
        OR id = ANY($${hintParam}::uuid[])
        ${codeClause}
      )
    ORDER BY pinned DESC, updated_at DESC
    LIMIT $${limitParam}
    `,
    selectParams,
  );
  return {
    lessons: res.rows.map((r) => mapMemory(r as Record<string, unknown>)),
    totalCount,
  };
}

interface LessonMatchScores {
  matchedIds: Set<string>;
  scores: Map<string, number>;
}

/**
 * Match lessons against task_hint via FTS, or hybrid RRF when embeddings are live.
 * Query embedding must be computed before opening the tenant transaction.
 */
async function matchLessonsByTaskHint(
  client: DbClient,
  auth: AuthContext,
  scope: "workspace" | "user",
  taskHint: string,
  deps: MemoryOpsDeps | undefined,
  queryVec: number[] | null,
): Promise<LessonMatchScores> {
  const params: unknown[] = [taskHint, scope];
  const scopeClause =
    scope === "workspace"
      ? `workspace_id = $${params.push(auth.workspaceId)}`
      : `owner_user_id = $${params.push(auth.userId)}`;

  const provider = deps?.embeddings;
  if (queryVec && provider) {
    await enableHnswIterativeScanIfSupported(client);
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
          AND (expires_at IS NULL OR expires_at > now())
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
      AND (expires_at IS NULL OR expires_at > now())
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
  client: DbClient,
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
      `UPDATE memories
       SET last_hit_at = now()
       WHERE id = ANY($1::uuid[])
         AND (last_hit_at IS NULL OR last_hit_at < now() - interval '1 hour')`,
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
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
): Promise<BriefResult> {
  requirePermission(auth, "read");
  const input: GetBriefInput = GetBriefInputSchema.parse(rawInput);

  // Embed outside the tenant tx so HTTP latency never holds a pool connection.
  let taskHintVec: number[] | null = null;
  if (input.task_hint && deps?.embeddings) {
    const policy = await peekWorkspacePolicy(pool, auth.workspaceId);
    if (
      policy.embeddings_mode !== "none" &&
      (await hasEmbeddingColumn(pool))
    ) {
      taskHintVec = await maybeEmbedText(
        deps,
        policy.embeddings_mode,
        input.task_hint,
      );
    }
  }

  return withTenantTx(pool, auth, async (client) => {
    const project = await resolveProject(client, auth, input);
    const projectMemories = await loadActiveProjectMemories(
      client,
      project.id,
      input.tags,
    );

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
        taskHintVec,
      );
      if (input.include_personal_lessons && auth.allowUserLessonsRead) {
        userHint = await matchLessonsByTaskHint(
          client,
          auth,
          "user",
          input.task_hint,
          deps,
          taskHintVec,
        );
      }
    }

    const queryPaths = input.paths && input.paths.length > 0 ? input.paths : null;

    const wsLoaded = await loadRelevantLessonsSql(client, {
      scope: "workspace",
      workspaceId: auth.workspaceId,
      ownerUserId: null,
      relevanceTags,
      taskHintMatchedIds: wsHint ? Array.from(wsHint.matchedIds) : [],
      includeCodeGrounded: Boolean(queryPaths),
    });

    const userLoaded =
      input.include_personal_lessons && auth.allowUserLessonsRead
        ? await loadRelevantLessonsSql(client, {
            scope: "user",
            workspaceId: null,
            ownerUserId: auth.userId,
            relevanceTags,
            taskHintMatchedIds: userHint ? Array.from(userHint.matchedIds) : [],
            includeCodeGrounded: Boolean(queryPaths),
          })
        : { lessons: [], totalCount: 0 };

    const pathMatchedIds = new Set<string>();
    if (queryPaths) {
      for (const m of [
        ...projectMemories,
        ...wsLoaded.lessons,
        ...userLoaded.lessons,
      ]) {
        if (memoryMatchesAnyPath(m.code_refs, queryPaths)) {
          pathMatchedIds.add(m.id);
        }
      }
    }

    const relevantWs = wsLoaded.lessons.filter((m) =>
      isLessonRelevant({
        memory: m,
        relevanceTags,
        taskHintMatchedIds: wsHint?.matchedIds ?? null,
        pathMatchedIds: queryPaths ? pathMatchedIds : null,
      }),
    );
    const relevantUser = userLoaded.lessons.filter((m) =>
      isLessonRelevant({
        memory: m,
        relevanceTags,
        taskHintMatchedIds: userHint?.matchedIds ?? null,
        pathMatchedIds: queryPaths ? pathMatchedIds : null,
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
    if (queryPaths) {
      for (const m of [...relevantWs, ...relevantUser]) {
        if (pathMatchedIds.has(m.id)) {
          relevanceScores.set(m.id, (relevanceScores.get(m.id) ?? 0) + 10);
        }
      }
    }

    const candidateIds = [
      ...projectMemories.map((m) => m.id),
      ...relevantWs.map((m) => m.id),
      ...relevantUser.map((m) => m.id),
    ];
    const supersedesById = await loadSupersedesBySuccessorIds(
      client,
      candidateIds,
    );

    const brief = packBriefWithQuotas(
      { id: project.id, slug: project.slug, name: project.name },
      rankProjectCandidates(projectMemories, {
        pathMatchedIds: queryPaths ? pathMatchedIds : null,
      }),
      rankLessonCandidates(relevantWs, { relevanceTags, relevanceScores }),
      rankLessonCandidates(relevantUser, { relevanceTags, relevanceScores }),
      input.max_tokens,
      0,
      supersedesById,
    );

    const includedLessonIds = new Set(
      brief.items.filter((i) => i.scope !== "project").map((i) => i.id),
    );
    const withOmitted: BriefResult = {
      ...brief,
      omitted_lessons_count: Math.max(
        0,
        wsLoaded.totalCount + userLoaded.totalCount - includedLessonIds.size,
      ),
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
  memory_type: MemoryType | null;
  expires_at: Date | null;
  source_agent: string;
  origin: MemoryOrigin;
  updated_at: Date;
  status: Memory["status"];
  superseded_by: string | null;
  code_refs: CodeRef[];
  stale_reason: string | null;
  /** Present when this active item replaced an older version. */
  supersedes?: SupersedesRef | null;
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
  memory_type: MemoryType | null;
  expires_at: Date | null;
  updated_at: Date;
  source_agent: string;
  origin: MemoryOrigin;
  code_refs: CodeRef[];
  stale_reason: string | null;
  /** Present when this active item replaced an older version. */
  supersedes?: SupersedesRef | null;
}

/**
 * Fetch full memory bodies by UUID.
 * Missing / cross-tenant / non-allowlisted project / disallowed user-lesson /
 * expired ids are omitted (no existence oracle). Results preserve request order
 * after dedupe. Only `status = 'active'` non-expired rows are returned.
 */
export async function getMemoriesByIds(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memories: MemoryGetItem[] }> {
  requirePermission(auth, "read");
  const input: GetMemoriesInput = GetMemoriesInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      SELECT id, scope, title, content, tags, logical_key, project_id,
             pinned, memory_type, expires_at, updated_at, source_agent, origin,
             code_refs, stale_reason
      FROM memories
      WHERE id = ANY($1::uuid[])
        AND status = 'active'
        AND (expires_at IS NULL OR expires_at > now())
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
      if (scope === "project" && !isProjectAllowed(auth, projectId)) {
        continue;
      }

      const id = String(r.id);
      const originRaw = r.origin;
      const origin: MemoryOrigin =
        originRaw === "user_stated" || originRaw === "external_unverified"
          ? originRaw
          : "agent";
      byId.set(id, {
        id,
        scope,
        title: String(r.title),
        content: String(r.content),
        tags: (r.tags as string[]) ?? [],
        logical_key: (r.logical_key as string | null) ?? null,
        project_id: projectId,
        pinned: Boolean(r.pinned),
        memory_type: (r.memory_type as MemoryType | null) ?? null,
        expires_at: r.expires_at
          ? new Date(r.expires_at as string | Date)
          : null,
        updated_at: new Date(r.updated_at as string | Date),
        source_agent: String(r.source_agent),
        origin,
        code_refs: parseCodeRefsRow(r.code_refs),
        stale_reason: (r.stale_reason as string | null) ?? null,
      });
    }

    const supersedesById = await loadSupersedesBySuccessorIds(
      client,
      Array.from(byId.keys()),
    );
    for (const item of byId.values()) {
      item.supersedes = supersedesById.get(item.id) ?? null;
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
    const meta = formatResultMeta({
      sourceAgent: m.source_agent,
      updatedAt: m.updated_at,
      origin: m.origin,
      supersedes: m.supersedes,
    });
    lines.push(`### [${m.id}] ${key}: ${m.title} · ${meta}`);
    if (m.code_refs.length > 0) {
      lines.push(`refs: ${m.code_refs.map((r) => r.path).join(", ")}`);
    }
    if (m.stale_reason) {
      lines.push(`stale: ${m.stale_reason}`);
    }
    lines.push("");
    lines.push(
      renderMemoryBody({ id: m.id, content: m.content, origin: m.origin }),
    );
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

export async function searchMemories(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
): Promise<{ hits: SearchHit[] }> {
  requirePermission(auth, "read");
  const input: SearchInput = SearchInputSchema.parse(rawInput);

  // Embed outside the tenant tx so HTTP latency never holds a pool connection.
  let queryVec: number[] | null = null;
  if (deps?.embeddings) {
    const policy = await peekWorkspacePolicy(pool, auth.workspaceId);
    if (
      policy.embeddings_mode !== "none" &&
      (await hasEmbeddingColumn(pool))
    ) {
      queryVec = await maybeEmbedText(deps, policy.embeddings_mode, input.query);
    }
  }

  return withTenantTx(pool, auth, async (client) => {
    let projectId: string | null = null;
    if (input.project_slug) {
      const project = await resolveProject(client, auth, {
        project_slug: input.project_slug,
      });
      projectId = project.id;
    }

    const access = projectAccessMode(auth.allowedProjectIds);
    const scopes = input.scopes.filter((s) => {
      if (s === "user" && !auth.allowUserLessonsRead) return false;
      // Empty allowlist cannot return project-scoped rows.
      if (s === "project" && access.kind === "none") return false;
      return true;
    });

    if (scopes.length === 0) {
      await meterRead(client, auth.workspaceId, 0);
      return { hits: [] };
    }

    const params: unknown[] = [input.query, scopes];
    const statusFilter = input.include_superseded
      ? `status IN ('active', 'superseded')`
      : `status = 'active'`;
    const baseFilters: string[] = [
      statusFilter,
      `scope = ANY($2::text[])`,
    ];

    if (!input.include_expired) {
      baseFilters.push(`(expires_at IS NULL OR expires_at > now())`);
    }

    appendProjectScopeAccessFilter(auth, params, baseFilters, projectId);

    if (input.tags && input.tags.length > 0) {
      params.push(input.tags);
      baseFilters.push(`tags && $${params.length}::text[]`);
    }

    if (input.memory_type) {
      params.push(input.memory_type);
      baseFilters.push(`memory_type = $${params.length}`);
    }

    if (input.paths && input.paths.length > 0) {
      baseFilters.push(`cardinality(code_paths) > 0`);
    }

    if (input.updated_after) {
      params.push(input.updated_after);
      baseFilters.push(`updated_at >= $${params.length}::timestamptz`);
    }

    if (input.updated_before) {
      params.push(input.updated_before);
      baseFilters.push(`updated_at <= $${params.length}::timestamptz`);
    }

    const whereBase = baseFilters.join(" AND ");
    const decayExpr = recencyDecaySql("m");
    const statusWeightExpr = `(CASE WHEN m.status = 'superseded' THEN ${SUPERSEDED_RANK_WEIGHT} ELSE 1.0 END)`;
    const orQuery = buildOrTsQuery(input.query);
    params.push(orQuery);
    const orParam = params.length;
    params.push(orQuery !== null);
    const useOrParam = params.length;

    const mapHits = async (
      rows: Record<string, unknown>[],
    ): Promise<SearchHit[]> => {
      const hits: SearchHit[] = rows.map((r) => {
        const originRaw = r.origin;
        const origin: MemoryOrigin =
          originRaw === "user_stated" || originRaw === "external_unverified"
            ? originRaw
            : "agent";
        const status = (r.status as Memory["status"]) ?? "active";
        const id = String(r.id);
        const rawContent = String(r.content);
        const supersededBy = (r.superseded_by as string | null) ?? null;
        const baseTitle = String(r.title);
        const title =
          status === "superseded" && supersededBy
            ? `${baseTitle} ${formatSupersededByLabel(supersededBy)}`
            : baseTitle;
        return {
          id,
          scope: r.scope as Memory["scope"],
          title,
          content: renderMemoryBody({ id, content: rawContent, origin }),
          tags: (r.tags as string[]) ?? [],
          score: Number(r.score),
          logical_key: (r.logical_key as string | null) ?? null,
          project_id: (r.project_id as string | null) ?? null,
          memory_type: (r.memory_type as MemoryType | null) ?? null,
          expires_at: r.expires_at
            ? new Date(r.expires_at as string | Date)
            : null,
          source_agent: String(r.source_agent),
          origin,
          updated_at: new Date(r.updated_at as string | Date),
          status,
          superseded_by: supersededBy,
          code_refs: parseCodeRefsRow(r.code_refs),
          stale_reason: (r.stale_reason as string | null) ?? null,
        };
      });

      const filtered =
        input.paths && input.paths.length > 0
          ? hits
              .filter((h) => memoryMatchesAnyPath(h.code_refs, input.paths!))
              .slice(0, input.limit)
          : hits;

      const supersedesById = await loadSupersedesBySuccessorIds(
        client,
        filtered.filter((h) => h.status === "active").map((h) => h.id),
      );
      for (const hit of filtered) {
        hit.supersedes = supersedesById.get(hit.id) ?? null;
      }
      return filtered;
    };

    const sqlLimit =
      input.paths && input.paths.length > 0
        ? Math.max(input.limit * 4, 50)
        : input.limit;

    const provider = deps?.embeddings;
    if (queryVec && provider) {
      await enableHnswIterativeScanIfSupported(client);
      params.push(toVectorLiteral(queryVec));
      const embParam = params.length;
      params.push(provider.model);
      const modelParam = params.length;
      params.push(SEARCH_VEC_MAX_COSINE_DISTANCE);
      const maxDistParam = params.length;
      params.push(searchVecLimit(input.limit));
      const vecLimitParam = params.length;
      params.push(sqlLimit);
      const limitParam = params.length;

      const res = await client.query(
        `
        WITH base AS (
          SELECT id, scope, title, content, tags, logical_key, project_id,
                 memory_type, expires_at, tsv, embedding, embedding_model,
                 updated_at, last_hit_at, source_agent, origin, status,
                 superseded_by, code_refs, stale_reason
          FROM memories
          WHERE ${whereBase}
        ),
        fts_primary AS (
          SELECT id,
                 row_number() OVER (
                   ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('simple', $1)) DESC,
                            updated_at DESC
                 ) AS rank_fts
          FROM base
          WHERE tsv @@ websearch_to_tsquery('simple', $1)
        ),
        fts_fallback AS (
          SELECT id,
                 row_number() OVER (
                   ORDER BY ts_rank_cd(tsv, to_tsquery('simple', $${orParam})) DESC,
                            updated_at DESC
                 ) AS rank_fts
          FROM base
          WHERE CASE
                  WHEN NOT $${useOrParam}::boolean THEN false
                  WHEN EXISTS (SELECT 1 FROM fts_primary) THEN false
                  ELSE tsv @@ to_tsquery('simple', $${orParam})
                END
        ),
        fts AS (
          SELECT * FROM fts_primary
          UNION ALL
          SELECT * FROM fts_fallback
        ),
        vec AS (
          SELECT id,
                 row_number() OVER (
                   ORDER BY dist ASC, updated_at DESC
                 ) AS rank_vec
          FROM (
            SELECT id, updated_at,
                   embedding <=> $${embParam}::halfvec(1536) AS dist
            FROM base
            WHERE embedding IS NOT NULL
              AND embedding_model = $${modelParam}
              AND embedding <=> $${embParam}::halfvec(1536) < $${maxDistParam}
            ORDER BY embedding <=> $${embParam}::halfvec(1536)
            LIMIT $${vecLimitParam}
          ) nearest
        ),
        fused AS (
          SELECT
            coalesce(fts.id, vec.id) AS id,
            fts.rank_fts,
            vec.rank_vec,
            (CASE WHEN fts.rank_fts IS NULL THEN 0 ELSE 1.0 / (60 + fts.rank_fts) END)
              + (CASE WHEN vec.rank_vec IS NULL THEN 0 ELSE 1.0 / (60 + vec.rank_vec) END)
              AS raw_score
          FROM fts
          FULL OUTER JOIN vec ON vec.id = fts.id
        )
        SELECT
          m.id, m.scope, m.title, m.content, m.tags, m.logical_key, m.project_id,
          m.memory_type, m.expires_at, m.source_agent, m.origin, m.status,
          m.superseded_by, m.code_refs, m.stale_reason, m.updated_at,
          (fused.raw_score * ${decayExpr} * ${statusWeightExpr}) AS score
        FROM fused
        JOIN memories m ON m.id = fused.id
        ORDER BY score DESC, m.updated_at DESC
        LIMIT $${limitParam}
        `,
        params,
      );

      await meterRead(client, auth.workspaceId, 0);
      return { hits: await mapHits(res.rows as Record<string, unknown>[]) };
    }

    // FTS-only path (embeddings_mode=none, no provider, or no halfvec column).
    params.push(sqlLimit);
    const limitParam = params.length;
    const res = await client.query(
      `
      WITH base AS (
        SELECT
          id, scope, title, content, tags, logical_key, project_id,
          memory_type, expires_at, updated_at, last_hit_at, tsv,
          source_agent, origin, status, superseded_by, code_refs, stale_reason
        FROM memories
        WHERE ${whereBase}
      ),
      fts_primary AS (
        SELECT
          id, scope, title, content, tags, logical_key, project_id,
          memory_type, expires_at, updated_at, last_hit_at,
          source_agent, origin, status, superseded_by, code_refs, stale_reason,
          row_number() OVER (
            ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('simple', $1)) DESC,
                     updated_at DESC
          ) AS rank_fts
        FROM base
        WHERE tsv @@ websearch_to_tsquery('simple', $1)
      ),
      fts_fallback AS (
        SELECT
          id, scope, title, content, tags, logical_key, project_id,
          memory_type, expires_at, updated_at, last_hit_at,
          source_agent, origin, status, superseded_by, code_refs, stale_reason,
          row_number() OVER (
            ORDER BY ts_rank_cd(tsv, to_tsquery('simple', $${orParam})) DESC,
                     updated_at DESC
          ) AS rank_fts
        FROM base
        WHERE CASE
                WHEN NOT $${useOrParam}::boolean THEN false
                WHEN EXISTS (SELECT 1 FROM fts_primary) THEN false
                ELSE tsv @@ to_tsquery('simple', $${orParam})
              END
      ),
      ranked AS (
        SELECT * FROM fts_primary
        UNION ALL
        SELECT * FROM fts_fallback
      )
      SELECT
        m.id, m.scope, m.title, m.content, m.tags, m.logical_key, m.project_id,
        m.memory_type, m.expires_at, m.source_agent, m.origin, m.status,
        m.superseded_by, m.code_refs, m.stale_reason, m.updated_at,
        ((1.0 / (60 + m.rank_fts)) * ${decayExpr} * ${statusWeightExpr}) AS score
      FROM ranked m
      ORDER BY score DESC, m.updated_at DESC
      LIMIT $${limitParam}
      `,
      params,
    );

    await meterRead(client, auth.workspaceId, 0);
    return { hits: await mapHits(res.rows as Record<string, unknown>[]) };
  });
}

async function storeEmbeddingIfPossible(
  client: DbClient,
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

export interface SimilarMemory {
  id: string;
  title: string;
  similarity: number;
  method: "vector" | "trigram";
}

const SIMILAR_VECTOR_WARN_THRESHOLD = 0.85;
const SIMILAR_VECTOR_AUTO_THRESHOLD = 0.9;
const SIMILAR_TRIGRAM_WARN_THRESHOLD = 0.45;
const SIMILAR_TRIGRAM_AUTO_THRESHOLD = 0.72;

async function findSimilarLessons(
  client: DbClient,
  opts: {
    scope: "workspace" | "user";
    workspaceId: string;
    userId: string;
    title: string;
    content: string;
    embedding: number[] | null;
    embeddingModel: string | null;
    excludeId?: string;
  },
): Promise<SimilarMemory[]> {
  const scopeParams: unknown[] = [opts.scope];
  const scopeClauses: string[] = [
    `scope = $1`,
    `status = 'active'`,
    `(expires_at IS NULL OR expires_at > now())`,
  ];
  if (opts.scope === "workspace") {
    scopeClauses.push(`workspace_id = $${scopeParams.push(opts.workspaceId)}`);
  } else {
    scopeClauses.push(`owner_user_id = $${scopeParams.push(opts.userId)}`);
  }
  if (opts.excludeId) {
    scopeClauses.push(`id <> $${scopeParams.push(opts.excludeId)}::uuid`);
  }
  const whereClause = scopeClauses.join(" AND ");

  if (
    opts.embedding &&
    opts.embeddingModel &&
    (await hasEmbeddingColumn(client))
  ) {
    const params = [...scopeParams];
    const embParam = params.push(toVectorLiteral(opts.embedding));
    const modelParam = params.push(opts.embeddingModel);
    const thresholdParam = params.push(SIMILAR_VECTOR_WARN_THRESHOLD);

    const res = await client.query<{
      id: string;
      title: string;
      similarity: number;
    }>(
      `
      SELECT
        id,
        title,
        (1.0 - (embedding <=> $${embParam}::halfvec(1536)))::float8 AS similarity
      FROM memories
      WHERE ${whereClause}
        AND embedding IS NOT NULL
        AND embedding_model = $${modelParam}
        AND (1.0 - (embedding <=> $${embParam}::halfvec(1536))) >= $${thresholdParam}
      ORDER BY similarity DESC, updated_at DESC
      LIMIT 3
      `,
      params,
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      similarity: Number(Number(r.similarity).toFixed(4)),
      method: "vector" as const,
    }));
  }

  if (await hasPgTrgm(client)) {
    const params = [...scopeParams];
    const titleParam = params.push(opts.title);
    const combinedParam = params.push(
      `${opts.title} ${opts.content}`.slice(0, 400),
    );
    const thresholdParam = params.push(SIMILAR_TRIGRAM_WARN_THRESHOLD);

    const res = await client.query<{
      id: string;
      title: string;
      similarity: number;
    }>(
      `
      SELECT
        id,
        title,
        GREATEST(
          similarity(title, $${titleParam}),
          similarity(left(title || ' ' || content, 400), $${combinedParam})
        )::float8 AS similarity
      FROM memories
      WHERE ${whereClause}
        AND GREATEST(
          similarity(title, $${titleParam}),
          similarity(left(title || ' ' || content, 400), $${combinedParam})
        ) >= $${thresholdParam}
      ORDER BY similarity DESC, updated_at DESC
      LIMIT 3
      `,
      params,
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      similarity: Number(Number(r.similarity).toFixed(4)),
      method: "trigram" as const,
    }));
  }

  return [];
}

export interface UpsertContextResult {
  memory: Memory;
  created: boolean;
  revised: boolean;
  /** Count of memory_revisions rows after this call (0 on first create). */
  version: number;
  redacted_secrets?: string[];
}

function versionConflict(
  currentVersion: number,
  memory: Memory,
): EngramError {
  return new EngramError(
    "conflict",
    "Memory version conflict: expected_version does not match current version",
    409,
    {
      current_version: currentVersion,
      memory: {
        id: memory.id,
        title: memory.title,
        content: memory.content,
        tags: memory.tags,
        source_agent: memory.source_agent,
        logical_key: memory.logical_key,
        updated_at: memory.updated_at.toISOString(),
      },
    },
  );
}

export async function upsertContext(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
): Promise<UpsertContextResult> {
  requirePermission(auth, "write");
  const input: UpsertContextInput = UpsertContextInputSchema.parse(rawInput);
  const expiresResolved = resolveExpiresAt(input.expires_at, input.ttl_seconds);

  // Secret scan + embedding outside the tenant tx (no connection held on HTTP).
  const policy = await peekWorkspacePolicy(pool, auth.workspaceId);
  const guarded = applySecretGuardrail(policy.secret_scan_mode, {
    title: input.title,
    content: input.content,
  });
  const hash = contentHash(guarded.title, guarded.content);

  let embedding: number[] | null = null;
  if (deps?.embeddings && policy.embeddings_mode !== "none") {
    embedding = await maybeEmbedText(
      deps,
      policy.embeddings_mode,
      `${guarded.title}\n${guarded.content}`,
    );
  }

  return withTenantTx(pool, auth, async (client) => {
    const project = await resolveProject(client, auth, {
      project_slug: input.project_slug,
    });

    let canStoreEmbedding = Boolean(embedding);
    if (canStoreEmbedding && deps?.quotas) {
      const embedQuota = await deps.quotas.check("monthly_embeddings", {
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        client,
      });
      canStoreEmbedding = embedQuota.allowed;
    }
    const embeddingToStore = canStoreEmbedding ? embedding : null;
    const embeddingModel = embeddingModelOrNull(deps, embeddingToStore);

    const applyUpdate = async (
      existing: Record<string, unknown>,
    ): Promise<UpsertContextResult> => {
      const mem = mapMemory(existing);
      const currentVersion = await memoryRevisionVersion(client, mem.id);

      if (
        input.expected_version !== undefined &&
        input.expected_version !== currentVersion
      ) {
        throw versionConflict(currentVersion, mem);
      }

      const isExpired =
        mem.expires_at !== null && mem.expires_at.getTime() <= Date.now();
      const nextMemoryType =
        input.memory_type !== undefined ? input.memory_type : mem.memory_type;
      const nextExpiresAt = expiresResolved.provided
        ? expiresResolved.value
        : isExpired
          ? null
          : mem.expires_at;

      const nextOrigin = input.origin ?? mem.origin;
      const nextCodeRefs =
        input.code_refs !== undefined ? input.code_refs : mem.code_refs;
      const nextCodePaths = extractCodePaths(nextCodeRefs);
      const codeRefsChanged = !codeRefsEqual(mem.code_refs, nextCodeRefs);

      if (
        !isExpired &&
        mem.content_hash === hash &&
        mem.title === guarded.title &&
        mem.memory_type === nextMemoryType &&
        mem.origin === nextOrigin &&
        !codeRefsChanged &&
        sameDate(mem.expires_at, nextExpiresAt)
      ) {
        await meterWrite(client, auth.workspaceId);
        return {
          memory: mem,
          created: false,
          revised: false,
          version: currentVersion,
          ...(guarded.redactedRules.length > 0
            ? { redacted_secrets: guarded.redactedRules }
            : {}),
        };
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
          memory_type = $7,
          expires_at = $8,
          origin = $9,
          code_refs = $10::jsonb,
          code_paths = $11::text[],
          verified_at = now(),
          stale_reason = NULL,
          stale_detected_at = NULL,
          updated_at = now()
        WHERE id = $1
        RETURNING *
        `,
        [
          mem.id,
          guarded.title,
          guarded.content,
          input.tags,
          input.source_agent,
          hash,
          nextMemoryType,
          nextExpiresAt,
          nextOrigin,
          JSON.stringify(nextCodeRefs),
          nextCodePaths,
        ],
      );
      const memory = mapMemory(updated.rows[0] as Record<string, unknown>);
      await storeEmbeddingIfPossible(
        client,
        memory.id,
        embeddingToStore,
        embeddingModel,
      );
      await meterWrite(client, auth.workspaceId);
      return {
        memory,
        created: false,
        revised: true,
        version: currentVersion + 1,
        ...(guarded.redactedRules.length > 0
          ? { redacted_secrets: guarded.redactedRules }
          : {}),
      };
    };

    // Lock the active row so concurrent agents serialize revisions.
    const existingRes = await client.query(
      `
      SELECT * FROM memories
      WHERE workspace_id = $1
        AND project_id = $2
        AND logical_key = $3
        AND scope = 'project'
        AND status = 'active'
      LIMIT 1
      FOR UPDATE
      `,
      [auth.workspaceId, project.id, input.key],
    );
    const existing = existingRes.rows[0] as Record<string, unknown> | undefined;
    if (existing) {
      return applyUpdate(existing);
    }

    if (
      input.expected_version !== undefined &&
      input.expected_version !== 0
    ) {
      throw new EngramError(
        "conflict",
        "Memory version conflict: expected_version does not match current version",
        409,
        {
          current_version: 0,
          memory: null,
        },
      );
    }

    if (deps?.quotas) {
      await deps.quotas.assert("active_memories", {
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        client,
      });
    }

    try {
      const codeRefs = input.code_refs ?? [];
      const codePaths = extractCodePaths(codeRefs);
      const inserted = await client.query(
        `
        INSERT INTO memories (
          scope, workspace_id, project_id, owner_user_id, logical_key,
          title, content, tags, source_agent, content_hash,
          memory_type, expires_at, origin, code_refs, code_paths
        ) VALUES (
          'project', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::text[]
        )
        RETURNING *
        `,
        [
          auth.workspaceId,
          project.id,
          auth.userId,
          input.key,
          guarded.title,
          guarded.content,
          input.tags,
          input.source_agent,
          hash,
          input.memory_type ?? null,
          expiresResolved.provided ? expiresResolved.value : null,
          input.origin,
          JSON.stringify(codeRefs),
          codePaths,
        ],
      );
      const memory = mapMemory(inserted.rows[0] as Record<string, unknown>);
      await storeEmbeddingIfPossible(
        client,
        memory.id,
        embeddingToStore,
        embeddingModel,
      );
      await meterWrite(client, auth.workspaceId);
      return {
        memory,
        created: true,
        revised: false,
        version: 0,
        ...(guarded.redactedRules.length > 0
          ? { redacted_secrets: guarded.redactedRules }
          : {}),
      };
    } catch (err) {
      // First-insert race: another agent won the unique index — lock & update.
      if (!isUniqueViolation(err, "memories_project_logical_key_uidx")) {
        throw err;
      }
      const raced = await client.query(
        `
        SELECT * FROM memories
        WHERE workspace_id = $1
          AND project_id = $2
          AND logical_key = $3
          AND scope = 'project'
          AND status = 'active'
        LIMIT 1
        FOR UPDATE
        `,
        [auth.workspaceId, project.id, input.key],
      );
      const racedRow = raced.rows[0] as Record<string, unknown> | undefined;
      if (!racedRow) {
        throw err;
      }
      return applyUpdate(racedRow);
    }
  });
}

export interface SaveLessonResult {
  memory: Memory;
  deduped: boolean;
  similar_memories?: SimilarMemory[];
  redacted_secrets?: string[];
  superseded_id?: string;
}

async function insertLesson(
  pool: DbPool,
  auth: AuthContext,
  input: SaveLessonInput,
  deps?: MemoryOpsDeps,
): Promise<SaveLessonResult> {
  const scope = input.scope;
  const expiresResolved = resolveExpiresAt(input.expires_at, input.ttl_seconds);

  // Secret scan + embedding outside the tenant tx (no connection held on HTTP).
  const policy = await peekWorkspacePolicy(pool, auth.workspaceId);
  const guarded = applySecretGuardrail(policy.secret_scan_mode, {
    title: input.title,
    content: input.content,
  });
  const hash = contentHash(guarded.title, guarded.content);

  let embedding: number[] | null = null;
  if (deps?.embeddings && policy.embeddings_mode !== "none") {
    embedding = await maybeEmbedText(
      deps,
      policy.embeddings_mode,
      `${guarded.title}\n${guarded.content}`,
    );
  }

  const run = async (): Promise<SaveLessonResult> =>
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
        const mem = mapMemory(existing.rows[0] as Record<string, unknown>);
        const isExpired =
          mem.expires_at !== null && mem.expires_at.getTime() <= Date.now();
        if (isExpired) {
          const revivedExpiresAt = expiresResolved.provided
            ? expiresResolved.value
            : null;
          const revivedMemoryType =
            input.memory_type !== undefined
              ? input.memory_type
              : mem.memory_type;
          const revived = await client.query(
            `
            UPDATE memories SET
              expires_at = $2,
              memory_type = $3,
              updated_at = now()
            WHERE id = $1
            RETURNING *
            `,
            [mem.id, revivedExpiresAt, revivedMemoryType],
          );
          await meterWrite(client, auth.workspaceId);
          return {
            memory: mapMemory(revived.rows[0] as Record<string, unknown>),
            deduped: false,
            ...(guarded.redactedRules.length > 0
              ? { redacted_secrets: guarded.redactedRules }
              : {}),
          };
        }
        await meterWrite(client, auth.workspaceId);
        return {
          memory: mem,
          deduped: true,
          ...(guarded.redactedRules.length > 0
            ? { redacted_secrets: guarded.redactedRules }
            : {}),
        };
      }

      if (scope === "workspace" && deps?.quotas) {
        await deps.quotas.assert("active_memories", {
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          client,
        });
      }

      let canStoreEmbedding = Boolean(embedding);
      if (canStoreEmbedding && deps?.quotas) {
        const embedQuota = await deps.quotas.check("monthly_embeddings", {
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          client,
        });
        canStoreEmbedding = embedQuota.allowed;
      }
      const embeddingToStore = canStoreEmbedding ? embedding : null;
      const model = embeddingModelOrNull(deps, embeddingToStore);

      let similar: SimilarMemory[] = [];
      if (input.dedupe !== "off") {
        similar = await findSimilarLessons(client, {
          scope,
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          title: guarded.title,
          content: guarded.content,
          embedding: embeddingToStore,
          embeddingModel: model,
          excludeId: input.supersedes_id,
        });
      }

      if (input.dedupe === "auto" && !input.supersedes_id && similar[0]) {
        const top = similar[0];
        const autoThreshold =
          top.method === "vector"
            ? SIMILAR_VECTOR_AUTO_THRESHOLD
            : SIMILAR_TRIGRAM_AUTO_THRESHOLD;
        if (top.similarity >= autoThreshold) {
          const topRes = await client.query(
            `SELECT * FROM memories WHERE id = $1 LIMIT 1`,
            [top.id],
          );
          if (topRes.rows[0]) {
            await meterWrite(client, auth.workspaceId);
            return {
              memory: mapMemory(topRes.rows[0] as Record<string, unknown>),
              deduped: true,
              similar_memories: similar,
              ...(guarded.redactedRules.length > 0
                ? { redacted_secrets: guarded.redactedRules }
                : {}),
            };
          }
        }
      }

      const nextExpiresAt = expiresResolved.provided
        ? expiresResolved.value
        : null;
      const codeRefs = input.code_refs ?? [];
      const codePaths = extractCodePaths(codeRefs);

      const inserted =
        scope === "workspace"
          ? await client.query(
              `
              INSERT INTO memories (
                scope, workspace_id, project_id, owner_user_id,
                title, content, tags, source_agent, content_hash, pinned,
                memory_type, expires_at, origin, code_refs, code_paths
              ) VALUES (
                'workspace', $1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::text[]
              )
              RETURNING *
              `,
              [
                auth.workspaceId,
                auth.userId,
                guarded.title,
                guarded.content,
                input.tags,
                input.source_agent,
                hash,
                input.pinned,
                input.memory_type ?? null,
                nextExpiresAt,
                input.origin,
                JSON.stringify(codeRefs),
                codePaths,
              ],
            )
          : await client.query(
              `
              INSERT INTO memories (
                scope, workspace_id, project_id, owner_user_id,
                title, content, tags, source_agent, content_hash, pinned,
                memory_type, expires_at, origin, code_refs, code_paths
              ) VALUES (
                'user', NULL, NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::text[]
              )
              RETURNING *
              `,
              [
                auth.userId,
                guarded.title,
                guarded.content,
                input.tags,
                input.source_agent,
                hash,
                input.pinned,
                input.memory_type ?? null,
                nextExpiresAt,
                input.origin,
                JSON.stringify(codeRefs),
                codePaths,
              ],
            );

      const memory = mapMemory(inserted.rows[0] as Record<string, unknown>);
      await storeEmbeddingIfPossible(
        client,
        memory.id,
        embeddingToStore,
        model,
      );

      let supersededId: string | undefined;
      if (input.supersedes_id) {
        const supRes = await client.query<{ id: string }>(
          `
          UPDATE memories SET
            status = 'superseded',
            superseded_by = $2,
            updated_at = now()
          WHERE id = $1
            AND status = 'active'
          RETURNING id
          `,
          [input.supersedes_id, memory.id],
        );
        if (!supRes.rows[0]) {
          throw new EngramError(
            "not_found",
            "Superseded memory not found or not active",
            404,
          );
        }
        supersededId = String(supRes.rows[0].id);
      }

      await meterWrite(client, auth.workspaceId);
      return {
        memory,
        deduped: false,
        ...(similar.length > 0 ? { similar_memories: similar } : {}),
        ...(guarded.redactedRules.length > 0
          ? { redacted_secrets: guarded.redactedRules }
          : {}),
        ...(supersededId ? { superseded_id: supersededId } : {}),
      };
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
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
): Promise<SaveLessonResult> {
  requirePermission(auth, "write");
  const input: SaveLessonInput = SaveLessonInputSchema.parse(rawInput);
  return insertLesson(pool, auth, input, deps);
}

/** @deprecated Prefer saveLesson({ ..., scope: "user" }). Kept for import scripts. */
export async function savePersonalLesson(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
  deps?: MemoryOpsDeps,
): Promise<SaveLessonResult> {
  requirePermission(auth, "write");
  const fields: SavePersonalLessonInput =
    SavePersonalLessonInputSchema.parse(rawInput);
  return insertLesson(
    pool,
    auth,
    { ...fields, scope: "user", dedupe: "warn" },
    deps,
  );
}

export async function archiveExpiredMemories(
  pool: DbPool,
  auth: AuthContext,
): Promise<{ archived_count: number }> {
  requirePermission(auth, "write");
  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      UPDATE memories SET
        status = 'archived',
        updated_at = now()
      WHERE status = 'active'
        AND expires_at IS NOT NULL
        AND expires_at <= now()
      `,
    );
    const archived_count = res.rowCount ?? 0;
    if (archived_count > 0) {
      await meterWrite(client, auth.workspaceId);
    }
    return { archived_count };
  });
}

export async function archiveMemory(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memory: Memory }> {
  requirePermission(auth, "write");
  const input: ArchiveInput = ArchiveInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const existing = await client.query(
      `
      SELECT id, scope, project_id FROM memories
      WHERE id = $1
      LIMIT 1
      FOR UPDATE
      `,
      [input.memory_id],
    );
    const row = existing.rows[0] as
      | { id: string; scope: string; project_id: string | null }
      | undefined;
    if (!row) {
      throw new EngramError("not_found", "Memory not found", 404);
    }
    if (row.scope === "project") {
      if (!row.project_id) {
        throw new EngramError(
          "forbidden",
          "API key is not allowed to access this project",
          403,
        );
      }
      assertProjectAllowed(auth, row.project_id);
    }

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
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown = {},
): Promise<{ projects: ProjectSummary[] }> {
  requirePermission(auth, "read");
  const input: ProjectListInput = ProjectListInputSchema.parse(rawInput ?? {});

  return withTenantTx(pool, auth, async (client) => {
    const access = projectAccessMode(auth.allowedProjectIds);
    // Empty allowlist is a hard filter (never "no filter").
    if (access.kind === "none") {
      await meterRead(client, auth.workspaceId, 0);
      return { projects: [] };
    }

    const params: unknown[] = [auth.workspaceId];
    let allowlistClause = "";
    if (access.kind === "allowlist") {
      params.push(access.ids);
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
  pool: DbPool,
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
      const access = projectAccessMode(auth.allowedProjectIds);
      // Project-scoped keys: SELECT FOR UPDATE only — never INSERT (no creation,
      // no slug enumeration via distinct error codes).
      if (access.kind !== "all") {
        if (access.kind === "none") {
          throw projectForbidden();
        }
        const locked = await client.query(
          `
          SELECT id FROM projects
          WHERE workspace_id = $1 AND slug = $2
          FOR UPDATE
          `,
          [auth.workspaceId, input.slug],
        );
        const row = locked.rows[0] as { id: string } | undefined;
        if (!row || !access.ids.includes(String(row.id))) {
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

/**
 * Check active code-grounded memories against changed repository files.
 * When `mark_stale` is true (requires write permission), records `stale_reason`
 * and `stale_detected_at` on every drifted memory.
 */
export async function checkDrift(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<DriftReport> {
  const input: CheckDriftInput = CheckDriftInputSchema.parse(rawInput);
  if (input.mark_stale) {
    requirePermission(auth, "write");
  } else {
    requirePermission(auth, "read");
  }

  return withTenantTx(pool, auth, async (client) => {
    let projectId: string | null = null;
    if (input.project_slug) {
      const p = await resolveProject(client, auth, {
        project_slug: input.project_slug,
      });
      projectId = p.id;
    }

    const params: unknown[] = [];
    const clauses: string[] = [
      `m.status = 'active'`,
      `(m.expires_at IS NULL OR m.expires_at > now())`,
      `cardinality(m.code_paths) > 0`,
      `m.scope IN ('project', 'workspace')`,
    ];

    params.push(auth.workspaceId);
    clauses.push(`m.workspace_id = $${params.length}`);

    if (projectId) {
      params.push(projectId);
      clauses.push(`(m.scope = 'workspace' OR m.project_id = $${params.length})`);
    } else {
      const access = projectAccessMode(auth.allowedProjectIds);
      if (access.kind === "none") {
        clauses.push(`m.scope = 'workspace'`);
      } else if (access.kind === "allowlist") {
        params.push(access.ids);
        clauses.push(
          `(m.scope = 'workspace' OR m.project_id = ANY($${params.length}::uuid[]))`,
        );
      }
    }

    const res = await client.query(
      `
      SELECT
        m.id, m.scope, p.slug AS project_slug, m.logical_key, m.title,
        m.memory_type, m.source_agent, m.updated_at, m.verified_at, m.code_refs
      FROM memories m
      LEFT JOIN projects p ON p.id = m.project_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY m.updated_at DESC
      `,
      params,
    );

    const candidates = res.rows.map((row) => {
      const r = row as Record<string, unknown>;
      return {
        id: String(r.id),
        scope: r.scope as Memory["scope"],
        project_slug: (r.project_slug as string | null) ?? null,
        logical_key: (r.logical_key as string | null) ?? null,
        title: String(r.title),
        memory_type: (r.memory_type as MemoryType | null) ?? null,
        source_agent: String(r.source_agent),
        updated_at: new Date(r.updated_at as string | Date),
        verified_at: r.verified_at
          ? new Date(r.verified_at as string | Date)
          : null,
        code_refs: parseCodeRefsRow(r.code_refs),
      };
    });

    const report = evaluateCodeDrift(input.changed_files, candidates);

    if (input.mark_stale && report.drifted_memories.length > 0) {
      for (const drifted of report.drifted_memories) {
        await client.query(
          `
          UPDATE memories
          SET stale_reason = $2,
              stale_detected_at = now()
          WHERE id = $1
          `,
          [drifted.memory_id, drifted.reason],
        );
      }
      await meterWrite(client, auth.workspaceId);
    } else {
      await meterRead(client, auth.workspaceId, 0);
    }

    return report;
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
  archiveExpired: archiveExpiredMemories,
  checkDrift,
  projectList,
  projectUpsert,
};
