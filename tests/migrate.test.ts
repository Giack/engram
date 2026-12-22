import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  applyMigrations,
  ensureAppRole,
  listMigrationFiles,
} from "../scripts/lib/migrate.js";
import { ADMIN_URL } from "./helpers/db.js";

describe("migration runner", () => {
  let client: pg.Client;
  let migrationsDir: string;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: ADMIN_URL });
    await client.connect();

    // Isolated schema so we do not disturb other test files' public schema mid-suite.
    await client.query(`DROP SCHEMA IF EXISTS migrate_test CASCADE`);
    await client.query(`CREATE SCHEMA migrate_test`);
    await client.query(`SET search_path TO migrate_test`);

    migrationsDir = mkdtempSync(join(tmpdir(), "engram-migrate-"));
    writeFileSync(
      join(migrationsDir, "20260101000000_a.sql"),
      `CREATE TABLE IF NOT EXISTS migrate_test.items (
         id int PRIMARY KEY,
         name text NOT NULL
       );`,
    );
    writeFileSync(
      join(migrationsDir, "20260102000000_b.sql"),
      `INSERT INTO migrate_test.items (id, name) VALUES (1, 'first')
       ON CONFLICT (id) DO NOTHING;`,
    );
  }, 30_000);

  afterAll(async () => {
    try {
      await client.query(`DROP SCHEMA IF EXISTS migrate_test CASCADE`);
    } finally {
      await client.end();
      rmSync(migrationsDir, { recursive: true, force: true });
    }
  });

  it("lists migration files in lexicographic order", () => {
    expect(listMigrationFiles(migrationsDir)).toEqual([
      "20260101000000_a.sql",
      "20260102000000_b.sql",
    ]);
  });

  it("applies migrations in order and is idempotent on second run", async () => {
    const logs: string[] = [];
    const first = await applyMigrations({
      client,
      migrationsDir,
      log: (m) => logs.push(m),
    });

    expect(first.applied).toEqual([
      "20260101000000_a.sql",
      "20260102000000_b.sql",
    ]);
    expect(first.skipped).toEqual([]);
    expect(logs.some((l) => l.startsWith("apply "))).toBe(true);

    const { rows: items } = await client.query(
      `SELECT id, name FROM migrate_test.items ORDER BY id`,
    );
    expect(items).toEqual([{ id: 1, name: "first" }]);

    const { rows: tracked } = await client.query(
      `SELECT id FROM migrate_test.schema_migrations ORDER BY id`,
    );
    // schema_migrations was created on search_path migrate_test
    expect(tracked.map((r) => r.id)).toEqual([
      "20260101000000_a.sql",
      "20260102000000_b.sql",
    ]);

    const logs2: string[] = [];
    const second = await applyMigrations({
      client,
      migrationsDir,
      log: (m) => logs2.push(m),
    });

    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      "20260101000000_a.sql",
      "20260102000000_b.sql",
    ]);
    expect(logs2.every((l) => l.startsWith("skip "))).toBe(true);

    const { rows: itemsAfter } = await client.query(
      `SELECT count(*)::int AS n FROM migrate_test.items`,
    );
    expect(itemsAfter[0]?.n).toBe(1);
  });

  it("ensureAppRole creates a non-superuser role safely and is idempotent", async () => {
    const roleName = "engram_app_migrate_test";
    await client.query(`DROP ROLE IF EXISTS ${roleName}`);
    try {
      const first = await ensureAppRole(
        client,
        "p'ass\"with$special",
        () => {},
        roleName,
      );
      expect(first.created).toBe(true);

      const { rows } = await client.query<{
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1`,
        [roleName],
      );
      expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

      const second = await ensureAppRole(
        client,
        "ignored-on-existing",
        () => {},
        roleName,
      );
      expect(second.created).toBe(false);
    } finally {
      await client.query(
        `REVOKE ALL ON DATABASE current_database() FROM ${roleName}`.replace(
          "current_database()",
          (await client.query<{ db: string }>(`SELECT current_database() AS db`))
            .rows[0]!.db,
        ),
      );
      await client.query(`REVOKE ALL ON SCHEMA public FROM ${roleName}`);
      await client.query(`DROP ROLE IF EXISTS ${roleName}`);
    }
  });
});
