import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyMigrations,
  type AuthContext,
  type DbPool,
} from "@engram/core";
import { PgliteDbPool } from "./pglite.js";
import { loadSeaMigrations } from "./sea.js";

function moduleDir(): string {
  try {
    if (import.meta.url) {
      return dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // fallback for bundled CJS / SEA runtimes
  }
  return dirname(process.execPath);
}

export const LOCAL_USER_EMAIL = "local@engram.local";
export const LOCAL_WORKSPACE_SLUG = "local";
export const LOCAL_WORKSPACE_NAME = "Local Workspace";

export interface LocalStorageOptions {
  /** Override persistent PGLite directory (default: ENGRAM_DATA_DIR or ~/.engram/pgdata). */
  dataDir?: string;
  /** Use ephemeral in-memory PGLite (tests). */
  inMemory?: boolean;
  /** Override SQL migrations directory. */
  migrationsDir?: string;
  /** Optional logger (must write to stderr when running stdio MCP!). */
  log?: (message: string) => void;
}

export interface LocalStorageHandle {
  pool: DbPool;
  auth: AuthContext;
  dataDir: string;
  close: () => Promise<void>;
}

export function defaultDataDir(): string {
  const fromEnv = process.env["ENGRAM_DATA_DIR"]?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(homedir(), ".engram", "pgdata");
}

export function defaultCliMigrationsDir(): string {
  const here = moduleDir();
  const candidates = [
    resolve(here, "../migrations"), // bundled packages/cli/dist/bin.js -> packages/cli/migrations
    resolve(here, "../../migrations"), // packages/cli/src/storage -> packages/cli/migrations
    resolve(here, "../../../migrations"), // fallback if nested deeper
    resolve(here, "../../../../db/migrations"), // monorepo dev fallback
    resolve(process.cwd(), "db/migrations"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

export function defaultCliSkillsRoot(): string {
  const fromEnv = process.env["SKILLS_DIR"]?.trim();
  if (fromEnv) return resolve(fromEnv);

  const here = moduleDir();
  const candidates = [
    resolve(here, "../skills"), // bundled packages/cli/dist/bin.js -> packages/cli/skills
    resolve(here, "../../skills"), // packages/cli/src/storage -> packages/cli/skills
    resolve(here, "../../../../skills"), // monorepo dev fallback
    resolve(process.cwd(), "skills"),
  ];
  for (const c of candidates) {
    if (existsSync(join(c, "shared-memory", "SKILL.md"))) return c;
  }
  return candidates[0]!;
}

async function bootstrapLocalTenant(pool: DbPool): Promise<AuthContext> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const userRes = await client.query<{ id: string }>(
      `
      INSERT INTO users (email)
      VALUES ($1)
      ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
      RETURNING id
      `,
      [LOCAL_USER_EMAIL],
    );
    const userId = userRes.rows[0]!.id;

    const wsRes = await client.query<{ id: string; slug: string }>(
      `
      INSERT INTO workspaces (slug, name, plan, allow_personal_lessons_overlay, embeddings_mode, secret_scan_mode)
      VALUES ($1, $2, 'free', true, 'none', 'block')
      ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
      RETURNING id, slug
      `,
      [LOCAL_WORKSPACE_SLUG, LOCAL_WORKSPACE_NAME],
    );
    const workspaceId = wsRes.rows[0]!.id;
    const workspaceSlug = wsRes.rows[0]!.slug;

    await client.query(
      `
      INSERT INTO workspace_members (workspace_id, user_id, role)
      VALUES ($1, $2, 'owner')
      ON CONFLICT (workspace_id, user_id) DO NOTHING
      `,
      [workspaceId, userId],
    );

    await client.query("COMMIT");

    return {
      apiKeyId: null,
      workspaceId,
      workspaceSlug,
      userId,
      role: "owner",
      permissions: ["read", "write"],
      allowedProjectIds: null,
      allowUserLessonsRead: true,
      allowUserLessonsWrite: true,
      keyPrefix: "local",
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Open the local embedded PGLite database, apply idempotent SQL migrations,
 * and bootstrap the default local owner workspace.
 */
export async function openLocalStorage(
  opts: LocalStorageOptions = {},
): Promise<LocalStorageHandle> {
  const dataDir = opts.inMemory
    ? "memory://"
    : resolve(opts.dataDir ?? defaultDataDir());

  if (!opts.inMemory) {
    mkdirSync(dataDir, { recursive: true });
  }

  const seaMigrations = !opts.migrationsDir ? loadSeaMigrations() : null;
  const migrationsDir =
    !seaMigrations ? (opts.migrationsDir ?? defaultCliMigrationsDir()) : undefined;
  const pool = new PgliteDbPool({ dataDir });
  try {
    await applyMigrations({
      client: pool,
      ...(seaMigrations ? { migrations: seaMigrations } : { migrationsDir }),
      log: opts.log,
    });
    const auth = await bootstrapLocalTenant(pool);
    return {
      pool,
      auth,
      dataDir,
      close: () => pool.end(),
    };
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
}
