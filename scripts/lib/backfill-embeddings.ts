/**
 * Idempotent embedding backfill helpers (AI Gateway / OpenAI-compatible).
 * Extracted for integration tests against real Postgres.
 */
import type { Pool, PoolClient } from "pg";
import {
  toVectorLiteral,
  type EmbeddingProvider,
} from "../../packages/core/src/embeddings.js";

export const DEFAULT_BACKFILL_BATCH_SIZE = 64;
export const MAX_BACKFILL_BATCH_SIZE = 128;
export const DEFAULT_EMBED_RETRIES = 3;

export interface BackfillOptions {
  provider: EmbeddingProvider;
  /** Limit to a single workspace slug. */
  workspaceSlug?: string;
  batchSize?: number;
  dryRun?: boolean;
  /** Max retries for transient embed failures (429 / 5xx / network). */
  maxRetries?: number;
  /** Optional sleep override for tests. */
  sleepMs?: (ms: number) => Promise<void>;
  /** Optional logger (defaults to console.log). */
  log?: (message: string) => void;
}

export interface BackfillSummary {
  workspaces: number;
  scanned: number;
  updated: number;
  skipped: number;
  failed: number;
  userLessonsScanned: number;
  userLessonsUpdated: number;
  userLessonsSkipped: number;
  userLessonsFailed: number;
}

export interface BackfillCliArgs {
  dryRun: boolean;
  workspaceSlug?: string;
  batchSize: number;
}

/**
 * Prefer DATABASE_URL (admin / BYPASSRLS / superuser).
 * `memories` has FORCE ROW LEVEL SECURITY; without tenant GUCs the app role
 * (`DATABASE_APP_URL`) cannot see cross-workspace or scope=user rows.
 */
export function resolveBackfillDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const admin = env["DATABASE_URL"]?.trim();
  if (admin) return admin;
  const app = env["DATABASE_APP_URL"]?.trim();
  if (app) return app;
  return undefined;
}

export function clampBatchSize(n: number): number {
  if (!Number.isFinite(n) || n < 1) return DEFAULT_BACKFILL_BATCH_SIZE;
  return Math.min(Math.floor(n), MAX_BACKFILL_BATCH_SIZE);
}

export function parseBackfillArgs(argv: string[]): BackfillCliArgs {
  let dryRun = false;
  let workspaceSlug: string | undefined;
  let batchSize = DEFAULT_BACKFILL_BATCH_SIZE;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--workspace") {
      const next = argv[++i];
      if (!next) throw new Error("--workspace requires a slug");
      workspaceSlug = next;
      continue;
    }
    if (arg.startsWith("--workspace=")) {
      workspaceSlug = arg.slice("--workspace=".length);
      continue;
    }
    if (arg === "--batch-size") {
      const next = argv[++i];
      if (!next) throw new Error("--batch-size requires a number");
      batchSize = clampBatchSize(Number(next));
      continue;
    }
    if (arg.startsWith("--batch-size=")) {
      batchSize = clampBatchSize(Number(arg.slice("--batch-size=".length)));
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }

  return { dryRun, workspaceSlug, batchSize };
}

export async function hasEmbeddingInfrastructure(
  client: Pool | PoolClient,
): Promise<boolean> {
  const res = await client.query<{ ok: boolean }>(
    `
    SELECT (
      to_regtype('halfvec') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'memories'
          AND column_name = 'embedding'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'memories'
          AND column_name = 'embedding_model'
      )
    ) AS ok
    `,
  );
  return Boolean(res.rows[0]?.ok);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientEmbedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const message = String((err as { message?: unknown }).message ?? err);
  if (/HTTP 429\b/.test(message)) return true;
  if (/HTTP 5\d\d\b/.test(message)) return true;
  if (/aborted|AbortError|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(message)) {
    return true;
  }
  return false;
}

export async function embedWithRetry(
  provider: EmbeddingProvider,
  texts: string[],
  opts: {
    maxRetries?: number;
    sleepMs?: (ms: number) => Promise<void>;
  } = {},
): Promise<number[][]> {
  const maxRetries = opts.maxRetries ?? DEFAULT_EMBED_RETRIES;
  const sleepMs = opts.sleepMs ?? defaultSleep;
  let attempt = 0;
  for (;;) {
    try {
      return await provider.embed(texts);
    } catch (err) {
      if (!isTransientEmbedError(err) || attempt >= maxRetries) throw err;
      const delay = 250 * 2 ** attempt;
      attempt += 1;
      await sleepMs(delay);
    }
  }
}

interface WorkspaceRow {
  id: string;
  slug: string;
}

interface MemoryRow {
  id: string;
  title: string;
  content: string;
}

type BatchCounters = {
  scanned: number;
  updated: number;
  skipped: number;
  failed: number;
};

async function listTargetWorkspaces(
  client: Pool | PoolClient,
  workspaceSlug?: string,
): Promise<WorkspaceRow[]> {
  if (workspaceSlug) {
    const res = await client.query<WorkspaceRow>(
      `
      SELECT id, slug FROM workspaces
      WHERE slug = $1 AND embeddings_mode <> 'none'
      `,
      [workspaceSlug],
    );
    return res.rows;
  }
  const res = await client.query<WorkspaceRow>(
    `
    SELECT id, slug FROM workspaces
    WHERE embeddings_mode <> 'none'
    ORDER BY slug ASC
    `,
  );
  return res.rows;
}

async function applyEmbeddingBatch(
  pool: Pool,
  rows: MemoryRow[],
  opts: BackfillOptions,
  label: string,
): Promise<Omit<BatchCounters, "scanned">> {
  const targetModel = opts.provider.model;
  const log = opts.log ?? (() => {});

  let updated = 0;
  let skipped = 0;
  let failed = 0;

  const texts = rows.map((r) => `${r.title}\n${r.content}`);
  let vectors: number[][];
  try {
    vectors = await embedWithRetry(opts.provider, texts, {
      maxRetries: opts.maxRetries,
      sleepMs: opts.sleepMs,
    });
  } catch (err) {
    log(`embed batch failed ${label}: ${String(err)}`);
    return { updated: 0, skipped: 0, failed: rows.length };
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const vec = vectors[i];
    if (!vec) {
      failed += 1;
      continue;
    }
    try {
      const res = await pool.query(
        `
        UPDATE memories SET
          embedding = $2::halfvec(1536),
          embedding_model = $3,
          embedding_updated_at = now()
        WHERE id = $1
          AND status = 'active'
          AND (embedding IS NULL OR embedding_model IS DISTINCT FROM $3)
        `,
        [row.id, toVectorLiteral(vec), targetModel],
      );
      if ((res.rowCount ?? 0) > 0) {
        updated += 1;
      } else {
        skipped += 1;
      }
    } catch (err) {
      failed += 1;
      log(`update failed id=${row.id}: ${String(err)}`);
    }
  }

  return { updated, skipped, failed };
}

/**
 * Backfill one workspace: cursor-paginate active memories missing or stale
 * relative to provider.model, embed in batches, update model metadata.
 */
export async function backfillWorkspaceEmbeddings(
  pool: Pool,
  workspaceId: string,
  opts: BackfillOptions,
): Promise<BatchCounters> {
  const batchSize = clampBatchSize(
    opts.batchSize ?? DEFAULT_BACKFILL_BATCH_SIZE,
  );
  const dryRun = Boolean(opts.dryRun);
  const targetModel = opts.provider.model;
  const log = opts.log ?? (() => {});

  let scanned = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let cursor = "00000000-0000-0000-0000-000000000000";

  for (;;) {
    const { rows } = await pool.query<MemoryRow>(
      `
      SELECT id, title, content
      FROM memories
      WHERE workspace_id = $1
        AND status = 'active'
        AND id > $2::uuid
        AND (embedding IS NULL OR embedding_model IS DISTINCT FROM $3)
      ORDER BY id ASC
      LIMIT $4
      `,
      [workspaceId, cursor, targetModel, batchSize],
    );

    if (rows.length === 0) break;

    scanned += rows.length;
    cursor = rows[rows.length - 1]!.id;

    if (dryRun) {
      skipped += rows.length;
      log(
        `dry-run workspace=${workspaceId} would update ${rows.length} (cursor=${cursor})`,
      );
      continue;
    }

    const part = await applyEmbeddingBatch(
      pool,
      rows,
      opts,
      `workspace=${workspaceId}`,
    );
    updated += part.updated;
    skipped += part.skipped;
    failed += part.failed;
  }

  return { scanned, updated, skipped, failed };
}

/**
 * Backfill active scope=user lessons (workspace_id IS NULL) whose owner is a
 * member of at least one workspace with embeddings_mode <> 'none'.
 */
export async function backfillUserLessonEmbeddings(
  pool: Pool,
  opts: BackfillOptions,
): Promise<BatchCounters> {
  const batchSize = clampBatchSize(
    opts.batchSize ?? DEFAULT_BACKFILL_BATCH_SIZE,
  );
  const dryRun = Boolean(opts.dryRun);
  const targetModel = opts.provider.model;
  const log = opts.log ?? (() => {});

  let scanned = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let cursor = "00000000-0000-0000-0000-000000000000";

  for (;;) {
    const { rows } = await pool.query<MemoryRow>(
      `
      SELECT m.id, m.title, m.content
      FROM memories m
      WHERE m.scope = 'user'
        AND m.workspace_id IS NULL
        AND m.status = 'active'
        AND m.id > $1::uuid
        AND (m.embedding IS NULL OR m.embedding_model IS DISTINCT FROM $2)
        AND EXISTS (
          SELECT 1
          FROM workspace_members wm
          JOIN workspaces w ON w.id = wm.workspace_id
          WHERE wm.user_id = m.owner_user_id
            AND w.embeddings_mode <> 'none'
        )
      ORDER BY m.id ASC
      LIMIT $3
      `,
      [cursor, targetModel, batchSize],
    );

    if (rows.length === 0) break;

    scanned += rows.length;
    cursor = rows[rows.length - 1]!.id;

    if (dryRun) {
      skipped += rows.length;
      log(
        `dry-run user-lessons would update ${rows.length} (cursor=${cursor})`,
      );
      continue;
    }

    const part = await applyEmbeddingBatch(pool, rows, opts, "user-lessons");
    updated += part.updated;
    skipped += part.skipped;
    failed += part.failed;
  }

  return { scanned, updated, skipped, failed };
}

function emptySummary(): BackfillSummary {
  return {
    workspaces: 0,
    scanned: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    userLessonsScanned: 0,
    userLessonsUpdated: 0,
    userLessonsSkipped: 0,
    userLessonsFailed: 0,
  };
}

/** Run backfill across eligible workspaces (and user lessons when unscoped). */
export async function runBackfill(
  pool: Pool,
  opts: BackfillOptions,
): Promise<BackfillSummary> {
  const log = opts.log ?? console.log;

  if (!(await hasEmbeddingInfrastructure(pool))) {
    log("embedding column unavailable; nothing to backfill");
    return emptySummary();
  }

  const workspaces = await listTargetWorkspaces(pool, opts.workspaceSlug);
  const summary = emptySummary();
  summary.workspaces = workspaces.length;

  for (const ws of workspaces) {
    log(`workspace ${ws.slug} (${ws.id})`);
    const part = await backfillWorkspaceEmbeddings(pool, ws.id, opts);
    summary.scanned += part.scanned;
    summary.updated += part.updated;
    summary.skipped += part.skipped;
    summary.failed += part.failed;
  }

  if (!opts.workspaceSlug) {
    const userPart = await backfillUserLessonEmbeddings(pool, opts);
    summary.userLessonsScanned = userPart.scanned;
    summary.userLessonsUpdated = userPart.updated;
    summary.userLessonsSkipped = userPart.skipped;
    summary.userLessonsFailed = userPart.failed;
    summary.scanned += userPart.scanned;
    summary.updated += userPart.updated;
    summary.skipped += userPart.skipped;
    summary.failed += userPart.failed;
    log(
      `user-lessons scanned=${userPart.scanned} updated=${userPart.updated} skipped=${userPart.skipped} failed=${userPart.failed}`,
    );
  } else {
    log("user-lessons skipped (--workspace filter)");
  }

  log(
    `summary workspaces=${summary.workspaces} scanned=${summary.scanned} updated=${summary.updated} skipped=${summary.skipped} failed=${summary.failed}`,
  );
  return summary;
}
