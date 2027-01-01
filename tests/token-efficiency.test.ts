import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EngramError,
  authenticateBearer,
  formatBriefMarkdown,
  memoryOps,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";
import type { Pool } from "pg";

describe("token efficiency: brief detail/format + save_lesson scope", () => {
  let adminPool: Pool;
  let appPool: Pool;
  let seed: SeedResult;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    await memoryOps.upsertContext(appPool, auth, {
      project_slug: "ws_personal",
      key: "status/current",
      title: "Status",
      content: "Current status body for compact/full comparison tests.",
      tags: ["core"],
      source_agent: "token-eff",
    });
    await memoryOps.upsertContext(appPool, auth, {
      project_slug: "ws_personal",
      key: "handoff/latest",
      title: "Handoff",
      content: "Latest handoff body that must stay full in compact mode.",
      tags: ["engram"],
      source_agent: "token-eff",
    });
    await memoryOps.upsertContext(appPool, auth, {
      project_slug: "ws_personal",
      key: "decisions/log",
      title: "Decisions",
      content:
        "A long decisions log that should collapse to a one-line index under detail=compact so agents pull it via memory_search when needed.",
      tags: ["decisions"],
      source_agent: "token-eff",
    });
    await memoryOps.saveLesson(appPool, auth, {
      title: "Pinned workspace lesson",
      content: "Workspace lesson body that indexes under compact detail.",
      tags: ["core"],
      source_agent: "token-eff",
      pinned: true,
      scope: "workspace",
    });
    await memoryOps.saveLesson(appPool, auth, {
      title: "Pinned personal lesson",
      content: "Personal lesson body that indexes under compact detail.",
      tags: ["style"],
      source_agent: "token-eff",
      pinned: true,
      scope: "user",
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("detail=compact keeps full bodies only for status/current + handoff/latest", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    const compact = await memoryOps.getBrief(appPool, auth, {
      project_slug: "ws_personal",
      max_tokens: 1800,
      include_personal_lessons: true,
      detail: "compact",
      format: "json",
    });

    const status = compact.items.find((i) => i.logical_key === "status/current");
    const handoff = compact.items.find((i) => i.logical_key === "handoff/latest");
    const decisions = compact.items.find((i) => i.logical_key === "decisions/log");
    const ws = compact.items.filter((i) => i.scope === "workspace");
    const user = compact.items.filter((i) => i.scope === "user");

    expect(status?.content).toContain("Current status body");
    expect(status?.indexed).toBeFalsy();
    expect(handoff?.content).toContain("Latest handoff body");
    expect(handoff?.indexed).toBeFalsy();

    expect(decisions?.indexed).toBe(true);
    expect(decisions?.content).toMatch(/^- \[[0-9a-f-]+\] decisions\/log:/);
    expect(ws.every((i) => i.indexed)).toBe(true);
    expect(user.every((i) => i.indexed)).toBe(true);

    const full = await memoryOps.getBrief(appPool, auth, {
      project_slug: "ws_personal",
      max_tokens: 1800,
      include_personal_lessons: true,
      detail: "full",
      format: "json",
    });
    const fullDecisions = full.items.find(
      (i) => i.logical_key === "decisions/log",
    );
    expect(fullDecisions?.content).toContain("long decisions log");
    expect(full.items.every((i) => !i.indexed)).toBe(true);
    // Long bodies shrink under compact indexing even when provenance
    // makes short lesson index lines comparable to their full bodies.
    expect(decisions!.tokens).toBeLessThan(fullDecisions!.tokens);
  });

  it("markdown brief is substantially smaller than JSON envelope", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    const brief = await memoryOps.getBrief(appPool, auth, {
      project_slug: "ws_personal",
      max_tokens: 1800,
      include_personal_lessons: true,
      detail: "compact",
      format: "json",
    });
    const markdown = formatBriefMarkdown(brief);
    const prettyJson = JSON.stringify(brief, null, 2);
    expect(markdown.length).toBeLessThan(prettyJson.length * 0.7);
    expect(markdown).toContain("# ws_personal");
    expect(markdown).toContain("### [status/current]");
  });

  it("saveLesson scope=workspace vs scope=user + RLS isolation", async () => {
    const personal = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    const company = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
    );

    const ws = await memoryOps.saveLesson(appPool, personal, {
      title: "WS scope lesson",
      content: "workspace scoped via consolidated tool",
      tags: ["token"],
      source_agent: "token-eff",
      scope: "workspace",
    });
    expect(ws.memory.scope).toBe("workspace");

    const user = await memoryOps.saveLesson(appPool, personal, {
      title: "User scope lesson",
      content: "user scoped via consolidated tool",
      tags: ["token"],
      source_agent: "token-eff",
      scope: "user",
    });
    expect(user.memory.scope).toBe("user");

    await expect(
      memoryOps.saveLesson(appPool, company, {
        title: "Denied personal",
        content: "must fail when allow_user_lessons_write is false",
        tags: ["token"],
        source_agent: "token-eff",
        scope: "user",
      }),
    ).rejects.toMatchObject({
      code: "rls_violation",
    } satisfies Partial<EngramError>);

    // Company cannot see personal user's lesson via search in company tenant.
    const hits = await memoryOps.search(appPool, company, {
      query: "user scoped via consolidated tool",
      scopes: ["user"],
      limit: 10,
    });
    expect(hits.hits.some((h) => h.id === user.memory.id)).toBe(false);
  });
});
