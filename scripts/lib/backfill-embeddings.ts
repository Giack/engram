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
}

export interface BackfillCliArgs {
  dryRun: boolean;
  workspaceSlug?: string;
  batchSize: number;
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

/**
 * Backfill one workspace: cursor-paginate active memories missing or stale
 * relative to provider.model, embed in batches, update model metadata.
 */
export async function backfillWorkspaceEmbeddings(
  pool: Pool,
  workspaceId: string,
  opts: BackfillOptions,
): Promise<Omit<BackfillSummary, "workspaces">> {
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

    const texts = rows.map((r) => `${r.title}\n${r.content}`);
    let vectors: number[][];
    try {
      vectors = await embedWithRetry(opts.provider, texts, {
        maxRetries: opts.maxRetries,
        sleepMs: opts.sleepMs,
      });
    } catch (err) {
      failed += rows.length;
      log(`embed batch failed workspace=${workspaceId}: ${String(err)}`);
      continue;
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
  }

  return { scanned, updated, skipped, failed };
}

/** Run backfill across eligible workspaces. */
export async function runBackfill(
  pool: Pool,
  opts: BackfillOptions,
): Promise<BackfillSummary> {
  const log = opts.log ?? console.log;

  if (!(await hasEmbeddingInfrastructure(pool))) {
    log("embedding column unavailable; nothing to backfill");
    return { workspaces: 0, scanned: 0, updated: 0, skipped: 0, failed: 0 };
  }

  const workspaces = await listTargetWorkspaces(pool, opts.workspaceSlug);
  const summary: BackfillSummary = {
    workspaces: workspaces.length,
    scanned: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
  };

  for (const ws of workspaces) {
    log(`workspace ${ws.slug} (${ws.id})`);
    const part = await backfillWorkspaceEmbeddings(pool, ws.id, opts);
    summary.scanned += part.scanned;
    summary.updated += part.updated;
    summary.skipped += part.skipped;
    summary.failed += part.failed;
  }

  log(
    `summary workspaces=${summary.workspaces} scanned=${summary.scanned} updated=${summary.updated} skipped=${summary.skipped} failed=${summary.failed}`,
  );
  return summary;
}
