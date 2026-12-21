import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { authenticateBearer, memoryOps } from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

describe("project soft-archive (archived_at)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let archivedSlug: string;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    archivedSlug = "archived-app";
    await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name, archived_at)
       VALUES ($1, $2, 'Archived App', now())`,
      [seed.wsPersonal.id, archivedSlug],
    );
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("project_list hides archived_at IS NOT NULL by default", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    const { projects } = await memoryOps.projectList(appPool, auth);
    expect(projects.map((p) => p.slug)).toEqual(["ws_personal"]);
    expect(projects.every((p) => p.archived_at === null)).toBe(true);
  });

  it("project_list includes archived when include_archived: true", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    const { projects } = await memoryOps.projectList(appPool, auth, {
      include_archived: true,
    });
    expect(projects.map((p) => p.slug)).toEqual([
      archivedSlug,
      "ws_personal",
    ]);
    const archived = projects.find((p) => p.slug === archivedSlug);
    expect(archived?.archived_at).toBeInstanceOf(Date);
  });
});
