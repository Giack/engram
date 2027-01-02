/**
 * Idempotent SQL migration runner (driver-agnostic).
 * Applies db/migrations/*.sql in lexicographic order inside transactions,
 * tracking filenames in schema_migrations.
 *
 * Works with `pg.Client`, `pg.Pool`, `pg.PoolClient`, and embedded `PgliteDbPool`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DbClient, DbPool, DbQueryable } from "./db.js";

export type MigrateClient = DbQueryable | DbPool | DbClient;

export interface MigrationEntry {
  id: string;
  sql: string;
}

export interface MigrateOptions {
  client: MigrateClient;
  migrationsDir?: string;
  /** Optional in-memory migrations (used by Node SEA standalone executable). */
  migrations?: MigrationEntry[];
  log?: (message: string) => void;
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)
`;

/** List *.sql filenames in lexicographic order. */
export function listMigrationFiles(migrationsDir: string): string[] {
  return readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

function isDbPool(client: MigrateClient): client is DbPool {
  if (typeof (client as DbPool).connect !== "function") return false;
  if (typeof (client as DbClient).release === "function") return false;
  // Already-connected pg.Client instances also expose connect(); exclude them
  // so applyMigrations does not call client.connect() a second time.
  const maybePgClient = client as {
    _connected?: boolean;
    _connecting?: boolean;
  };
  if (
    typeof maybePgClient._connected === "boolean" ||
    typeof maybePgClient._connecting === "boolean"
  ) {
    return false;
  }
  return true;
}

async function runExecOrQuery(client: DbQueryable, sql: string): Promise<void> {
  if (typeof client.exec === "function") {
    await client.exec(sql);
  } else {
    await client.query(sql);
  }
}

/**
 * Apply pending migrations. Re-running is a no-op for already-tracked files.
 * Safe when SQL uses IF NOT EXISTS (re-apply after manual schema is still tracked once).
 *
 * When given a `DbPool`, each migration runs on a single acquired `DbClient`
 * so `BEGIN` / SQL / `INSERT` / `COMMIT` always share one connection (required
 * for both pooled `pg.Pool` and mutex-serialized embedded `PgliteDbPool`).
 */
export async function applyMigrations(
  opts: MigrateOptions,
): Promise<MigrateResult> {
  const log = opts.log ?? (() => {});
  const applied: string[] = [];
  const skipped: string[] = [];

  await opts.client.query(SCHEMA_MIGRATIONS_DDL);

  const entries: MigrationEntry[] = opts.migrations
    ? [...opts.migrations].sort((a, b) => a.id.localeCompare(b.id))
    : (() => {
        if (!opts.migrationsDir) {
          throw new Error(
            "applyMigrations requires either migrationsDir or migrations",
          );
        }
        return listMigrationFiles(opts.migrationsDir).map((file) => ({
          id: file,
          sql: readFileSync(join(opts.migrationsDir!, file), "utf8"),
        }));
      })();

  for (const entry of entries) {
    const file = entry.id;
    const { rows } = await opts.client.query<{ exists: number }>(
      `SELECT 1 AS exists FROM schema_migrations WHERE id = $1`,
      [file],
    );
    if (rows.length > 0) {
      log(`skip ${file}`);
      skipped.push(file);
      continue;
    }

    const sql = entry.sql;
    log(`apply ${file}`);

    if (isDbPool(opts.client)) {
      const conn = await opts.client.connect();
      try {
        await conn.query("BEGIN");
        try {
          await runExecOrQuery(conn, sql);
          await conn.query(
            `INSERT INTO schema_migrations (id) VALUES ($1)`,
            [file],
          );
          await conn.query("COMMIT");
          applied.push(file);
        } catch (err) {
          try {
            await conn.query("ROLLBACK");
          } catch {
            // ignore rollback error
          }
          throw err;
        }
      } finally {
        conn.release();
      }
    } else {
      await opts.client.query("BEGIN");
      try {
        await runExecOrQuery(opts.client, sql);
        await opts.client.query(
          `INSERT INTO schema_migrations (id) VALUES ($1)`,
          [file],
        );
        await opts.client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        try {
          await opts.client.query("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    }
  }

  return { applied, skipped };
}

/**
 * Ensure the non-superuser `engram_app` RLS role exists and can connect to the
 * current database. Safe to call repeatedly (only creates role when absent).
 */
export async function ensureAppRole(
  client: MigrateClient,
  password: string,
  log: (message: string) => void = () => {},
  roleName = "engram_app",
): Promise<{ created: boolean }> {
  if (!password) {
    throw new Error("ENGRAM_APP_PASSWORD must be non-empty");
  }
  const existing = await client.query<{ exists: number }>(
    `SELECT 1 AS exists FROM pg_roles WHERE rolname = $1`,
    [roleName],
  );
  let created = false;
  if (existing.rows.length === 0) {
    const { rows } = await client.query<{ ddl: string }>(
      `SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS', $1::text, $2::text) AS ddl`,
      [roleName, password],
    );
    await client.query(rows[0]!.ddl);
    log(`created role ${roleName}`);
    created = true;
  } else {
    log(`role ${roleName} already exists`);
  }

  const grantDb = await client.query<{ ddl: string }>(
    `SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), $1::text) AS ddl`,
    [roleName],
  );
  await client.query(grantDb.rows[0]!.ddl);

  const grantSchema = await client.query<{ ddl: string }>(
    `SELECT format('GRANT USAGE ON SCHEMA public TO %I', $1::text) AS ddl`,
    [roleName],
  );
  await client.query(grantSchema.rows[0]!.ddl);

  return { created };
}

/** Default migrations directory relative to repo root (process.cwd()). */
export function defaultMigrationsDir(cwd: string = process.cwd()): string {
  return join(cwd, "db/migrations");
}
