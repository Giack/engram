import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { assertProjectAllowed, requirePermission } from "./auth.js";
import {
  ListMemoriesInputSchema,
  MintApiKeyInputSchema,
  ProjectArchiveInputSchema,
  ProvisionTenantInputSchema,
  RevokeApiKeyInputSchema,
  SetMemoryPinnedInputSchema,
  UpdateMemoryInputSchema,
  UpdateWorkspaceInputSchema,
  type ListMemoriesInput,
  type MintApiKeyInput,
  type ProjectArchiveInput,
  type ProvisionTenantInput,
  type RevokeApiKeyInput,
  type SetMemoryPinnedInput,
  type UpdateMemoryInput,
  type UpdateWorkspaceInput,
} from "./dashboard-schemas.js";
import { contentHash, sha256Hex } from "./hash.js";
import { meterRead, meterWrite } from "./metering.js";
import { withTenantTx } from "./tenant.js";
import {
  hasEmbeddingColumn,
  mapMemory,
  mapProjectSummary,
  type ProjectSummary,
} from "./ops.js";
import {
  EngramError,
  type AuthContext,
  type EmbeddingsMode,
  type Memory,
  type Workspace,
} from "./types.js";

export interface ApiKeySummary {
  id: string;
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
  allow_personal_lessons_overlay: boolean;
  external_org_id: string | null;
  created_at: Date;
}

export interface MemoryListItem extends Memory {
  project_slug: string | null;
  has_embedding: boolean;
}

function mapApiKey(row: Record<string, unknown>): ApiKeySummary {
  return {
    id: String(row.id),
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
  db: Pool | PoolClient,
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
    is_member: boolean;
  }>(
    `
    SELECT
      u.id AS user_id,
      w.id AS workspace_id,
      w.slug AS workspace_slug,
      w.allow_personal_lessons_overlay,
      EXISTS (
        SELECT 1
        FROM workspace_members m
        WHERE m.workspace_id = w.id
          AND m.user_id = u.id
      ) AS is_member
    FROM users u
    CROSS JOIN workspaces w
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
  if (!row.is_member) {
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
    permissions,
    allowedProjectIds: null,
    allowUserLessonsRead:
      row.allow_personal_lessons_overlay && permissions.includes("read"),
    allowUserLessonsWrite: allowWrite,
    keyPrefix: "session",
  };
}

/**
 * Idempotent Engram user + workspace + membership for a Better Auth
 * user/organization pair. Safe to call on every session resolve.
 * Prefer lookup by external_* ids; slug is only used on first insert.
 */
export async function provisionEngramTenant(
  db: Pool | PoolClient,
  rawInput: unknown,
): Promise<{ userId: string; workspaceId: string }> {
  const input: ProvisionTenantInput =
    ProvisionTenantInputSchema.parse(rawInput);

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

  await db.query(
    `
    INSERT INTO workspace_members (workspace_id, user_id, role)
    VALUES ($1, $2, 'owner')
    ON CONFLICT (workspace_id, user_id) DO NOTHING
    `,
    [workspaceId, userId],
  );

  return { userId, workspaceId };
}

export async function projectSetArchived(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ project: ProjectSummary }> {
  requirePermission(auth, "write");
  const input: ProjectArchiveInput = ProjectArchiveInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    if (auth.allowedProjectIds !== null) {
      const locked = await client.query<{ id: string }>(
        `
        SELECT id FROM projects
        WHERE workspace_id = $1 AND slug = $2
        FOR UPDATE
        `,
        [auth.workspaceId, input.slug],
      );
      const row = locked.rows[0];
      if (!row || !auth.allowedProjectIds.includes(row.id)) {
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
  pool: Pool,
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

    const scopeParts: string[] = [];
    for (const scope of new Set(input.scopes)) {
      if (scope === "project") {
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

    if (projectId) {
      params.push(projectId);
      clauses.push(`m.project_id = $${params.length}`);
    }

    if (input.tags && input.tags.length > 0) {
      params.push(input.tags);
      clauses.push(`m.tags && $${params.length}::text[]`);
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

export async function updateMemory(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ memory: Memory }> {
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

    const title =
      input.title !== undefined ? input.title : String(prev.title);
    const content =
      input.content !== undefined ? input.content : String(prev.content);
    const tags =
      input.tags !== undefined ? input.tags : ((prev.tags as string[]) ?? []);
    const pinned =
      input.pinned !== undefined ? input.pinned : Boolean(prev.pinned);
    const hash = contentHash(title, content);

    const res = await client.query(
      `
      UPDATE memories SET
        title = $2,
        content = $3,
        tags = $4::text[],
        pinned = $5,
        content_hash = $6,
        updated_at = now()
      WHERE id = $1
      RETURNING *
      `,
      [input.memory_id, title, content, tags, pinned, hash],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "Memory not found", 404);
    }
    await meterWrite(client, auth.workspaceId);
    return { memory: mapMemory(res.rows[0] as Record<string, unknown>) };
  });
}

export async function setMemoryPinned(
  pool: Pool,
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
  pool: Pool,
  auth: AuthContext,
): Promise<{ api_keys: ApiKeySummary[] }> {
  requirePermission(auth, "read");

  return withTenantTx(pool, auth, async (client) => {
    // api_keys has no RLS — always filter by workspace_id inside tenant tx.
    const res = await client.query(
      `
      SELECT
        id, name, key_prefix, permissions, allowed_project_ids,
        allow_user_lessons_read, allow_user_lessons_write,
        created_at, last_used_at, revoked_at, expires_at
      FROM api_keys
      WHERE workspace_id = $1
      ORDER BY created_at DESC
      `,
      [auth.workspaceId],
    );
    await meterRead(client, auth.workspaceId, 0);
    return {
      api_keys: res.rows.map((r) => mapApiKey(r as Record<string, unknown>)),
    };
  });
}

export async function mintApiKey(
  pool: Pool,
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
        id, name, key_prefix, permissions, allowed_project_ids,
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
    await meterWrite(client, auth.workspaceId);
    return {
      api_key: mapApiKey(res.rows[0] as Record<string, unknown>),
      secret,
    };
  });
}

export async function revokeApiKey(
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ api_key: ApiKeySummary }> {
  requirePermission(auth, "write");
  const input: RevokeApiKeyInput = RevokeApiKeyInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      UPDATE api_keys SET
        revoked_at = coalesce(revoked_at, now())
      WHERE id = $1 AND workspace_id = $2
      RETURNING
        id, name, key_prefix, permissions, allowed_project_ids,
        allow_user_lessons_read, allow_user_lessons_write,
        created_at, last_used_at, revoked_at, expires_at
      `,
      [input.api_key_id, auth.workspaceId],
    );
    if (!res.rows[0]) {
      throw new EngramError("not_found", "API key not found", 404);
    }
    await meterWrite(client, auth.workspaceId);
    return { api_key: mapApiKey(res.rows[0] as Record<string, unknown>) };
  });
}

export async function getWorkspace(
  pool: Pool,
  auth: AuthContext,
): Promise<{ workspace: WorkspaceSummary }> {
  requirePermission(auth, "read");

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      SELECT
        id, slug, name, plan, embeddings_mode,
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
  pool: Pool,
  auth: AuthContext,
  rawInput: unknown,
): Promise<{ workspace: WorkspaceSummary }> {
  requirePermission(auth, "write");
  const input: UpdateWorkspaceInput =
    UpdateWorkspaceInputSchema.parse(rawInput);

  return withTenantTx(pool, auth, async (client) => {
    const res = await client.query(
      `
      UPDATE workspaces SET
        embeddings_mode = $2
      WHERE id = $1
      RETURNING
        id, slug, name, plan, embeddings_mode,
        allow_personal_lessons_overlay, external_org_id, created_at
      `,
      [auth.workspaceId, input.embeddings_mode],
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

export type { Workspace };
