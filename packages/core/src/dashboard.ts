import { randomBytes } from "node:crypto";
import type { DbClient, DbPool } from "./db.js";
import {
  ADMIN_ROLES,
  assertProjectAllowed,
  isWorkspaceAdmin,
  projectAccessMode,
  requirePermission,
  requireWorkspaceRole,
} from "./auth.js";
import {
  ListMemoriesInputSchema,
  ListMemoryRevisionsInputSchema,
  MintApiKeyInputSchema,
  ProjectArchiveInputSchema,
  ProvisionTenantInputSchema,
  RemoveWorkspaceMembershipInputSchema,
  RevokeApiKeyInputSchema,
  SetMemoryPinnedInputSchema,
  SyncWorkspaceMembershipInputSchema,
  UpdateMemoryInputSchema,
  UpdateWorkspaceInputSchema,
  type ListMemoriesInput,
  type ListMemoryRevisionsInput,
  type MintApiKeyInput,
  type ProjectArchiveInput,
  type ProvisionTenantInput,
  type RemoveWorkspaceMembershipInput,
  type RevokeApiKeyInput,
  type SetMemoryPinnedInput,
  type SyncWorkspaceMembershipInput,
  type UpdateMemoryInput,
  type UpdateWorkspaceInput,
} from "./dashboard-schemas.js";
import { extractCodePaths } from "./code-refs.js";
import { contentHash, sha256Hex } from "./hash.js";
import { meterRead, meterWrite } from "./metering.js";
import { applySecretGuardrail } from "./secrets.js";
import { withTenantTx } from "./tenant.js";
import {
  getWorkspacePolicy,
  hasEmbeddingColumn,
  mapMemory,
  mapProjectSummary,
  type ProjectSummary,
} from "./ops.js";
import {
  EngramError,
  type AuthContext,
  type EmbeddingsMode,
  type MemberRole,
  type Memory,
  type MemoryType,
  type SecretScanMode,
  type Workspace,
} from "./types.js";

export interface ApiKeySummary {
  id: string;
  user_id: string;
  owner_email: string | null;
  name: string;
  key_prefix: string;
  permissions: string[];
  allowed_project_ids: string[] | null;
  allow_user_lessons_read: boolean;
  allow_user_lessons_write: boolean;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  expires_at: Date | null;
}

export interface WorkspaceSummary {
  id: string;
  slug: string;
  name: string;
  plan: string;
  embeddings_mode: EmbeddingsMode;
  secret_scan_mode: SecretScanMode;
  allow_personal_lessons_overlay: boolean;
  external_org_id: string | null;
  created_at: Date;
}

export interface MemoryListItem extends Memory {
  project_slug: string | null;
  has_embedding: boolean;
}

/** Snapshot row from `memory_revisions` (written before context updates). */
export interface MemoryRevisionItem {
  id: string;
  memory_id: string;
  /** 1-based index by created_at ascending (oldest = 1). */
  version: number;
  title: string;
  content: string;
  source_agent: string;
  created_at: Date;
}

function mapApiKey(row: Record<string, unknown>): ApiKeySummary {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    owner_email: (row.owner_email as string | null) ?? null,
    name: String(row.name),
    key_prefix: String(row.key_prefix),
    permissions: (row.permissions as string[]) ?? [],
    allowed_project_ids: (row.allowed_project_ids as string[] | null) ?? null,
    allow_user_lessons_read: Boolean(row.allow_user_lessons_read),
    allow_user_lessons_write: Boolean(row.allow_user_lessons_write),
    created_at: new Date(row.created_at as string | Date),
    last_used_at: row.last_used_at
      ? new Date(row.last_used_at as string | Date)
      : null,
    revoked_at: row.revoked_at
      ? new Date(row.revoked_at as string | Date)
      : null,
    expires_at: row.expires_at
      ? new Date(row.expires_at as string | Date)
      : null,
  };
}

function mapWorkspace(row: Record<string, unknown>): WorkspaceSummary {
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    plan: String(row.plan),
    embeddings_mode: row.embeddings_mode as EmbeddingsMode,
    secret_scan_mode: (row.secret_scan_mode as SecretScanMode) ?? "block",
    allow_personal_lessons_overlay: Boolean(row.allow_personal_lessons_overlay),
    external_org_id: (row.external_org_id as string | null) ?? null,
    created_at: new Date(row.created_at as string | Date),
  };
}

/** Mint opaque `sk_…` secret (never log / persist raw). */
export function mintApiKeySecret(): string {
  return `sk_${randomBytes(24).toString("base64url")}`;
}

/**
 * Resolve dashboard / OAuth session → Engram AuthContext via
 * users.external_auth_id + workspaces.external_org_id.
 */
export async function authContextFromExternalIds(
  db: DbPool | DbClient,
  externalAuthId: string,
  externalOrgId: string,
  opts?: {
    permissions?: AuthContext["permissions"];
    allowUserLessonsWrite?: boolean;
  },
): Promise<AuthContext> {
  const { rows } = await db.query<{
    user_id: string;
    workspace_id: string;
    workspace_slug: string;
    allow_personal_lessons_overlay: boolean;
    member_role: string | null;
  }>(
    `
    SELECT
      u.id AS user_id,
      w.id AS workspace_id,
      w.slug AS workspace_slug,
      w.allow_personal_lessons_overlay,
      m.role AS member_role
    FROM users u
    CROSS JOIN workspaces w
    LEFT JOIN workspace_members m
      ON m.workspace_id = w.id AND m.user_id = u.id
    WHERE u.external_auth_id = $1
      AND w.external_org_id = $2
    LIMIT 1
    `,
    [externalAuthId, externalOrgId],
  );
  const row = rows[0];
  if (!row) {
    throw new EngramError(
      "unauthorized",
      "Unknown auth subject or organization",
      401,
    );
  }
  if (!row.member_role) {
    throw new EngramError(
      "forbidden",
      "User is not a member of this workspace",
      403,
    );
  }

  const permissions = opts?.permissions ?? ["read", "write"];
  const allowWrite = opts?.allowUserLessonsWrite ?? true;

  return {
    apiKeyId: null,
    workspaceId: row.workspace_id,
    workspaceSlug: row.workspace_slug,
    userId: row.user_id,
    role: row.member_role as MemberRole,
    permissions,
    allowedProjectIds: null,
    allowUserLessonsRead:
      row.allow_personal_lessons_overlay && permissions.includes("read"),
    allowUserLessonsWrite: allowWrite,
    keyPrefix: "session",
  };
}

async function ensureUserAndWorkspace(
  db: DbPool | DbClient,
  input: {
    external_auth_id: string;
    email: string;
    external_org_id: string;
    workspace_slug: string;
    workspace_name: string;
  },
): Promise<{ userId: string; workspaceId: string }> {
  const byExtUser = await db.query<{ id: string }>(
    `SELECT id FROM users WHERE external_auth_id = $1 LIMIT 1`,
    [input.external_auth_id],
  );
  let userId = byExtUser.rows[0]?.id;

  if (!userId) {
    const byEmail = await db.query<{ id: string; external_auth_id: string | null }>(
      `SELECT id, external_auth_id FROM users WHERE email = $1 LIMIT 1`,
      [input.email],
    );
    if (byEmail.rows[0]) {
      if (
        byEmail.rows[0].external_auth_id &&
        byEmail.rows[0].external_auth_id !== input.external_auth_id
      ) {
        throw new EngramError(
          "conflict",
          "Email already linked to a different auth subject",
          409,
        );
      }
      await db.query(
        `UPDATE users SET external_auth_id = $2 WHERE id = $1`,
        [byEmail.rows[0].id, input.external_auth_id],
      );
      userId = byEmail.rows[0].id;
    } else {
      const inserted = await db.query<{ id: string }>(
        `
        INSERT INTO users (email, external_auth_id)
        VALUES ($1, $2)
        RETURNING id
        `,
        [input.email, input.external_auth_id],
      );
      userId = inserted.rows[0]?.id;
    }
  }
  if (!userId) {
    throw new EngramError("internal", "Failed to provision Engram user", 500);
  }

  const byOrg = await db.query<{ id: string }>(
    `SELECT id FROM workspaces WHERE external_org_id = $1 LIMIT 1`,
    [input.external_org_id],
  );
  let workspaceId = byOrg.rows[0]?.id;

  if (!workspaceId) {
    try {
      const inserted = await db.query<{ id: string }>(
        `
        INSERT INTO workspaces (slug, name, external_org_id)
        VALUES ($1, $2, $3)
        RETURNING id
        `,
        [input.workspace_slug, input.workspace_name, input.external_org_id],
      );
      workspaceId = inserted.rows[0]?.id;
    } catch (err) {
      // Slug taken by an unlinked workspace — fall back to org-unique slug.
      if (
        err &&
        typeof err === "object" &&
        (err as { code?: string }).code === "23505"
      ) {
        const fallbackSlug = `${input.workspace_slug}-${input.external_org_id.slice(0, 8)}`
          .toLowerCase()
          .slice(0, 64);
        const inserted = await db.query<{ id: string }>(
          `
          INSERT INTO workspaces (slug, name, external_org_id)
          VALUES ($1, $2, $3)
          RETURNING id
          `,
          [fallbackSlug, input.workspace_name, input.external_org_id],
        );
        workspaceId = inserted.rows[0]?.id;
      } else {
        throw err;
      }
    }
  }
  if (!workspaceId) {
    throw new EngramError(
      "internal",
      "Failed to provision Engram workspace",
      500,
    );
  }

  return { userId, workspaceId };
}

/**
 * Idempotent Engram user + workspace + membership for a Better Auth
 * user/organization pair. Safe to call on every session resolve.
 * Prefer lookup by external_* ids; slug is only used on first insert.
 */
export async function provisionEngramTenant(
  db: DbPool | DbClient,
  rawInput: unknown,
): Promise<{ userId: string; workspaceId: string }> {
  const input: ProvisionTenantInput =
    ProvisionTenantInputSchema.parse(rawInput);
  const { userId, workspaceId } = await ensureUserAndWorkspace(db, input);

  await db.query(
    `
    INSERT INTO workspace_members (workspace_id, user_id, role)
    VALUES ($1, $2, $3)
    ON CONFLICT (workspace_id, user_id) DO NOTHING
    `,
    [workspaceId, userId, input.role],
  );

  return { userId, workspaceId };
}

/**
 * Upsert Engram user + workspace + authoritative role from Better Auth
 * organization membership. Updates existing role on conflict.
 */
export async function syncWorkspaceMembership(
  db: DbPool | DbClient,
  rawInput: unknown,
): Promise<{ userId: string; workspaceId: string; role: MemberRole }> {
  const input: SyncWorkspaceMembershipInput =
    SyncWorkspaceMembershipInputSchema.parse(rawInput);
  const { userId, workspaceId } = await ensureUserAndWorkspace(db, input);

  await db.query(
    `
    INSERT INTO workspace_members (workspace_id, user_id, role)
    VALUES ($1, $2, $3)
    ON CONFLICT (workspace_id, user_id) DO UPDATE
      SET role = EXCLUDED.role
    `,
    [workspaceId, userId, input.role],
  );

  return { userId, workspaceId, role: input.role };
}

/**
 * Remove a member from an Engram workspace and optionally revoke all of their
 * active API keys for that workspace (leaves other workspaces untouched).
 */
export async function removeWorkspaceMembership(
  db: DbPool | DbClient,
  rawInput: unknown,
): Promise<{ removed: boolean; revokedKeysCount: number }> {
  const input: RemoveWorkspaceMembershipInput =
    RemoveWorkspaceMembershipInputSchema.parse(rawInput);

  const userRes = await db.query<{ id: string }>(
    `SELECT id FROM users WHERE external_auth_id = $1 LIMIT 1`,
    [input.external_auth_id],
  );
  const wsRes = await db.query<{ id: string }>(
    `SELECT id FROM workspaces WHERE external_org_id = $1 LIMIT 1`,
    [input.external_org_id],
  );

  const userId = userRes.rows[0]?.id;
  const workspaceId = wsRes.rows[0]?.id;
  if (!userId || !workspaceId) {
    return { removed: false, revokedKeysCount: 0 };
  }

  const delRes = await db.query(
    `DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [workspaceId, userId],
  );

  let revokedKeysCount = 0;
  if (input.revoke_api_keys) {
    const revokeRes = await db.query(
      `
      UPDATE api_keys
      SET revoked_at = coalesce(revoked_at, now())
      WHERE workspace_id = $1
        AND user_id = $2
        AND revoked_at IS NULL
      `,
      [workspaceId, userId],
    );
    revokedKeysCount = revokeRes.rowCount ?? 0;
  }

  return {
    removed: (delRes.rowCount ?? 0) > 0,
    revokedKeysCount,
  };
}

export async function projectSetArchived(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ project: ProjectSummary }> {
  requirePermission(auth, "write");
  requireWorkspaceRole(auth, ADMIN_ROLES, "archive or restore projects");
  const input: ProjectArchiveInput = ProjectArchiveInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const access = projectAccessMode(auth.allowedProjectIds);
    if (access.kind !== "all") {
      if (access.kind === "none") {
        throw new EngramError(
          "forbidden",
          "Not allowed to archive or restore this project",
          403,
        );
      }
      const locked = await client.query<{ id: string }>(
        `
        SELECT id FROM projects
        WHERE workspace_id = $1 AND slug = $2
        FOR UPDATE
        `,
        [auth.workspaceId, input.slug],
      );
      const row = locked.rows[0];
      if (!row || !access.ids.includes(row.id)) {
        throw new EngramError(
          "forbidden",
          "Not allowed to archive or restore this project",
          403,
        );
      }
    }

    const res = await client.query(
      `
      UPDATE projects SET
        archived_at = CASE WHEN $3::boolean THEN coalesce(archived_at, now()) ELSE NULL END
      WHERE workspace_id = $1 AND slug = $2
      RETURNING id, slug, name, repo_url, default_tags, archived_at, created_at
      `,
      [auth.workspaceId, input.slug, input.archived],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "Project not found", 404);
    }
    await meterWrite(client, auth.workspaceId);
    return {
      project: mapProjectSummary(res.rows[0] as Record<string, unknown>),
    };
  });
}

export async function listMemories(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memories: MemoryListItem[]; total: number }> {
  requirePermission(auth, "read");
  const input: ListMemoriesInput = ListMemoriesInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    let projectId: string | null = null;
    if (input.project_slug) {
      const p = await client.query<{ id: string }>(
        `
        SELECT id FROM projects
        WHERE workspace_id = $1 AND slug = $2
        LIMIT 1
        `,
        [auth.workspaceId, input.project_slug],
      );
      if (!p.rows[0]) {
        throw new EngramError("not_found", "Project not found", 404);
      }
      projectId = p.rows[0].id;
      assertProjectAllowed(auth, projectId);
    }

    const params: unknown[] = [];
    const clauses: string[] = [];

    let wsIdx: number | null = null;
    const ensureWsIdx = (): number => {
      if (wsIdx === null) {
        params.push(auth.workspaceId);
        wsIdx = params.length;
      }
      return wsIdx;
    };

    let userIdx: number | null = null;
    const ensureUserIdx = (): number => {
      if (userIdx === null) {
        params.push(auth.userId);
        userIdx = params.length;
      }
      return userIdx;
    };

    const access = projectAccessMode(auth.allowedProjectIds);
    const scopeParts: string[] = [];
    for (const scope of new Set(input.scopes)) {
      if (scope === "project") {
        if (access.kind === "none" && !projectId) {
          continue;
        }
        scopeParts.push(
          `(m.scope = 'project' AND m.workspace_id = $${ensureWsIdx()})`,
        );
      } else if (scope === "workspace") {
        scopeParts.push(
          `(m.scope = 'workspace' AND m.workspace_id = $${ensureWsIdx()})`,
        );
      } else if (scope === "user") {
        if (auth.allowUserLessonsRead) {
          scopeParts.push(
            `(m.scope = 'user' AND m.owner_user_id = $${ensureUserIdx()})`,
          );
        }
      } else {
        const _exhaustive: never = scope;
        void _exhaustive;
      }
    }
    if (scopeParts.length === 0) {
      return { memories: [], total: 0 };
    }
    clauses.push(`(${scopeParts.join(" OR ")})`);

    if (input.status !== "all") {
      params.push(input.status);
      clauses.push(`m.status = $${params.length}`);
    }

    if (!input.include_expired) {
      clauses.push(`(m.expires_at IS NULL OR m.expires_at > now())`);
    }

    if (projectId) {
      params.push(projectId);
      clauses.push(`m.project_id = $${params.length}`);
    } else if (access.kind === "allowlist") {
      // Restrict project-scoped rows to the allowlist when listing broadly.
      params.push(access.ids);
      clauses.push(
        `(m.scope <> 'project' OR m.project_id = ANY($${params.length}::uuid[]))`,
      );
    }

    if (input.tags && input.tags.length > 0) {
      params.push(input.tags);
      clauses.push(`m.tags && $${params.length}::text[]`);
    }

    if (input.memory_type) {
      params.push(input.memory_type);
      clauses.push(`m.memory_type = $${params.length}`);
    }

    if (input.stale_days !== undefined) {
      params.push(input.stale_days);
      clauses.push(
        `GREATEST(m.updated_at, COALESCE(m.last_hit_at, m.updated_at)) < now() - ($${params.length}::int * interval '1 day')`,
      );
    }

    if (input.only_stale) {
      clauses.push(`m.stale_detected_at IS NOT NULL`);
    }

    if (input.expiring_within_days !== undefined) {
      params.push(input.expiring_within_days);
      clauses.push(
        `m.expires_at IS NOT NULL AND m.expires_at > now() AND m.expires_at <= now() + ($${params.length}::int * interval '1 day')`,
      );
    }

    if (input.query) {
      params.push(input.query);
      clauses.push(
        `m.tsv @@ plainto_tsquery('simple', $${params.length})`,
      );
    }

    const where = clauses.join(" AND ");

    const countRes = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM memories m WHERE ${where}`,
      params,
    );
    const total = Number(countRes.rows[0]?.n ?? 0);

    params.push(input.limit);
    const limitIdx = params.length;
    params.push(input.offset);
    const offsetIdx = params.length;

    const embedOk = await hasEmbeddingColumn(client);
    const embedSelect = embedOk
      ? "(m.embedding IS NOT NULL) AS has_embedding"
      : "false AS has_embedding";

    const res = await client.query(
      `
      SELECT
        m.*,
        p.slug AS project_slug,
        ${embedSelect}
      FROM memories m
      LEFT JOIN projects p ON p.id = m.project_id
      WHERE ${where}
      ORDER BY m.pinned DESC, m.updated_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
      `,
      params,
    );

    await meterRead(client, auth.workspaceId, 0);

    return {
      total,
      memories: res.rows.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          ...mapMemory(r),
          project_slug: (r.project_slug as string | null) ?? null,
          has_embedding: Boolean(r.has_embedding),
        };
      }),
    };
  });
}

/**
 * List revision snapshots for a memory (newest first).
 * Enforces workspace RLS via withTenantTx and projectAccessMode for project rows.
 */
export async function listMemoryRevisions(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ revisions: MemoryRevisionItem[] }> {
  requirePermission(auth, "read");
  const input: ListMemoryRevisionsInput =
    ListMemoryRevisionsInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const existing = await client.query<{
      id: string;
      scope: string;
      project_id: string | null;
    }>(
      `
      SELECT id, scope, project_id
      FROM memories
      WHERE id = $1
      LIMIT 1
      `,
      [input.memory_id],
    );
    const row = existing.rows[0];
    if (!row) {
      throw new EngramError("not_found", "Memory not found", 404);
    }
    if (row.project_id) {
      assertProjectAllowed(auth, String(row.project_id));
    }
    if (row.scope === "user" && !auth.allowUserLessonsRead) {
      throw new EngramError("forbidden", "User lessons read not allowed", 403);
    }

    const res = await client.query(
      `
      SELECT
        id,
        memory_id,
        title,
        content,
        source_agent,
        created_at,
        (COUNT(*) OVER ())::int
          - (ROW_NUMBER() OVER (ORDER BY created_at DESC))::int
          + 1 AS version
      FROM memory_revisions
      WHERE memory_id = $1
      ORDER BY created_at DESC
      LIMIT $2
      `,
      [input.memory_id, input.limit],
    );

    await meterRead(client, auth.workspaceId, 0);

    return {
      revisions: res.rows.map((r) => {
        const rev = r as Record<string, unknown>;
        return {
          id: String(rev.id),
          memory_id: String(rev.memory_id),
          version: Number(rev.version),
          title: String(rev.title),
          content: String(rev.content),
          source_agent: String(rev.source_agent),
          created_at: new Date(rev.created_at as string | Date),
        };
      }),
    };
  });
}

export async function updateMemory(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memory: Memory; redacted_secrets?: string[] }> {
  requirePermission(auth, "write");
  const input: UpdateMemoryInput = UpdateMemoryInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const existing = await client.query(
      `SELECT * FROM memories WHERE id = $1 LIMIT 1`,
      [input.memory_id],
    );
    const prev = existing.rows[0] as Record<string, unknown> | undefined;
    if (!prev) {
      throw new EngramError("not_found", "Memory not found", 404);
    }
    if (prev.project_id) {
      assertProjectAllowed(auth, String(prev.project_id));
    }

    const rawTitle =
      input.title !== undefined ? input.title : String(prev.title);
    const rawContent =
      input.content !== undefined ? input.content : String(prev.content);
    const contentChanged =
      input.title !== undefined || input.content !== undefined;

    let title = rawTitle;
    let content = rawContent;
    let redactedRules: string[] = [];
    if (contentChanged) {
      const policy = await getWorkspacePolicy(client, auth.workspaceId);
      const guarded = applySecretGuardrail(policy.secret_scan_mode, {
        title: rawTitle,
        content: rawContent,
      });
      title = guarded.title;
      content = guarded.content;
      redactedRules = guarded.redactedRules;
    }

    const tags =
      input.tags !== undefined ? input.tags : ((prev.tags as string[]) ?? []);
    const pinned =
      input.pinned !== undefined ? input.pinned : Boolean(prev.pinned);
    const memoryType =
      input.memory_type !== undefined
        ? input.memory_type
        : ((prev.memory_type as MemoryType | null) ?? null);
    const origin =
      input.origin !== undefined
        ? input.origin
        : mapMemory(prev).origin;
    const prevMem = mapMemory(prev);
    const nextCodeRefs =
      input.code_refs !== undefined ? input.code_refs : prevMem.code_refs;
    const nextCodePaths = extractCodePaths(nextCodeRefs);
    const markVerified = Boolean(input.mark_verified);
    const expiresAt =
      input.expires_at !== undefined
        ? input.expires_at === null
          ? null
          : new Date(input.expires_at)
        : prev.expires_at
          ? new Date(prev.expires_at as string | Date)
          : null;
    const hash = contentHash(title, content);

    const res = await client.query(
      `
      UPDATE memories SET
        title = $2,
        content = $3,
        tags = $4::text[],
        pinned = $5,
        memory_type = $6,
        expires_at = $7,
        content_hash = $8,
        origin = $9,
        code_refs = $10::jsonb,
        code_paths = $11::text[],
        verified_at = CASE WHEN $12::boolean THEN now() ELSE verified_at END,
        stale_reason = CASE WHEN $12::boolean THEN NULL ELSE stale_reason END,
        stale_detected_at = CASE WHEN $12::boolean THEN NULL ELSE stale_detected_at END,
        updated_at = now()
      WHERE id = $1
      RETURNING *
      `,
      [
        input.memory_id,
        title,
        content,
        tags,
        pinned,
        memoryType,
        expiresAt,
        hash,
        origin,
        JSON.stringify(nextCodeRefs),
        nextCodePaths,
        markVerified,
      ],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "Memory not found", 404);
    }
    await meterWrite(client, auth.workspaceId);
    return {
      memory: mapMemory(res.rows[0] as Record<string, unknown>),
      ...(redactedRules.length > 0 ? { redacted_secrets: redactedRules } : {}),
    };
  });
}

export async function setMemoryPinned(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memory: Memory }> {
  requirePermission(auth, "write");
  const input: SetMemoryPinnedInput =
    SetMemoryPinnedInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      UPDATE memories SET
        pinned = $2,
        updated_at = now()
      WHERE id = $1
      RETURNING *
      `,
      [input.memory_id, input.pinned],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "Memory not found", 404);
    }
    const row = res.rows[0] as Record<string, unknown>;
    if (row.project_id) {
      assertProjectAllowed(auth, String(row.project_id));
    }
    await meterWrite(client, auth.workspaceId);
    return { memory: mapMemory(row) };
  });
}

export async function listApiKeys(
  pool: DbPool,
  auth: AuthContext,
): Promise<{ api_keys: ApiKeySummary[] }> {
  requirePermission(auth, "read");

  return withTenantTx(pool, auth, async (client) => {
    // api_keys has no RLS — always filter by workspace_id (and user_id for non-admins) inside tenant tx.
    const admin = isWorkspaceAdmin(auth.role);
    const res = await client.query(
      admin
        ? `
          SELECT
            k.id, k.user_id, u.email AS owner_email, k.name, k.key_prefix,
            k.permissions, k.allowed_project_ids,
            k.allow_user_lessons_read, k.allow_user_lessons_write,
            k.created_at, k.last_used_at, k.revoked_at, k.expires_at
          FROM api_keys k
          LEFT JOIN users u ON u.id = k.user_id
          WHERE k.workspace_id = $1
          ORDER BY k.created_at DESC
          `
        : `
          SELECT
            k.id, k.user_id, u.email AS owner_email, k.name, k.key_prefix,
            k.permissions, k.allowed_project_ids,
            k.allow_user_lessons_read, k.allow_user_lessons_write,
            k.created_at, k.last_used_at, k.revoked_at, k.expires_at
          FROM api_keys k
          LEFT JOIN users u ON u.id = k.user_id
          WHERE k.workspace_id = $1
            AND k.user_id = $2
          ORDER BY k.created_at DESC
          `,
      admin ? [auth.workspaceId] : [auth.workspaceId, auth.userId],
    );
    await meterRead(client, auth.workspaceId, 0);
    return {
      api_keys: res.rows.map((r) => mapApiKey(r as Record<string, unknown>)),
    };
  });
}

export async function mintApiKey(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ api_key: ApiKeySummary; secret: string }> {
  requirePermission(auth, "write");
  const input: MintApiKeyInput = MintApiKeyInputSchema.parse(rawInput);
  const secret = mintApiKeySecret();
  const keyHash = sha256Hex(secret);
  const keyPrefix = secret.slice(0, 10);

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      INSERT INTO api_keys (
        workspace_id, user_id, name, key_prefix, key_hash, permissions,
        allowed_project_ids, allow_user_lessons_read, allow_user_lessons_write
      ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7::uuid[], $8, $9)
      RETURNING
        id, user_id, name, key_prefix, permissions, allowed_project_ids,
        allow_user_lessons_read, allow_user_lessons_write,
        created_at, last_used_at, revoked_at, expires_at
      `,
      [
        auth.workspaceId,
        auth.userId,
        input.name,
        keyPrefix,
        keyHash,
        input.permissions,
        input.allowed_project_ids ?? null,
        input.allow_user_lessons_read,
        input.allow_user_lessons_write,
      ],
    );
    const ownerRes = await client.query<{ email: string }>(
      `SELECT email FROM users WHERE id = $1 LIMIT 1`,
      [auth.userId],
    );
    await meterWrite(client, auth.workspaceId);
    const row = {
      ...(res.rows[0] as Record<string, unknown>),
      owner_email: ownerRes.rows[0]?.email ?? null,
    };
    return {
      api_key: mapApiKey(row),
      secret,
    };
  });
}

export async function revokeApiKey(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ api_key: ApiKeySummary }> {
  requirePermission(auth, "write");
  const input: RevokeApiKeyInput = RevokeApiKeyInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const existingRes = await client.query<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM api_keys WHERE id = $1 AND workspace_id = $2 LIMIT 1`,
      [input.api_key_id, auth.workspaceId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new EngramError("not_found", "API key not found", 404);
    }
    if (!isWorkspaceAdmin(auth.role) && existing.user_id !== auth.userId) {
      throw new EngramError(
        "forbidden",
        "Only workspace owners/admins or the key owner can revoke this API key",
        403,
      );
    }

    const res = await client.query(
      `
      UPDATE api_keys SET
        revoked_at = coalesce(revoked_at, now())
      WHERE id = $1 AND workspace_id = $2
      RETURNING
        id, user_id, name, key_prefix, permissions, allowed_project_ids,
        allow_user_lessons_read, allow_user_lessons_write,
        created_at, last_used_at, revoked_at, expires_at
      `,
      [input.api_key_id, auth.workspaceId],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "API key not found", 404);
    }
    const ownerRes = await client.query<{ email: string }>(
      `SELECT email FROM users WHERE id = $1 LIMIT 1`,
      [existing.user_id],
    );
    await meterWrite(client, auth.workspaceId);
    const row = {
      ...(res.rows[0] as Record<string, unknown>),
      owner_email: ownerRes.rows[0]?.email ?? null,
    };
    return { api_key: mapApiKey(row) };
  });
}

export async function getWorkspace(
  pool: DbPool,
  auth: AuthContext,
): Promise<{ workspace: WorkspaceSummary }> {
  requirePermission(auth, "read");

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      SELECT
        id, slug, name, plan, embeddings_mode, secret_scan_mode,
        allow_personal_lessons_overlay, external_org_id, created_at
      FROM workspaces
      WHERE id = $1
      LIMIT 1
      `,
      [auth.workspaceId],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "Workspace not found", 404);
    }
    await meterRead(client, auth.workspaceId, 0);
    return {
      workspace: mapWorkspace(res.rows[0] as Record<string, unknown>),
    };
  });
}

export async function updateWorkspace(
  pool: DbPool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ workspace: WorkspaceSummary }> {
  requirePermission(auth, "write");
  requireWorkspaceRole(auth, ADMIN_ROLES, "update workspace settings");
  const input: UpdateWorkspaceInput =
    UpdateWorkspaceInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      UPDATE workspaces SET
        embeddings_mode = COALESCE($2, embeddings_mode),
        allow_personal_lessons_overlay = COALESCE($3, allow_personal_lessons_overlay),
        secret_scan_mode = COALESCE($4, secret_scan_mode)
      WHERE id = $1
      RETURNING
        id, slug, name, plan, embeddings_mode, secret_scan_mode,
        allow_personal_lessons_overlay, external_org_id, created_at
      `,
      [
        auth.workspaceId,
        input.embeddings_mode ?? null,
        input.allow_personal_lessons_overlay ?? null,
        input.secret_scan_mode ?? null,
      ],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "Workspace not found", 404);
    }
    await meterWrite(client, auth.workspaceId);
    return {
      workspace: mapWorkspace(res.rows[0] as Record<string, unknown>),
    };
  });
}

export interface WorkspaceTrustStats {
  total_active: number;
  code_grounded_count: number;
  stale_count: number;
  verified_count: number;
  untrusted_count: number;
  reads_this_month: number;
  writes_this_month: number;
  brief_tokens_out_this_month: number;
  estimated_tokens_saved_month: number;
}

/**
 * Workspace-level trust, drift health, and estimated token savings metrics.
 * Executed strictly inside `withTenantTx` (RLS-enforced).
 */
export async function getWorkspaceTrustStats(
  pool: DbPool,
  auth: AuthContext,
): Promise<WorkspaceTrustStats> {
  return withTenantTx(pool, auth, async (client) => {
    const memRes = await client.query<{
      total_active: number;
      code_grounded_count: number;
      stale_count: number;
      verified_count: number;
      untrusted_count: number;
      total_active_chars: string;
    }>(
      `
      SELECT
        count(*)::int AS total_active,
        count(*) FILTER (WHERE cardinality(code_paths) > 0)::int AS code_grounded_count,
        count(*) FILTER (WHERE stale_detected_at IS NOT NULL)::int AS stale_count,
        count(*) FILTER (WHERE verified_at IS NOT NULL)::int AS verified_count,
        count(*) FILTER (WHERE origin = 'external_unverified')::int AS untrusted_count,
        coalesce(sum(length(title) + length(content)), 0)::bigint::text AS total_active_chars
      FROM memories
      WHERE workspace_id = $1
        AND scope IN ('project', 'workspace')
        AND status = 'active'
        AND (expires_at IS NULL OR expires_at > now())
      `,
      [auth.workspaceId],
    );

    const usageRes = await client.query<{
      reads_count: string;
      writes_count: string;
      brief_tokens_out: string;
    }>(
      `
      SELECT
        coalesce(reads_count, 0)::bigint::text AS reads_count,
        coalesce(writes_count, 0)::bigint::text AS writes_count,
        coalesce(brief_tokens_out, 0)::bigint::text AS brief_tokens_out
      FROM usage_monthly
      WHERE workspace_id = $1
        AND month = date_trunc('month', now() AT TIME ZONE 'UTC')::date
      LIMIT 1
      `,
      [auth.workspaceId],
    );

    const m = memRes.rows[0];
    const u = usageRes.rows[0];
    const totalActive = Number(m?.total_active ?? 0);
    const totalActiveChars = Number(m?.total_active_chars ?? 0);
    const readsThisMonth = Number(u?.reads_count ?? 0);
    const writesThisMonth = Number(u?.writes_count ?? 0);
    const briefTokensOut = Number(u?.brief_tokens_out ?? 0);

    const flatDumpTokens = Math.ceil(totalActiveChars / 4);
    const estimatedSaved =
      readsThisMonth > 0 && flatDumpTokens > 0
        ? Math.max(0, readsThisMonth * flatDumpTokens - briefTokensOut)
        : 0;

    return {
      total_active: totalActive,
      code_grounded_count: Number(m?.code_grounded_count ?? 0),
      stale_count: Number(m?.stale_count ?? 0),
      verified_count: Number(m?.verified_count ?? 0),
      untrusted_count: Number(m?.untrusted_count ?? 0),
      reads_this_month: readsThisMonth,
      writes_this_month: writesThisMonth,
      brief_tokens_out_this_month: briefTokensOut,
      estimated_tokens_saved_month: estimatedSaved,
    };
  });
}

export type { Workspace };
