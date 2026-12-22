import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import type { Pool } from "pg";
import { authenticateBearer, withTenantTx } from "@engram/core";
import {
  applyImport,
  planImport,
  validateImportPlan,
} from "../scripts/lib/context-import.js";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

const FIXTURE = join(process.cwd(), "tests/fixtures/markdown-context");

describe("import-context Phase 2 integration (real Postgres)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("imports a Markdown context-shaped tree twice with zero duplicates", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalWithUserWrite}`,
    );

    const plan = planImport(FIXTURE);
    expect(validateImportPlan(plan)).toEqual([]);
    expect(plan.projects.map((p) => p.slug).sort()).toEqual([
      "big-project",
      "demo-app",
    ]);

    const first = await applyImport(appPool, auth, plan);
    expect(first.projectsEnsured.sort()).toEqual(["big-project", "demo-app"]);
    expect(first.context.every((c) => c.created)).toBe(true);
    expect(first.workspaceLessons.every((l) => !l.deduped)).toBe(true);
    expect(first.userLessons.every((l) => !l.deduped)).toBe(true);

    const countsAfterFirst = await withTenantTx(appPool, auth, async (client) => {
      const projects = await client.query(
        `SELECT slug FROM projects WHERE workspace_id = $1 ORDER BY slug`,
        [auth.workspaceId],
      );
      const projectMemories = await client.query(
        `SELECT count(*)::int AS n FROM memories
         WHERE scope = 'project' AND workspace_id = $1 AND status = 'active'
           AND source_agent = 'import-context'`,
        [auth.workspaceId],
      );
      const workspaceLessons = await client.query(
        `SELECT count(*)::int AS n FROM memories
         WHERE scope = 'workspace' AND workspace_id = $1 AND status = 'active'
           AND source_agent = 'import-context'`,
        [auth.workspaceId],
      );
      const userLessons = await client.query(
        `SELECT count(*)::int AS n FROM memories
         WHERE scope = 'user' AND owner_user_id = $1 AND status = 'active'
           AND source_agent = 'import-context'`,
        [auth.userId],
      );
      const demoKeys = await client.query(
        `SELECT m.logical_key FROM memories m
         JOIN projects p ON p.id = m.project_id
         WHERE p.slug = 'demo-app' AND m.status = 'active'
           AND m.source_agent = 'import-context'
         ORDER BY m.logical_key`,
        [],
      );
      return {
        projectSlugs: projects.rows.map((r) => r.slug as string),
        projectMemories: projectMemories.rows[0].n as number,
        workspaceLessons: workspaceLessons.rows[0].n as number,
        userLessons: userLessons.rows[0].n as number,
        demoKeys: demoKeys.rows.map((r) => r.logical_key as string),
      };
    });

    expect(countsAfterFirst.projectSlugs).toEqual(
      expect.arrayContaining(["big-project", "demo-app", "ws_personal"]),
    );
    expect(countsAfterFirst.projectMemories).toBe(plan.projectContexts.length);
    expect(countsAfterFirst.workspaceLessons).toBe(plan.workspaceLessons.length);
    expect(countsAfterFirst.userLessons).toBe(plan.userLessons.length);
    expect(countsAfterFirst.demoKeys).toEqual(
      expect.arrayContaining([
        "status/current",
        "decisions/log",
        "next-steps",
        "links",
        "arch/overview",
        "notes/note-libere",
        "docs/spec-v1/obiettivo",
      ]),
    );

    const second = await applyImport(appPool, auth, plan);
    expect(second.context.every((c) => !c.created && !c.revised)).toBe(true);
    expect(second.workspaceLessons.every((l) => l.deduped)).toBe(true);
    expect(second.userLessons.every((l) => l.deduped)).toBe(true);

    const countsAfterSecond = await withTenantTx(appPool, auth, async (client) => {
      const projectMemories = await client.query(
        `SELECT count(*)::int AS n FROM memories
         WHERE scope = 'project' AND workspace_id = $1 AND status = 'active'
           AND source_agent = 'import-context'`,
        [auth.workspaceId],
      );
      const workspaceLessons = await client.query(
        `SELECT count(*)::int AS n FROM memories
         WHERE scope = 'workspace' AND workspace_id = $1 AND status = 'active'
           AND source_agent = 'import-context'`,
        [auth.workspaceId],
      );
      const userLessons = await client.query(
        `SELECT count(*)::int AS n FROM memories
         WHERE scope = 'user' AND owner_user_id = $1 AND status = 'active'
           AND source_agent = 'import-context'`,
        [auth.userId],
      );
      const revisions = await client.query(
        `SELECT count(*)::int AS n FROM memory_revisions r
         JOIN memories m ON m.id = r.memory_id
         WHERE m.source_agent = 'import-context'`,
      );
      return {
        projectMemories: projectMemories.rows[0].n as number,
        workspaceLessons: workspaceLessons.rows[0].n as number,
        userLessons: userLessons.rows[0].n as number,
        revisions: revisions.rows[0].n as number,
      };
    });

    expect(countsAfterSecond).toEqual({
      projectMemories: countsAfterFirst.projectMemories,
      workspaceLessons: countsAfterFirst.workspaceLessons,
      userLessons: countsAfterFirst.userLessons,
      revisions: 0,
    });
  });
});
