import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  EngramError,
  GetMemoriesInputSchema,
  authenticateBearer,
  contentHash,
  formatMemoriesMarkdown,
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

describe("GetMemoriesInputSchema", () => {
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";

  it("requires 1–20 UUIDs, defaults format, dedupes preserving order", () => {
    expect(GetMemoriesInputSchema.parse({ ids: [a, b, a] })).toEqual({
      ids: [a, b],
      format: "markdown",
    });
    expect(
      GetMemoriesInputSchema.parse({ ids: [a], format: "json" }).format,
    ).toBe("json");
  });

  it("rejects empty, invalid UUID, and >20 ids", () => {
    expect(() => GetMemoriesInputSchema.parse({ ids: [] })).toThrow();
    expect(() =>
      GetMemoriesInputSchema.parse({ ids: ["not-a-uuid"] }),
    ).toThrow();
    const tooMany = Array.from({ length: 21 }, (_, i) => {
      const n = String(i + 1).padStart(12, "0");
      return `00000000-0000-4000-8000-${n}`;
    });
    expect(() => GetMemoriesInputSchema.parse({ ids: tooMany })).toThrow();
  });
});

describe("memory_get / getMemoriesByIds (RLS + allowlist)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let scopedKey: string;
  let noUserReadKey: string;
  let projectAId: string;
  let projectBId: string;
  let projectMemA: string;
  let projectMemB: string;
  let workspaceMem: string;
  let userMem: string;
  let archivedMem: string;
  let otherTenantMem: string;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    const projectA = await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name)
       VALUES ($1, 'allowed-app', 'Allowed App')
       RETURNING id`,
      [seed.wsPersonal.id],
    );
    projectAId = projectA.rows[0].id as string;

    const projectB = await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name)
       VALUES ($1, 'other-app', 'Other App')
       RETURNING id`,
      [seed.wsPersonal.id],
    );
    projectBId = projectB.rows[0].id as string;

    const insertMem = async (opts: {
      scope: "project" | "workspace" | "user";
      workspaceId: string | null;
      projectId: string | null;
      ownerUserId: string;
      title: string;
      content: string;
      logicalKey?: string | null;
      status?: string;
    }) => {
      const res = await adminPool.query(
        `
        INSERT INTO memories (
          scope, workspace_id, project_id, owner_user_id, logical_key,
          title, content, tags, source_agent, content_hash, status
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, '{core}', 'memory-get-test', $8, $9
        )
        RETURNING id
        `,
        [
          opts.scope,
          opts.workspaceId,
          opts.projectId,
          opts.ownerUserId,
          opts.logicalKey ?? null,
          opts.title,
          opts.content,
          contentHash(opts.title, opts.content),
          opts.status ?? "active",
        ],
      );
      return res.rows[0].id as string;
    };

    projectMemA = await insertMem({
      scope: "project",
      workspaceId: seed.wsPersonal.id,
      projectId: projectAId,
      ownerUserId: seed.userPersonal.id,
      title: "Allowed Project Mem",
      content: "project A body",
      logicalKey: "decisions/log",
    });
    projectMemB = await insertMem({
      scope: "project",
      workspaceId: seed.wsPersonal.id,
      projectId: projectBId,
      ownerUserId: seed.userPersonal.id,
      title: "Other Project Mem",
      content: "project B body",
      logicalKey: "notes/scratch",
    });
    workspaceMem = await insertMem({
      scope: "workspace",
      workspaceId: seed.wsPersonal.id,
      projectId: null,
      ownerUserId: seed.userPersonal.id,
      title: "Workspace Lesson",
      content: "workspace body",
    });
    userMem = await insertMem({
      scope: "user",
      workspaceId: null,
      projectId: null,
      ownerUserId: seed.userPersonal.id,
      title: "Personal Pref",
      content: "user body",
    });
    archivedMem = await insertMem({
      scope: "workspace",
      workspaceId: seed.wsPersonal.id,
      projectId: null,
      ownerUserId: seed.userPersonal.id,
      title: "Archived Lesson",
      content: "archived body",
      status: "archived",
    });

    const { rows: companyRows } = await adminPool.query(
      `SELECT id FROM memories
       WHERE workspace_id = $1 AND logical_key = 'status/current' AND scope = 'project'`,
      [seed.wsCompany.id],
    );
    otherTenantMem = companyRows[0].id as string;

    scopedKey = mintApiKeyRaw("eng_scoped");
    noUserReadKey = mintApiKeyRaw("eng_nouser");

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
         allow_user_lessons_read, allow_user_lessons_write
       ) VALUES ($1, $2, 'personal-no-user-read', 'eng_nouser', $3, '{read}',
                 false, false)`,
      [seed.wsPersonal.id, seed.userPersonal.id, sha256Hex(noUserReadKey)],
    );
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("returns project, workspace, and user memories by UUID in request order", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    const { memories } = await memoryOps.get(appPool, auth, {
      ids: [userMem, projectMemA, workspaceMem, projectMemA],
      format: "json",
    });

    expect(memories.map((m) => m.id)).toEqual([
      userMem,
      projectMemA,
      workspaceMem,
    ]);
    expect(memories[0]).toMatchObject({
      scope: "user",
      title: "Personal Pref",
      content: "user body",
    });
    expect(memories[1]).toMatchObject({
      scope: "project",
      logical_key: "decisions/log",
      content: "project A body",
      project_id: projectAId,
    });
    expect(memories[2]).toMatchObject({
      scope: "workspace",
      content: "workspace body",
    });

    const md = formatMemoriesMarkdown(memories);
    expect(md).toContain(`memories=3`);
    expect(md).toContain(projectMemA);
    expect(md).toContain("project A body");
  });

  it("omits missing, cross-tenant, archived, and non-allowlisted project ids without leaking", async () => {
    const auth = await authenticateBearer(appPool, `Bearer ${scopedKey}`);
    const missing = "99999999-9999-4999-8999-999999999999";

    const { memories } = await memoryOps.get(appPool, auth, {
      ids: [
        projectMemA,
        projectMemB,
        otherTenantMem,
        missing,
        archivedMem,
        workspaceMem,
      ],
      format: "json",
    });

    // Scoped key: project A + workspace OK; project B / other tenant / missing /
    // archived silently omitted (identical shape — no existence oracle).
    expect(memories.map((m) => m.id)).toEqual([projectMemA, workspaceMem]);
    expect(memories.some((m) => m.id === projectMemB)).toBe(false);
    expect(memories.some((m) => m.id === otherTenantMem)).toBe(false);
    expect(memories.some((m) => m.id === archivedMem)).toBe(false);
  });

  it("omits user lessons when allow_user_lessons_read is false", async () => {
    const auth = await authenticateBearer(appPool, `Bearer ${noUserReadKey}`);
    expect(auth.allowUserLessonsRead).toBe(false);

    const { memories } = await memoryOps.get(appPool, auth, {
      ids: [userMem, workspaceMem],
      format: "json",
    });

    expect(memories.map((m) => m.id)).toEqual([workspaceMem]);
  });

  it("empty allowlist omits all project memories but keeps workspace/user", async () => {
    const emptyKey = mintApiKeyRaw("eng_empty");
    await adminPool.query(
      `INSERT INTO api_keys (
         workspace_id, user_id, name, key_prefix, key_hash, permissions,
         allowed_project_ids, allow_user_lessons_read, allow_user_lessons_write
       ) VALUES ($1, $2, 'personal-empty', 'eng_empty', $3, '{read}',
                 '{}', true, false)`,
      [seed.wsPersonal.id, seed.userPersonal.id, sha256Hex(emptyKey)],
    );
    const auth = await authenticateBearer(appPool, `Bearer ${emptyKey}`);
    expect(auth.allowedProjectIds).toEqual([]);

    const { memories } = await memoryOps.get(appPool, auth, {
      ids: [projectMemA, workspaceMem, userMem],
      format: "json",
    });
    expect(memories.map((m) => m.id)).toEqual([workspaceMem, userMem]);
  });

  it("validation errors surface as EngramError / Zod via parse at boundary", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    await expect(
      memoryOps.get(appPool, auth, { ids: [] }),
    ).rejects.toThrow();

    await expect(
      memoryOps.get(appPool, auth, { ids: ["bad"] }),
    ).rejects.toThrow();

    const tooMany = Array.from({ length: 21 }, (_, i) => {
      const n = String(i + 1).padStart(12, "0");
      return `00000000-0000-4000-8000-${n}`;
    });
    await expect(
      memoryOps.get(appPool, auth, { ids: tooMany }),
    ).rejects.toThrow();

    // Read permission still required
    const writeOnlyKey = mintApiKeyRaw("eng_wo");
    await adminPool.query(
      `INSERT INTO api_keys (
         workspace_id, user_id, name, key_prefix, key_hash, permissions,
         allow_user_lessons_read, allow_user_lessons_write
       ) VALUES ($1, $2, 'write-only', 'eng_wo', $3, '{write}', true, false)`,
      [seed.wsPersonal.id, seed.userPersonal.id, sha256Hex(writeOnlyKey)],
    );
    const writeAuth = await authenticateBearer(appPool, `Bearer ${writeOnlyKey}`);
    await expect(
      memoryOps.get(appPool, writeAuth, { ids: [workspaceMem] }),
    ).rejects.toMatchObject({ code: "forbidden" } satisfies Partial<EngramError>);
  });
});
