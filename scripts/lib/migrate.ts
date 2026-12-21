/**
 * Idempotent SQL migration runner (no Vercel / Neon CLI).
 * Applies db/migrations/*.sql in lexicographic order inside transactions,
 * tracking filenames in schema_migrations.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Client, Pool, PoolClient } from "pg";

export type MigrateClient = Client | Pool | PoolClient;

export interface MigrateOptions {
  client: MigrateClient;
  migrationsDir: string;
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

/**
 * Apply pending migrations. Re-running is a no-op for already-tracked files.
 * Safe when SQL uses IF NOT EXISTS (re-apply after manual schema is still tracked once).
 */
export async function applyMigrations(
  opts: MigrateOptions,
): Promise<MigrateResult> {
  const log = opts.log ?? (() => {});
  const applied: string[] = [];
  const skipped: string[] = [];

  await opts.client.query(SCHEMA_MIGRATIONS_DDL);

  const files = listMigrationFiles(opts.migrationsDir);

  for (const file of files) {
    const { rows } = await opts.client.query<{ exists: number }>(
      `SELECT 1 AS exists FROM schema_migrations WHERE id = $1`,
      [file],
    );
    if (rows.length > 0) {
      log(`skip ${file}`);
      skipped.push(file);
      continue;
    }

    const sql = readFileSync(join(opts.migrationsDir, file), "utf8");
    log(`apply ${file}`);
    await opts.client.query("BEGIN");
    try {
      await opts.client.query(sql);
      await opts.client.query(
        `INSERT INTO schema_migrations (id) VALUES ($1)`,
        [file],
      );
      await opts.client.query("COMMIT");
      applied.push(file);
    } catch (err) {
      await opts.client.query("ROLLBACK");
      throw err;
    }
  }

  return { applied, skipped };
}

/** Default migrations directory relative to repo root (process.cwd()). */
export function defaultMigrationsDir(cwd: string = process.cwd()): string {
  return join(cwd, "db/migrations");
}
