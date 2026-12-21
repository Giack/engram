import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  EngramError,
  authenticateBearer,
  memoryOps,
  sha256Hex,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  mintApiKeyRaw,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

describe("project_list / project_upsert", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let readOnlyKey: string;
  let scopedKey: string;
  let emptyAllowlistKey: string;
  let projectAId: string;
  let projectBId: string;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    // Use kebab slugs so project_upsert input validation accepts them.
    const projectA = await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name, repo_url, default_tags)
       VALUES ($1, 'allowed-app', 'Allowed App', 'https://github.com/example/allowed', '{core}')
       RETURNING id`,
      [seed.wsPersonal.id],
    );
    projectAId = projectA.rows[0].id as string;

    const projectB = await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name, repo_url, default_tags)
       VALUES ($1, 'other-app', 'Other App', 'https://github.com/example/other', '{misc}')
       RETURNING id`,
      [seed.wsPersonal.id],
    );
    projectBId = projectB.rows[0].id as string;

    readOnlyKey = mintApiKeyRaw("eng_ro");
    scopedKey = mintApiKeyRaw("eng_scoped");
    emptyAllowlistKey = mintApiKeyRaw("eng_empty");

    await adminPool.query(
      `INSERT INTO api_keys (
         workspace_id, user_id, name, key_prefix, key_hash, permissions,
         allow_user_lessons_read, allow_user_lessons_write
       ) VALUES ($1, $2, 'personal-ro', 'eng_ro', $3, '{read}', true, false)`,
      [seed.wsPersonal.id, seed.userPersonal.id, sha256Hex(readOnlyKey)],
    );

    await adminPool.query(
      `INSERT INTO api_keys (
         workspace_id, user_id, name, key_prefix, key_hash, permissions,
         allowed_project_ids, allow_user_lessons_read, allow_user_lessons_write
       ) VALUES ($1, $2, 'personal-scoped', 'eng_scoped', $3, '{read,write}',
                 ARRAY[$4::uuid], true, false)`,
      [seed.wsPersonal.id, seed.userPersonal.id, sha256Hex(scopedKey), projectAId],
    );

    await adminPool.query(
      `INSERT INTO api_keys (
         workspace_id, user_id, name, key_prefix, key_hash, permissions,
         allowed_project_ids, allow_user_lessons_read, allow_user_lessons_write
       ) VALUES ($1, $2, 'personal-empty-allow', 'eng_empty', $3, '{read,write}',
                 '{}', true, false)`,
      [seed.wsPersonal.id, seed.userPersonal.id, sha256Hex(emptyAllowlistKey)],
    );
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("project_list returns tenant projects ordered by slug", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    const { projects } = await memoryOps.projectList(appPool, auth);
    expect(projects.map((p) => p.slug)).toEqual([
      "allowed-app",
      "other-app",
      "ws_personal",
    ]);
  });

  it("project_list RLS isolation hides other tenants", async () => {
    const companyAuth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
    );
    const { projects } = await memoryOps.projectList(appPool, companyAuth);
    expect(projects.map((p) => p.slug)).toEqual(["acme-app"]);
    expect(projects.some((p) => p.slug === "ws_personal")).toBe(false);
  });

  it("scoped allowlist: list sees only A; empty allowlist sees []", async () => {
    const scoped = await authenticateBearer(appPool, `Bearer ${scopedKey}`);
    expect(scoped.allowedProjectIds).toEqual([projectAId]);
    const { projects } = await memoryOps.projectList(appPool, scoped);
    expect(projects.map((p) => p.slug)).toEqual(["allowed-app"]);
    expect(projects[0]?.id).toBe(projectAId);

    const empty = await authenticateBearer(
      appPool,
      `Bearer ${emptyAllowlistKey}`,
    );
    expect(empty.allowedProjectIds).toEqual([]);
    const emptyList = await memoryOps.projectList(appPool, empty);
    expect(emptyList.projects).toEqual([]);
  });

  it("scoped key: upsert new slug and slug B → 403; upsert A → created false", async () => {
    const auth = await authenticateBearer(appPool, `Bearer ${scopedKey}`);

    let errNew: EngramError | undefined;
    let errB: EngramError | undefined;
    try {
      await memoryOps.projectUpsert(appPool, auth, {
        slug: "brand-new",
        name: "Brand New",
      });
    } catch (e) {
      errNew = e as EngramError;
    }
    try {
      await memoryOps.projectUpsert(appPool, auth, {
        slug: "other-app",
        name: "Hijack",
      });
    } catch (e) {
      errB = e as EngramError;
    }

    expect(errNew).toMatchObject({ code: "forbidden", status: 403 });
    expect(errB).toMatchObject({ code: "forbidden", status: 403 });
    // Same error shape (no slug enumeration via distinct messages).
    expect(errNew?.message).toBe(errB?.message);
    expect(errNew?.code).toBe(errB?.code);
    expect(projectBId).toBeTruthy();

    const updated = await memoryOps.projectUpsert(appPool, auth, {
      slug: "allowed-app",
      name: "Allowed App Updated",
    });
    expect(updated.created).toBe(false);
    expect(updated.project.id).toBe(projectAId);
    expect(updated.project.name).toBe("Allowed App Updated");
  });

  it("idempotent upsert: created true then false", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    const first = await memoryOps.projectUpsert(appPool, auth, {
      slug: "New-Service",
      name: "New Service",
      repo_url: "https://github.com/example/new-service.git",
      default_tags: ["api", "api"],
    });
    expect(first.created).toBe(true);
    expect(first.project).toMatchObject({
      slug: "new-service",
      name: "New Service",
      repo_url: "github.com/example/new-service",
      default_tags: ["api"],
    });

    const second = await memoryOps.projectUpsert(appPool, auth, {
      slug: "new-service",
      name: "New Service Renamed",
    });
    expect(second.created).toBe(false);
    expect(second.project.name).toBe("New Service Renamed");
    expect(second.project.repo_url).toBe("github.com/example/new-service");
    expect(second.project.default_tags).toEqual(["api"]);
  });

  it("repo_url omit preserves, null clears; default_tags [] clears", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    await memoryOps.projectUpsert(appPool, auth, {
      slug: "url-demo",
      name: "URL Demo",
      repo_url: "git@github.com:example/url-demo.git",
      default_tags: ["one", "two"],
    });

    const preserved = await memoryOps.projectUpsert(appPool, auth, {
      slug: "url-demo",
      name: "URL Demo 2",
    });
    expect(preserved.project.repo_url).toBe("github.com/example/url-demo");
    expect(preserved.project.default_tags).toEqual(["one", "two"]);

    const cleared = await memoryOps.projectUpsert(appPool, auth, {
      slug: "url-demo",
      name: "URL Demo 3",
      repo_url: null,
      default_tags: [],
    });
    expect(cleared.project.repo_url).toBeNull();
    expect(cleared.project.default_tags).toEqual([]);
  });

  it("duplicate repo_url in same workspace → 409; other workspace OK", async () => {
    const personal = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    const company = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
    );

    await memoryOps.projectUpsert(appPool, personal, {
      slug: "dup-a",
      name: "Dup A",
      repo_url: "https://github.com/example/dup-repo",
    });

    await expect(
      memoryOps.projectUpsert(appPool, personal, {
        slug: "dup-b",
        name: "Dup B",
        repo_url: "git@github.com:example/dup-repo.git",
      }),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });

    const cross = await memoryOps.projectUpsert(appPool, company, {
      slug: "dup-co",
      name: "Dup Co",
      repo_url: "https://github.com/example/dup-repo",
    });
    expect(cross.created).toBe(true);
    expect(cross.project.repo_url).toBe("github.com/example/dup-repo");
  });

  it("project_upsert rejects read-only keys with 403", async () => {
    const auth = await authenticateBearer(appPool, `Bearer ${readOnlyKey}`);
    await expect(
      memoryOps.projectUpsert(appPool, auth, {
        slug: "should-fail",
        name: "Nope",
      }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
  });

  it("meters project_list reads and project_upsert writes", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    const before = await adminPool.query(
      `SELECT reads_count, writes_count FROM usage_monthly
       WHERE workspace_id = $1
       ORDER BY month DESC LIMIT 1`,
      [seed.wsPersonal.id],
    );
    const prevReads = Number(before.rows[0]?.reads_count ?? 0);
    const prevWrites = Number(before.rows[0]?.writes_count ?? 0);

    await memoryOps.projectList(appPool, auth);
    await memoryOps.projectUpsert(appPool, auth, {
      slug: "metered",
      name: "Metered",
    });

    const after = await adminPool.query(
      `SELECT reads_count, writes_count FROM usage_monthly
       WHERE workspace_id = $1
       ORDER BY month DESC LIMIT 1`,
      [seed.wsPersonal.id],
    );
    expect(Number(after.rows[0].reads_count)).toBeGreaterThanOrEqual(
      prevReads + 1,
    );
    expect(Number(after.rows[0].writes_count)).toBeGreaterThanOrEqual(
      prevWrites + 1,
    );
  });
});
