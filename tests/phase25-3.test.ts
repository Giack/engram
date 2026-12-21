import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  authenticateBearer,
  contentHash,
  memoryOps,
  resetEmbeddingColumnCache,
  rrfScore,
  toVectorLiteral,
  withTenantTx,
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

/** Deterministic fake embedder — no network. */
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

describe("Engram Phase 2.5 + 3", () => {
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

    // Confirm embedding column exists in this environment.
    const { rows } = await adminPool.query(
      `SELECT to_regtype('halfvec') IS NOT NULL AS halfvec`,
    );
    expect(rows[0].halfvec).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  beforeEach(() => {
    fake = new FakeEmbeddingProvider({
      postgres: 1,
      rls: 1,
      kubernetes: 2,
      "react hooks": 2,
      "vector search": 3,
    });
    deps = { embeddings: fake };
  });

  it("relevance gate returns 0 lessons when nothing matches + accurate omitted_lessons_count", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    await memoryOps.saveLesson(appPool, auth, {
      title: "Unrelated pets lesson",
      content: "Always feed the cat twice a day",
      tags: ["pets"],
      source_agent: "phase25",
    });
    await memoryOps.saveLesson(appPool, auth, {
      title: "Another unrelated",
      content: "Garden watering schedule",
      tags: ["garden"],
      source_agent: "phase25",
    });

    const brief = await memoryOps.getBrief(
      appPool,
      auth,
      {
        project_slug: "ws_personal",
        max_tokens: 800,
        include_personal_lessons: false,
      },
      deps,
    );

    expect(brief.items.filter((i) => i.scope === "workspace")).toHaveLength(0);
    expect(brief.omitted_lessons_count).toBeGreaterThanOrEqual(2);
  });

  it("includes pinned lessons and ranks pinned before tag overlap", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    await adminPool.query(
      `UPDATE projects SET default_tags = '{backend}' WHERE id = $1`,
      [seed.projectPersonal.id],
    );

    const pinned = await memoryOps.saveLesson(appPool, auth, {
      title: "Pinned deploy rule",
      content: "Always run migrations before deploy",
      tags: ["ops"],
      source_agent: "phase25",
      pinned: true,
    });
    const tagged = await memoryOps.saveLesson(appPool, auth, {
      title: "Backend API lesson",
      content: "Use Zod at boundaries",
      tags: ["backend"],
      source_agent: "phase25",
      pinned: false,
    });

    // Make tagged newer so ranking without pinned would prefer it.
    await adminPool.query(
      `UPDATE memories SET updated_at = now() + interval '1 hour' WHERE id = $1`,
      [tagged.memory.id],
    );

    const brief = await memoryOps.getBrief(
      appPool,
      auth,
      {
        project_slug: "ws_personal",
        max_tokens: 1200,
        include_personal_lessons: false,
      },
      deps,
    );

    const ws = brief.items.filter((i) => i.scope === "workspace");
    expect(ws.map((i) => i.id)).toContain(pinned.memory.id);
    expect(ws.map((i) => i.id)).toContain(tagged.memory.id);
    expect(ws[0]?.id).toBe(pinned.memory.id);

    await adminPool.query(
      `UPDATE projects SET default_tags = '{}' WHERE id = $1`,
      [seed.projectPersonal.id],
    );
  });

  it("task_hint FTS matches lessons and updates last_hit_at when write allowed", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    const lesson = await memoryOps.saveLesson(appPool, auth, {
      title: "Postgres connection pooling",
      content: "Use transaction-local GUCs with PgBouncer transaction pooling",
      tags: ["db"],
      source_agent: "phase25",
    });

    const brief = await memoryOps.getBrief(
      appPool,
      auth,
      {
        project_slug: "ws_personal",
        task_hint: "postgres connection pooling",
        max_tokens: 1200,
        include_personal_lessons: false,
      },
      deps,
    );

    expect(brief.items.some((i) => i.id === lesson.memory.id)).toBe(true);

    const { rows } = await adminPool.query(
      `SELECT last_hit_at FROM memories WHERE id = $1`,
      [lesson.memory.id],
    );
    expect(rows[0].last_hit_at).not.toBeNull();
  });

  it("RLS-safe last_hit_at: read-only user-lesson key does not update user last_hit_at", async () => {
    const companyAuth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
    );
    expect(companyAuth.allowUserLessonsWrite).toBe(false);
    expect(companyAuth.allowUserLessonsRead).toBe(true);

    // Ensure user lesson is relevant via tags
    await adminPool.query(
      `UPDATE projects SET default_tags = '{style}' WHERE id = $1`,
      [seed.projectCompany.id],
    );
    await adminPool.query(
      `UPDATE memories SET last_hit_at = NULL
       WHERE scope = 'user' AND owner_user_id = $1`,
      [seed.userCompany.id],
    );

    const { rows: before } = await adminPool.query(
      `SELECT id, last_hit_at FROM memories
       WHERE scope = 'user' AND owner_user_id = $1 AND status = 'active'`,
      [seed.userCompany.id],
    );
    expect(before.length).toBeGreaterThan(0);
    const userLessonId = before[0].id as string;

    const brief = await memoryOps.getBrief(
      appPool,
      companyAuth,
      {
        project_slug: "acme-app",
        include_personal_lessons: true,
        max_tokens: 1200,
      },
      deps,
    );

    expect(brief.items.some((i) => i.id === userLessonId)).toBe(true);

    const { rows: after } = await adminPool.query(
      `SELECT last_hit_at FROM memories WHERE id = $1`,
      [userLessonId],
    );
    expect(after[0].last_hit_at).toBeNull();

    await adminPool.query(
      `UPDATE projects SET default_tags = '{}' WHERE id = $1`,
      [seed.projectCompany.id],
    );
  });

  it("embeddings_mode=none never calls the embedder", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    expect(
      (
        await adminPool.query(
          `SELECT embeddings_mode FROM workspaces WHERE id = $1`,
          [seed.wsPersonal.id],
        )
      ).rows[0].embeddings_mode,
    ).toBe("none");

    fake.calls = [];
    await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "No embed please",
        content: "This write must not call the provider",
        tags: ["test"],
        source_agent: "phase3",
      },
      deps,
    );
    expect(fake.calls).toHaveLength(0);

    await memoryOps.search(
      appPool,
      auth,
      { query: "embed please", limit: 5 },
      deps,
    );
    expect(fake.calls).toHaveLength(0);

    await memoryOps.getBrief(
      appPool,
      auth,
      {
        project_slug: "ws_personal",
        task_hint: "embed please",
        max_tokens: 600,
      },
      deps,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it("hybrid RRF search ranks with tsvector + halfvec when embeddings enabled", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'standard' WHERE id = $1`,
      [seed.wsPersonal.id],
    );

    const ftsHeavy = await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "React hooks primer",
        content: "How to use React hooks for local UI state",
        tags: ["frontend"],
        source_agent: "phase3",
      },
      deps,
    );
    const vecHeavy = await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "Semantic retrieval notes",
        content: "Notes about vector search and embeddings similarity",
        tags: ["search"],
        source_agent: "phase3",
      },
      deps,
    );

    expect(fake.calls.length).toBeGreaterThan(0);

    // Confirm embeddings + model metadata persisted
    const { rows: embRows } = await adminPool.query(
      `SELECT id, embedding IS NOT NULL AS has_emb, embedding_model, embedding_updated_at
       FROM memories WHERE id = ANY($1::uuid[])`,
      [[ftsHeavy.memory.id, vecHeavy.memory.id]],
    );
    expect(embRows.every((r) => r.has_emb)).toBe(true);
    expect(embRows.every((r) => r.embedding_model === fake.model)).toBe(true);
    expect(embRows.every((r) => r.embedding_updated_at != null)).toBe(true);

    const { hits } = await memoryOps.search(
      appPool,
      auth,
      { query: "vector search embeddings", limit: 10 },
      deps,
    );

    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.id === vecHeavy.memory.id)).toBe(true);
    // Scores should be RRF-shaped (positive, <= 2/61)
    expect(hits[0]!.score).toBeGreaterThan(0);
    expect(hits[0]!.score).toBeLessThanOrEqual(rrfScore(1, 1) + 1e-9);

    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
  });

  it("provider errors do not fail writes (embedding stays NULL)", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'standard' WHERE id = $1`,
      [seed.wsPersonal.id],
    );

    const boom: EmbeddingProvider = {
      model: "openai/text-embedding-3-small",
      dimensions: 1536,
      embed: async () => {
        throw new Error("network down");
      },
    };

    const saved = await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "Write despite embed failure",
        content: "Must succeed even when provider throws",
        tags: ["resilience"],
        source_agent: "phase3",
      },
      { embeddings: boom },
    );

    const { rows } = await adminPool.query(
      `SELECT embedding, embedding_model, embedding_updated_at FROM memories WHERE id = $1`,
      [saved.memory.id],
    );
    expect(rows[0].embedding).toBeNull();
    expect(rows[0].embedding_model).toBeNull();
    expect(rows[0].embedding_updated_at).toBeNull();

    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
  });

  it("vector ranking excludes mismatched embedding_model; FTS still matches", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'standard' WHERE id = $1`,
      [seed.wsPersonal.id],
    );

    const current = await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "Current model vector lesson",
        content: "Unique mismatch-token alpha with vector search signal",
        tags: ["mismatch"],
        source_agent: "phase3",
      },
      deps,
    );
    const stale = await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "Stale model vector lesson",
        content: "Unique mismatch-token beta with vector search signal",
        tags: ["mismatch"],
        source_agent: "phase3",
      },
      deps,
    );

    // Force stale row onto another model while keeping a strong vector.
    const staleVec = new Array(1536).fill(0);
    staleVec[3] = 1;
    await adminPool.query(
      `
      UPDATE memories SET
        embedding = $2::halfvec(1536),
        embedding_model = 'other/model',
        embedding_updated_at = now()
      WHERE id = $1
      `,
      [stale.memory.id, toVectorLiteral(staleVec)],
    );

    const { hits } = await memoryOps.search(
      appPool,
      auth,
      { query: "vector search mismatch-token", limit: 10 },
      deps,
    );

    expect(hits.some((h) => h.id === current.memory.id)).toBe(true);
    // FTS still surfaces the stale-model row; vector CTE must not.
    expect(hits.some((h) => h.id === stale.memory.id)).toBe(true);

    const { rows: ranked } = await adminPool.query(
      `
      SELECT id FROM memories
      WHERE id = ANY($1::uuid[])
        AND embedding IS NOT NULL
        AND embedding_model = $2
      `,
      [[current.memory.id, stale.memory.id], fake.model],
    );
    expect(ranked.map((r) => r.id)).toEqual([current.memory.id]);

    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
  });

  it("embeddings_mode=none leaves embedding_model NULL", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    fake.calls = [];
    const saved = await memoryOps.saveLesson(
      appPool,
      auth,
      {
        title: "Mode none metadata",
        content: "Must leave embedding fields null",
        tags: ["test"],
        source_agent: "phase3",
      },
      deps,
    );
    expect(fake.calls).toHaveLength(0);
    const { rows } = await adminPool.query(
      `SELECT embedding, embedding_model, embedding_updated_at FROM memories WHERE id = $1`,
      [saved.memory.id],
    );
    expect(rows[0].embedding).toBeNull();
    expect(rows[0].embedding_model).toBeNull();
    expect(rows[0].embedding_updated_at).toBeNull();
  });

  it("quota caps: workspace max 5 / user max 3 with matching relevance", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    await adminPool.query(
      `UPDATE projects SET default_tags = '{quota}' WHERE id = $1`,
      [seed.projectPersonal.id],
    );

    // Clear prior workspace lessons for a clean count signal
    await adminPool.query(
      `UPDATE memories SET status = 'archived'
       WHERE workspace_id = $1 AND scope = 'workspace' AND status = 'active'`,
      [seed.wsPersonal.id],
    );
    await adminPool.query(
      `UPDATE memories SET status = 'archived'
       WHERE scope = 'user' AND owner_user_id = $1 AND status = 'active'`,
      [seed.userPersonal.id],
    );

    for (let i = 0; i < 7; i++) {
      await adminPool.query(
        `INSERT INTO memories (
           scope, workspace_id, project_id, owner_user_id,
           title, content, tags, source_agent, content_hash, pinned
         ) VALUES (
           'workspace', $1, NULL, $2, $3, $4, '{quota}', 'seed', $5, false
         )`,
        [
          seed.wsPersonal.id,
          seed.userPersonal.id,
          `WS quota ${i}`,
          `workspace lesson body ${i}`,
          contentHash(`WS quota ${i}`, `workspace lesson body ${i}`),
        ],
      );
    }
    for (let i = 0; i < 5; i++) {
      await adminPool.query(
        `INSERT INTO memories (
           scope, workspace_id, project_id, owner_user_id,
           title, content, tags, source_agent, content_hash, pinned
         ) VALUES (
           'user', NULL, NULL, $1, $2, $3, '{quota}', 'seed', $4, false
         )`,
        [
          seed.userPersonal.id,
          `User quota ${i}`,
          `user lesson body ${i}`,
          contentHash(`User quota ${i}`, `user lesson body ${i}`),
        ],
      );
    }

    const brief = await memoryOps.getBrief(
      appPool,
      auth,
      {
        project_slug: "ws_personal",
        include_personal_lessons: true,
        max_tokens: 2000,
      },
      deps,
    );

    expect(brief.items.filter((i) => i.scope === "workspace").length).toBeLessThanOrEqual(
      5,
    );
    expect(brief.items.filter((i) => i.scope === "user").length).toBeLessThanOrEqual(
      3,
    );
    expect(brief.omitted_lessons_count).toBeGreaterThanOrEqual(7 + 5 - 5 - 3);

    await adminPool.query(
      `UPDATE projects SET default_tags = '{}' WHERE id = $1`,
      [seed.projectPersonal.id],
    );
  });

  it("can store a halfvec literal (sanity)", async () => {
    const vec = new Array(1536).fill(0);
    vec[0] = 1;
    await withTenantTx(
      appPool,
      await authenticateBearer(
        appPool,
        `Bearer ${seed.keys.personalReadWrite}`,
      ),
      async (client) => {
        const { rows } = await client.query(
          `SELECT $1::halfvec(1536) IS NOT NULL AS ok`,
          [toVectorLiteral(vec)],
        );
        expect(rows[0].ok).toBe(true);
      },
    );
  });
});
