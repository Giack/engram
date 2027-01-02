import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  applyMigrations,
  listMigrationFiles,
  memoryOps,
  withTenantTx,
} from "@engram/core";
import { PgliteDbPool, openLocalStorage } from "@engram-team/cli";

const MIGRATIONS_DIR = resolve(process.cwd(), "db/migrations");

describe("PGLite local storage adapter", () => {
  it("applies all migrations cleanly and is idempotent on re-run", async () => {
    const local = await openLocalStorage({
      inMemory: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      const rerun = await applyMigrations({
        client: local.pool,
        migrationsDir: MIGRATIONS_DIR,
      });
      expect(rerun.applied).toEqual([]);
      expect(rerun.skipped.length).toBeGreaterThanOrEqual(8);
    } finally {
      await local.close();
    }
  });

  it("applies in-memory embedded migrations without reading migrationsDir", async () => {
    const migrations = listMigrationFiles(MIGRATIONS_DIR).map((id) => ({
      id,
      sql: readFileSync(join(MIGRATIONS_DIR, id), "utf8"),
    }));
    const pool = new PgliteDbPool({ dataDir: "memory://" });
    try {
      const first = await applyMigrations({
        client: pool,
        migrations,
      });
      expect(first.applied.length).toBe(migrations.length);
      expect(first.skipped).toEqual([]);

      const second = await applyMigrations({
        client: pool,
        migrations,
      });
      expect(second.applied).toEqual([]);
      expect(second.skipped.length).toBe(migrations.length);
    } finally {
      await pool.end();
    }
  });

  it("serializes concurrent withTenantTx calls safely via mutex", async () => {
    const local = await openLocalStorage({
      inMemory: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      await memoryOps.projectUpsert(local.pool, local.auth, {
        slug: "mutex-app",
        name: "Mutex App",
      });

      const writes = Array.from({ length: 8 }, (_, idx) =>
        memoryOps.upsertContext(local.pool, local.auth, {
          project_slug: "mutex-app",
          key: `notes/item-${idx}`,
          title: `Note number ${idx}`,
          content: `Concurrent write payload ${idx}`,
          tags: ["concurrency"],
          source_agent: "vitest",
        }),
      );
      const results = await Promise.all(writes);
      expect(results).toHaveLength(8);
      expect(results.every((r) => r.created)).toBe(true);

      const countRes = await withTenantTx(local.pool, local.auth, (client) =>
        client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM memories WHERE scope = 'project'`,
        ),
      );
      expect(countRes.rows[0]?.n).toBe(8);
    } finally {
      await local.close();
    }
  });

  it("supports full memoryOps lifecycle on embedded PGLite", async () => {
    const local = await openLocalStorage({
      inMemory: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      const proj = await memoryOps.projectUpsert(local.pool, local.auth, {
        slug: "demo-app",
        name: "Demo App",
      });
      expect(proj.project.slug).toBe("demo-app");

      // Create context
      const c1 = await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "demo-app",
        key: "status/current",
        title: "Current Status",
        content: "Migrating API layer to Postgres RLS and PGLite local mode.",
        tags: ["status", "db"],
        source_agent: "claude-code",
      });
      expect(c1.created).toBe(true);

      // Update context with optimistic concurrency
      const c2 = await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "demo-app",
        key: "status/current",
        title: "Current Status",
        content: "RLS and PGLite local mode shipped.",
        tags: ["status", "db"],
        source_agent: "claude-code",
        expected_version: 0,
      });
      expect(c2.revised).toBe(true);

      // Stale expected_version returns 409 conflict
      await expect(
        memoryOps.upsertContext(local.pool, local.auth, {
          project_slug: "demo-app",
          key: "status/current",
          title: "Current Status",
          content: "Should fail due to stale version.",
          tags: ["status"],
          source_agent: "cursor",
          expected_version: 0,
        }),
      ).rejects.toMatchObject({ status: 409 });

      // Secret guardrail blocks credentials (assembled dynamically to satisfy push protection)
      const fakeStripeKey = ["sk_live_", "1234567890abcdefghijklmnop"].join("");
      await expect(
        memoryOps.saveLesson(local.pool, local.auth, {
          scope: "workspace",
          title: "Leaked key test",
          content: `Use key ${fakeStripeKey} in prod`,
          tags: ["security"],
          source_agent: "claude-code",
        }),
      ).rejects.toMatchObject({ code: "secret_detected" });

      // Save lesson + dedupe
      const l1 = await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "workspace",
        title: "Run migrations via exec on PGLite",
        content: "PGLite query() handles one statement; use exec() for SQL files.",
        tags: ["db", "pglite"],
        source_agent: "claude-code",
        pinned: true,
      });
      expect(l1.deduped).toBe(false);

      const l1Dup = await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "workspace",
        title: "Run migrations via exec on PGLite",
        content: "PGLite query() handles one statement; use exec() for SQL files.",
        tags: ["db", "pglite"],
        source_agent: "claude-code",
      });
      expect(l1Dup.deduped).toBe(true);

      // Supersede lesson
      const l2 = await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "workspace",
        title: "Use DbPool exec() for multi-statement SQL",
        content: "Driver-agnostic DbPool.exec() handles multi-statement migrations safely.",
        tags: ["db", "pglite"],
        source_agent: "cursor",
        supersedes_id: l1.memory.id,
        pinned: true,
      });
      expect(l2.deduped).toBe(false);

      // Expired context excluded by default
      await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "demo-app",
        key: "sprint/old",
        title: "Old sprint note",
        content: "Expired temporary sprint token note.",
        tags: ["sprint"],
        source_agent: "claude-code",
        expires_at: "2020-01-01T00:00:00.000Z",
      });

      // Brief (compact)
      const brief = await memoryOps.getBrief(local.pool, local.auth, {
        project_slug: "demo-app",
        detail: "compact",
      });
      expect(brief.items.some((i) => i.logical_key === "status/current")).toBe(true);
      expect(brief.items.some((i) => i.logical_key === "sprint/old")).toBe(false);

      // Search excludes superseded and expired by default
      const searchActive = await memoryOps.search(local.pool, local.auth, {
        query: "migrations",
        project_slug: "demo-app",
      });
      expect(searchActive.hits.some((r) => r.id === l2.memory.id)).toBe(true);
      expect(searchActive.hits.some((r) => r.id === l1.memory.id)).toBe(false);

      const searchWithSuperseded = await memoryOps.search(local.pool, local.auth, {
        query: "migrations",
        project_slug: "demo-app",
        include_superseded: true,
      });
      expect(searchWithSuperseded.hits.some((r) => r.id === l1.memory.id)).toBe(true);

      // Get by UUID
      const fetched = await memoryOps.get(local.pool, local.auth, {
        ids: [c1.memory.id, l2.memory.id],
      });
      expect(fetched.memories).toHaveLength(2);

      // Archive
      const archived = await memoryOps.archive(local.pool, local.auth, {
        memory_id: l2.memory.id,
      });
      expect(archived.memory.status).toBe("archived");
    } finally {
      await local.close();
    }
  });
});
