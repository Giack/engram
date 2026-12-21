import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  EngramError,
  authenticateBearer,
  memoryOps,
  withTenantTx,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

describe("Engram Phase 1 integration gates (real Postgres + RLS)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    // Confirm app connections are not superuser
    const { rows } = await appPool.query(
      `SELECT current_user, rolsuper, rolbypassrls
       FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0].current_user).toBe("engram_app");
    expect(rows[0].rolsuper).toBe(false);
    expect(rows[0].rolbypassrls).toBe(false);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("Gate 1: cross-workspace hard isolation", async () => {
    const companyAuth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
    );

    // Cannot resolve personal project by slug
    await expect(
      memoryOps.getBrief(appPool, companyAuth, {
        project_slug: "ws_personal",
        max_tokens: 500,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Lookup personal memory id via admin, then try archive/read via company
    const { rows } = await adminPool.query(
      `SELECT id FROM memories
       WHERE workspace_id = $1 AND logical_key = 'status/current' AND scope = 'project'`,
      [seed.wsPersonal.id],
    );
    const personalMemoryId = rows[0].id as string;

    await expect(
      memoryOps.archive(appPool, companyAuth, {
        memory_id: personalMemoryId,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Direct SELECT under company tenant tx must not see the row
    const visible = await withTenantTx(appPool, companyAuth, async (client) => {
      const res = await client.query(`SELECT id FROM memories WHERE id = $1`, [
        personalMemoryId,
      ]);
      return res.rows.length;
    });
    expect(visible).toBe(0);

    // Company can still read its own project
    const brief = await memoryOps.getBrief(appPool, companyAuth, {
      project_slug: "acme-app",
      max_tokens: 800,
    });
    expect(brief.items.some((i) => i.content.includes("company context"))).toBe(
      true,
    );
  });

  it("Gate 2: user lessons boundary (RLS write + overlay read)", async () => {
    const companyAuth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
    );
    expect(companyAuth.allowUserLessonsWrite).toBe(false);

    await expect(
      memoryOps.saveLesson(appPool, companyAuth, {
        title: "Should Fail",
        content: "This must be rejected by RLS",
        tags: ["test"],
        source_agent: "gate2",
        scope: "user",
      }),
    ).rejects.toBeInstanceOf(EngramError);

    try {
      await memoryOps.saveLesson(appPool, companyAuth, {
        title: "Should Fail 2",
        content: "Also rejected",
        tags: ["test"],
        source_agent: "gate2",
        scope: "user",
      });
      expect.unreachable("expected RLS violation");
    } catch (err) {
      expect(err).toBeInstanceOf(EngramError);
      expect((err as EngramError).code).toBe("rls_violation");
    }

    // Workspace scope still works without personal-write permission.
    const wsLesson = await memoryOps.saveLesson(appPool, companyAuth, {
      title: "Team lesson ok",
      content: "Workspace lessons do not need allow_user_lessons_write",
      tags: ["team"],
      source_agent: "gate2",
      scope: "workspace",
    });
    expect(wsLesson.memory.scope).toBe("workspace");

    // With overlay enabled + matching tags, brief may include user lessons
    const withOverlay = await memoryOps.getBrief(appPool, companyAuth, {
      project_slug: "acme-app",
      include_personal_lessons: true,
      max_tokens: 1200,
      tags: ["style"],
    });
    expect(
      withOverlay.items.filter((i) => i.scope === "user").length,
    ).toBeGreaterThan(0);

    // Disable overlay on company workspace
    await adminPool.query(
      `UPDATE workspaces SET allow_personal_lessons_overlay = false WHERE id = $1`,
      [seed.wsCompany.id],
    );

    const companyAuth2 = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
    );
    expect(companyAuth2.allowUserLessonsRead).toBe(false);

    const withoutOverlay = await memoryOps.getBrief(appPool, companyAuth2, {
      project_slug: "acme-app",
      include_personal_lessons: true,
      max_tokens: 1200,
    });
    expect(withoutOverlay.items.filter((i) => i.scope === "user")).toHaveLength(
      0,
    );

    // Restore for later tests
    await adminPool.query(
      `UPDATE workspaces SET allow_personal_lessons_overlay = true WHERE id = $1`,
      [seed.wsCompany.id],
    );
  });

  it("Gate 3: transaction pooling concurrency — zero cross-leak", async () => {
    const personalAuth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    const companyAuth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
    );

    const leaks: string[] = [];

    const run = async (auth: typeof personalAuth, label: string) => {
      await withTenantTx(appPool, auth, async (client) => {
        const { rows } = await client.query(
          `SELECT current_setting('app.workspace_id', true) AS ws`,
        );
        const ws = rows[0].ws as string;
        if (ws !== auth.workspaceId) {
          leaks.push(`${label}: expected ${auth.workspaceId} got ${ws}`);
        }
        // Hold the connection briefly to encourage pool reuse under concurrency
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
        const again = await client.query(
          `SELECT current_setting('app.workspace_id', true) AS ws`,
        );
        if (again.rows[0].ws !== auth.workspaceId) {
          leaks.push(
            `${label}-end: expected ${auth.workspaceId} got ${again.rows[0].ws}`,
          );
        }
      });
    };

    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? run(personalAuth, `personal-${i}`)
          : run(companyAuth, `company-${i}`),
      ),
    );

    expect(leaks).toEqual([]);
  });

  it("Gate 4: upsert idempotency + single revision on change", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    const input = {
      project_slug: "ws_personal",
      key: "decisions/log",
      title: "Decisions",
      content: "Use RLS for tenant isolation",
      tags: ["architecture"],
      source_agent: "gate4",
    };

    const a = await memoryOps.upsertContext(appPool, auth, input);
    const b = await memoryOps.upsertContext(appPool, auth, input);
    expect(a.memory.id).toBe(b.memory.id);
    expect(b.created).toBe(false);
    expect(b.revised).toBe(false);

    const { rows: active } = await withTenantTx(appPool, auth, (c) =>
      c.query(
        `SELECT count(*)::int AS n FROM memories
         WHERE project_id = $1 AND logical_key = 'decisions/log' AND status = 'active'`,
        [seed.projectPersonal.id],
      ),
    );
    expect(active[0].n).toBe(1);

    const { rows: revs0 } = await withTenantTx(appPool, auth, (c) =>
      c.query(
        `SELECT count(*)::int AS n FROM memory_revisions WHERE memory_id = $1`,
        [a.memory.id],
      ),
    );
    expect(revs0[0].n).toBe(0);

    const c = await memoryOps.upsertContext(appPool, auth, {
      ...input,
      content: "Use RLS for tenant isolation — updated",
    });
    expect(c.revised).toBe(true);
    expect(c.memory.id).toBe(a.memory.id);

    const { rows: revs1 } = await withTenantTx(appPool, auth, (client) =>
      client.query(
        `SELECT title, content FROM memory_revisions WHERE memory_id = $1`,
        [a.memory.id],
      ),
    );
    expect(revs1).toHaveLength(1);
    expect(revs1[0].content).toBe("Use RLS for tenant isolation");
  });

  it("Gate 5: brief token budget enforced with valid JSON", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    // Add bulky workspace + user lessons (pinned so relevance gate admits them)
    await memoryOps.saveLesson(appPool, auth, {
      title: "Big workspace lesson",
      content: "W".repeat(4000),
      tags: ["bulk"],
      source_agent: "gate5",
      pinned: true,
    });
    await memoryOps.savePersonalLesson(appPool, auth, {
      title: "Big personal lesson",
      content: "U".repeat(4000),
      tags: ["bulk"],
      source_agent: "gate5",
      pinned: true,
    });
    await memoryOps.upsertContext(appPool, auth, {
      project_slug: "ws_personal",
      key: "status/current",
      title: "Status",
      content: "P".repeat(2000),
      tags: ["core"],
      source_agent: "gate5",
    });

    const maxTokens = 400;
    const brief = await memoryOps.getBrief(appPool, auth, {
      project_slug: "ws_personal",
      max_tokens: maxTokens,
      include_personal_lessons: true,
      detail: "full",
    });

    expect(brief.tokens_used).toBeLessThanOrEqual(maxTokens);
    expect(brief.max_tokens).toBe(maxTokens);
    // Project context should win over lower-priority lessons
    expect(brief.items[0]?.scope).toBe("project");
    expect(
      brief.dropped + brief.omitted_lessons_count,
    ).toBeGreaterThan(0);
    expect(typeof brief.omitted_lessons_count).toBe("number");

    const json = JSON.stringify(brief);
    const parsed = JSON.parse(json);
    expect(parsed.items).toBeInstanceOf(Array);
    expect(parsed.tokens_used).toBeLessThanOrEqual(maxTokens);
  });
});
