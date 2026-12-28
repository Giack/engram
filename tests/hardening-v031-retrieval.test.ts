import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  EngramError,
  authenticateBearer,
  authContextFromExternalIds,
  buildOrTsQuery,
  listMemoryRevisions,
  memoryOps,
  resetEmbeddingColumnCache,
  SEARCH_VEC_MAX_COSINE_DISTANCE,
  searchVecLimit,
  sha256Hex,
  toVectorLiteral,
  type EmbeddingProvider,
  type MemoryOpsDeps,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

/** Deterministic fake embedder — orthogonal axes for distance tests. */
class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model = "openai/text-embedding-3-small";
  readonly dimensions = 1536;
  calls: string[][] = [];

  constructor(private readonly axisByNeedle: Record<string, number> = {}) {}

  async embed(texts: string[]): Promise<number[][]> {
    this.calls.push([...texts]);
    return texts.map((t) => {
      const vec = new Array(this.dimensions).fill(0);
      vec[0] = 0.01;
      for (const [needle, axis] of Object.entries(this.axisByNeedle)) {
        if (t.toLowerCase().includes(needle.toLowerCase())) {
          vec[axis] = 1;
        }
      }
      return vec;
    });
  }
}

describe("buildOrTsQuery / searchVecLimit helpers", () => {
  it("builds sanitized OR tsquery and drops stop/short tokens", () => {
    expect(buildOrTsQuery("how does the neon pooling work?")).toBe(
      "neon | pooling | work",
    );
    expect(buildOrTsQuery("a to of")).toBeNull();
    expect(buildOrTsQuery("alpha!!!beta")).toBe("alpha | beta");
    expect(buildOrTsQuery("foo; DROP TABLE memories --")).toBe(
      "foo | drop | table | memories",
    );
  });

  it("bounds vec candidate limit", () => {
    expect(searchVecLimit(5)).toBe(40);
    expect(searchVecLimit(10)).toBe(50);
    expect(SEARCH_VEC_MAX_COSINE_DISTANCE).toBe(0.75);
  });
});

describe("Hardening v0.3.1 — retrieval + memory_revisions", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let fake: FakeEmbeddingProvider;
  let deps: MemoryOpsDeps;

  beforeAll(async () => {
    await resetAndMigrate();
    resetEmbeddingColumnCache();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    await adminPool.query(
      `UPDATE users SET external_auth_id = $2 WHERE id = $1`,
      [seed.userPersonal.id, "ba_user_personal_ret"],
    );
    await adminPool.query(
      `UPDATE workspaces SET external_org_id = $2 WHERE id = $1`,
      [seed.wsPersonal.id, "ba_org_personal_ret"],
    );
    await adminPool.query(
      `UPDATE users SET external_auth_id = $2 WHERE id = $1`,
      [seed.userCompany.id, "ba_user_company_ret"],
    );
    await adminPool.query(
      `UPDATE workspaces SET external_org_id = $2 WHERE id = $1`,
      [seed.wsCompany.id, "ba_org_company_ret"],
    );
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  beforeEach(() => {
    fake = new FakeEmbeddingProvider({
      postgres: 1,
      neon: 1,
      unrelated: 20,
      zebra: 20,
    });
    deps = { embeddings: fake };
  });

  it("excludes vectors at or beyond the cosine distance threshold", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'standard' WHERE id = $1`,
      [seed.wsPersonal.id],
    );

    const near = await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "Postgres pooling",
        content: "Notes about postgres connection handling",
        tags: ["db"],
        source_agent: "retrieval-test",
      },
      deps,
    );
    const far = await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "Zebra taxonomy",
        content: "Unrelated zebra facts for distance exclusion",
        tags: ["animals"],
        source_agent: "retrieval-test",
      },
      deps,
    );

    // Confirm far vector is actually distant from a postgres-aligned query.
    const [qVec] = await fake.embed(["postgres pooling"]);
    const { rows: distRows } = await adminPool.query<{
      id: string;
      dist: number;
    }>(
      `
      SELECT id, (embedding <=> $1::halfvec(1536))::float8 AS dist
      FROM memories
      WHERE id = ANY($2::uuid[])
      `,
      [toVectorLiteral(qVec!), [near.memory.id, far.memory.id]],
    );
    const farDist = distRows.find((r) => r.id === far.memory.id)?.dist;
    expect(farDist).toBeGreaterThanOrEqual(SEARCH_VEC_MAX_COSINE_DISTANCE);

    const { hits } = await memoryOps.search(
      appPool,
      auth,
      { query: "postgres pooling", limit: 10, scopes: ["workspace"] },
      deps,
    );

    expect(hits.some((h) => h.id === near.memory.id)).toBe(true);
    expect(hits.some((h) => h.id === far.memory.id)).toBe(false);

    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
  });

  it("vec path respects projectAccessMode allowlist", async () => {
    const fullAuth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'standard' WHERE id = $1`,
      [seed.wsPersonal.id],
    );

    const extra = await adminPool.query<{ id: string }>(
      `
      INSERT INTO projects (workspace_id, slug, name)
      VALUES ($1, 'other-proj', 'Other')
      RETURNING id
      `,
      [seed.wsPersonal.id],
    );
    const otherProjectId = extra.rows[0]!.id;

    await memoryOps.upsertContext(
      appPool,
      fullAuth,
      {
        project_slug: "ws_personal",
        key: "notes/allowed",
        title: "Allowed neon note",
        content: "neon retrieval allowlist coverage",
        tags: ["neon"],
        source_agent: "retrieval-test",
      },
      deps,
    );
    await memoryOps.upsertContext(
      appPool,
      fullAuth,
      {
        project_slug: "other-proj",
        key: "notes/denied",
        title: "Denied neon note",
        content: "neon retrieval should not leak",
        tags: ["neon"],
        source_agent: "retrieval-test",
      },
      deps,
    );

    const restrictedSecret = "eng_alw_test_secret_value_xx";
    await adminPool.query(
      `
      INSERT INTO api_keys (
        workspace_id, user_id, name, key_prefix, key_hash, permissions,
        allowed_project_ids, allow_user_lessons_read, allow_user_lessons_write
      ) VALUES (
        $1, $2, 'allowlisted', 'eng_alw', $3, '{read,write}',
        ARRAY[$4]::uuid[], true, true
      )
      `,
      [
        seed.wsPersonal.id,
        seed.userPersonal.id,
        sha256Hex(restrictedSecret),
        seed.projectPersonal.id,
      ],
    );

    const restricted = await authenticateBearer(
      appPool,
      `Bearer ${restrictedSecret}`,
    );
    expect(restricted.allowedProjectIds).toEqual([seed.projectPersonal.id]);

    const { hits } = await memoryOps.search(
      appPool,
      restricted,
      { query: "neon retrieval", limit: 10 },
      deps,
    );
    expect(hits.every((h) => h.project_id !== otherProjectId)).toBe(true);
    expect(hits.some((h) => h.title.includes("Allowed"))).toBe(true);
    expect(hits.some((h) => h.title.includes("Denied"))).toBe(false);

    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
  });

  it("FTS OR fallback returns hits for multi-word natural-language queries", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    // Force FTS-only path.
    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
      [seed.wsPersonal.id],
    );

    const saved = await memoryOps.saveLesson(appPool, auth, {
      title: "Neon pooling tip",
      content: "Neon connection pooling tips for Engram deployments",
      tags: ["db"],
      source_agent: "retrieval-test",
    });

    const query =
      "how does the neon database connection pooling work in production environments today";
    // Primary AND-style query would miss; OR fallback should surface the lesson.
    const { hits } = await memoryOps.search(appPool, auth, {
      query,
      limit: 10,
      scopes: ["workspace"],
    });

    expect(hits.some((h) => h.id === saved.memory.id)).toBe(true);
  });

  it("listMemoryRevisions returns newest-first ordered versions", async () => {
    const auth = await authContextFromExternalIds(
      appPool,
      "ba_user_personal_ret",
      "ba_org_personal_ret",
    );

    const first = await memoryOps.upsertContext(appPool, auth, {
      project_slug: "ws_personal",
      key: "handoff/latest",
      title: "Handoff v0",
      content: "initial handoff body",
      tags: ["handoff"],
      source_agent: "agent-a",
    });
    expect(first.version).toBe(0);

    await memoryOps.upsertContext(appPool, auth, {
      project_slug: "ws_personal",
      key: "handoff/latest",
      title: "Handoff v1",
      content: "second handoff body",
      tags: ["handoff"],
      source_agent: "agent-b",
    });
    await memoryOps.upsertContext(appPool, auth, {
      project_slug: "ws_personal",
      key: "handoff/latest",
      title: "Handoff v2",
      content: "third handoff body",
      tags: ["handoff"],
      source_agent: "agent-c",
    });

    const { revisions } = await listMemoryRevisions(appPool, auth, {
      memory_id: first.memory.id,
    });
    expect(revisions).toHaveLength(2);
    expect(revisions[0]!.created_at.getTime()).toBeGreaterThanOrEqual(
      revisions[1]!.created_at.getTime(),
    );
    expect(revisions.map((r) => r.version)).toEqual([2, 1]);
    expect(revisions[0]!.title).toBe("Handoff v1");
    expect(revisions[0]!.source_agent).toBe("agent-b");
    expect(revisions[1]!.title).toBe("Handoff v0");
    expect(revisions[1]!.content).toBe("initial handoff body");
  });

  it("listMemoryRevisions empty for never-revised memory", async () => {
    const auth = await authContextFromExternalIds(
      appPool,
      "ba_user_personal_ret",
      "ba_org_personal_ret",
    );
    const lesson = await memoryOps.saveLesson(appPool, auth, {
      title: "Never revised lesson",
      content: "no revisions expected",
      tags: ["test"],
      source_agent: "retrieval-test",
    });
    const { revisions } = await listMemoryRevisions(appPool, auth, {
      memory_id: lesson.memory.id,
    });
    expect(revisions).toEqual([]);
  });

  it("listMemoryRevisions is cross-tenant isolated via RLS", async () => {
    const personal = await authContextFromExternalIds(
      appPool,
      "ba_user_personal_ret",
      "ba_org_personal_ret",
    );
    const company = await authContextFromExternalIds(
      appPool,
      "ba_user_company_ret",
      "ba_org_company_ret",
    );

    const created = await memoryOps.upsertContext(appPool, personal, {
      project_slug: "ws_personal",
      key: "secret/history",
      title: "Personal secret",
      content: "tenant-a only",
      tags: ["secret"],
      source_agent: "retrieval-test",
    });
    await memoryOps.upsertContext(appPool, personal, {
      project_slug: "ws_personal",
      key: "secret/history",
      title: "Personal secret revised",
      content: "tenant-a revised",
      tags: ["secret"],
      source_agent: "retrieval-test",
    });

    await expect(
      listMemoryRevisions(appPool, company, {
        memory_id: created.memory.id,
      }),
    ).rejects.toBeInstanceOf(EngramError);

    try {
      await listMemoryRevisions(appPool, company, {
        memory_id: created.memory.id,
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EngramError);
      expect((err as EngramError).status).toBe(404);
    }
  });
});
