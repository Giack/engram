import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EngramError,
  archiveExpiredMemories,
  authenticateBearer,
  getWorkspace,
  listMemories,
  memoryOps,
  resetHnswIterativeScanCache,
  resetPgTrgmCache,
  updateMemory,
  updateWorkspace,
  type AuthContext,
  type EmbeddingProvider,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

function unitVec(seed: number, dims = 1536): number[] {
  const v = new Array<number>(dims).fill(0);
  v[seed % dims] = 1;
  return v;
}

function similarVec(angleRad: number, dims = 1536): number[] {
  const v = new Array<number>(dims).fill(0);
  v[0] = Math.cos(angleRad);
  v[1] = Math.sin(angleRad);
  return v;
}

describe("memory intelligence (v0.3.0 core + RLS)", () => {
  let admin: Pool;
  let app: Pool;
  let seed: SeedResult;
  let ownerAuth: AuthContext;
  let memberAuth: AuthContext;

  beforeAll(() => {
    admin = createAdminPool();
    app = createAppPool();
  });

  afterAll(async () => {
    await admin.end();
    await app.end();
  });

  beforeEach(async () => {
    resetPgTrgmCache();
    resetHnswIterativeScanCache();
    await resetAndMigrate();
    seed = await seedFixtures(admin);
    ownerAuth = await authenticateBearer(
      app,
      `Bearer ${seed.keys.personalReadWrite}`,
    );
    memberAuth = {
      ...(await authenticateBearer(
        app,
        `Bearer ${seed.keys.companyReadWriteNoUserWrite}`,
      )),
      role: "member",
    };
  });

  it("blocks, redacts, or skips secrets according to workspace policy", async () => {
    const fakeSecret = `${"ghp"}${"_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`;

    // Default policy is 'block'
    const wsDefault = await getWorkspace(app, ownerAuth);
    expect(wsDefault.workspace.secret_scan_mode).toBe("block");

    let caught: unknown;
    try {
      await memoryOps.upsertContext(app, ownerAuth, {
        project_slug: seed.projectPersonal.slug,
        key: "secrets/test",
        title: "Secret context",
        content: `token=${fakeSecret}`,
        tags: ["ops"],
        source_agent: "test",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EngramError);
    expect((caught as EngramError).code).toBe("secret_detected");
    expect((caught as EngramError).status).toBe(422);
    expect((caught as EngramError).message).not.toContain(fakeSecret);

    // saveLesson is also blocked
    await expect(
      memoryOps.saveLesson(app, ownerAuth, {
        scope: "workspace",
        title: "Secret lesson",
        content: `token=${fakeSecret}`,
        tags: ["ops"],
        source_agent: "test",
      }),
    ).rejects.toMatchObject({ code: "secret_detected", status: 422 });

    // Non-admin cannot change secret_scan_mode
    await expect(
      updateWorkspace(app, memberAuth, { secret_scan_mode: "off" }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });

    // Switch to 'redact'
    await updateWorkspace(app, ownerAuth, { secret_scan_mode: "redact" });
    const redactedCtx = await memoryOps.upsertContext(app, ownerAuth, {
      project_slug: seed.projectPersonal.slug,
      key: "secrets/redacted",
      title: "Redacted context",
      content: `token=${fakeSecret}`,
      tags: ["ops"],
      source_agent: "test",
    });
    expect(redactedCtx.redacted_secrets).toEqual(["github_token"]);
    expect(redactedCtx.memory.content).toBe("token=[REDACTED:github_token]");
    expect(redactedCtx.memory.content).not.toContain(fakeSecret);

    // Dashboard updateMemory also applies secret guardrail
    const redactedUpdate = await updateMemory(app, ownerAuth, {
      memory_id: redactedCtx.memory.id,
      content: `rotated=${fakeSecret}`,
    });
    expect(redactedUpdate.redacted_secrets).toEqual(["github_token"]);
    expect(redactedUpdate.memory.content).toBe("rotated=[REDACTED:github_token]");

    // Switch to 'off'
    await updateWorkspace(app, ownerAuth, { secret_scan_mode: "off" });
    const offCtx = await memoryOps.upsertContext(app, ownerAuth, {
      project_slug: seed.projectPersonal.slug,
      key: "secrets/off",
      title: "Unscanned note",
      content: `token=${fakeSecret}`,
      tags: ["ops"],
      source_agent: "test",
    });
    expect(offCtx.redacted_secrets).toBeUndefined();
    expect(offCtx.memory.content).toContain(fakeSecret);
  });

  it("detects near-duplicate lessons via trigram, auto-dedupes, and supports supersedes_id", async () => {
    const first = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Always use git rebase instead of merge commits",
      content: "Keep linear history by rebasing feature branches onto main.",
      tags: ["git"],
      source_agent: "test",
    });
    expect(first.deduped).toBe(false);
    expect(first.similar_memories).toBeUndefined();

    // warn mode returns similar_memories and still inserts
    const second = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Always use git rebase instead of merge",
      content: "Keep linear history by rebasing branches onto main.",
      tags: ["git"],
      source_agent: "test",
      dedupe: "warn",
    });
    expect(second.deduped).toBe(false);
    expect(second.similar_memories?.length).toBeGreaterThan(0);
    expect(second.similar_memories?.[0]?.method).toBe("trigram");
    expect(second.similar_memories?.[0]?.id).toBe(first.memory.id);

    // auto mode returns existing memory without creating a duplicate
    const auto = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Always use git rebase instead of merge commits!",
      content: "Keep linear history by rebasing feature branches onto main.",
      tags: ["git"],
      source_agent: "test",
      dedupe: "auto",
    });
    expect(auto.deduped).toBe(true);
    expect(auto.memory.id).toBe(first.memory.id);

    // off mode skips similarity check
    const off = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Always use git rebase instead of merge commits please",
      content: "Rebase branches onto main for linear history.",
      tags: ["git"],
      source_agent: "test",
      dedupe: "off",
    });
    expect(off.deduped).toBe(false);
    expect(off.similar_memories).toBeUndefined();

    // supersedes_id replaces the old lesson cleanly
    const replacement = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Always use git rebase instead of merge commits (v2)",
      content: "Rebase feature branches and squash fixups before merging.",
      tags: ["git"],
      source_agent: "test",
      dedupe: "auto",
      supersedes_id: first.memory.id,
    });
    expect(replacement.deduped).toBe(false);
    expect(replacement.superseded_id).toBe(first.memory.id);

    const oldRow = await admin.query<{ status: string; superseded_by: string }>(
      `SELECT status, superseded_by FROM memories WHERE id = $1`,
      [first.memory.id],
    );
    expect(oldRow.rows[0]?.status).toBe("superseded");
    expect(oldRow.rows[0]?.superseded_by).toBe(replacement.memory.id);
  });

  it("detects near-duplicate lessons via vector cosine when embeddings are enabled", async () => {
    await admin.query(
      `UPDATE workspaces SET embeddings_mode = 'zero_retention' WHERE id = $1`,
      [seed.wsPersonal.id],
    );

    let call = 0;
    const fakeEmbedder: EmbeddingProvider = {
      model: "fake-embed-1536",
      dimensions: 1536,
      async embed() {
        call += 1;
        if (call === 1) return [similarVec(0)];
        // Very close vector (cos ~ 0.995)
        return [similarVec(0.1)];
      },
    };

    const first = await memoryOps.saveLesson(
      app,
      ownerAuth,
      {
        scope: "workspace",
        title: "Use transaction local config",
        content: "Always pass true as the third argument to set_config.",
        tags: ["postgres"],
        source_agent: "test",
      },
      { embeddings: fakeEmbedder },
    );
    expect(first.deduped).toBe(false);

    const second = await memoryOps.saveLesson(
      app,
      ownerAuth,
      {
        scope: "workspace",
        title: "PgBouncer safe session GUCs",
        content: "Avoid non-local SET statements inside pooled transactions.",
        tags: ["postgres"],
        source_agent: "test",
        dedupe: "auto",
      },
      { embeddings: fakeEmbedder },
    );
    expect(second.deduped).toBe(true);
    expect(second.memory.id).toBe(first.memory.id);
    expect(second.similar_memories?.[0]?.method).toBe("vector");
    expect(second.similar_memories?.[0]?.similarity).toBeGreaterThan(0.95);
  });

  it("enforces lazy TTL expiration, archiveExpiredMemories, and revives expired keys", async () => {
    const pastIso = new Date(Date.now() - 3600_000).toISOString();
    const soonIso = new Date(Date.now() + 2 * 86_400_000).toISOString();

    const expiredCtx = await memoryOps.upsertContext(app, ownerAuth, {
      project_slug: seed.projectPersonal.slug,
      key: "incident/old",
      title: "Expired incident alpha",
      content: "temporary outage note zebra",
      tags: ["incident"],
      source_agent: "test",
      memory_type: "incident",
      expires_at: pastIso,
    });
    expect(expiredCtx.memory.expires_at).toBeInstanceOf(Date);
    expect(expiredCtx.memory.memory_type).toBe("incident");

    const soonLesson = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Expiring sprint note",
      content: "Freeze deploys before friday release",
      tags: ["release"],
      source_agent: "test",
      memory_type: "note",
      expires_at: soonIso,
    });

    const ttlLesson = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Short TTL note",
      content: "Temporary verification flag enabled",
      tags: ["ops"],
      source_agent: "test",
      ttl_seconds: 3600,
    });
    expect(ttlLesson.memory.expires_at).toBeInstanceOf(Date);

    // Expired memory hidden from brief, search, get, and listMemories
    const brief = await memoryOps.getBrief(app, ownerAuth, {
      project_slug: seed.projectPersonal.slug,
      detail: "full",
    });
    expect(brief.items.map((i) => i.id)).not.toContain(expiredCtx.memory.id);

    const searchDefault = await memoryOps.search(app, ownerAuth, {
      query: "zebra",
    });
    expect(searchDefault.hits).toEqual([]);

    const searchWithExpired = await memoryOps.search(app, ownerAuth, {
      query: "zebra",
      include_expired: true,
    });
    expect(searchWithExpired.hits.map((h) => h.id)).toContain(
      expiredCtx.memory.id,
    );

    const got = await memoryOps.get(app, ownerAuth, {
      ids: [expiredCtx.memory.id],
    });
    expect(got.memories).toEqual([]);

    const listDefault = await listMemories(app, ownerAuth, {});
    expect(listDefault.memories.map((m) => m.id)).not.toContain(
      expiredCtx.memory.id,
    );

    const listExpiring = await listMemories(app, ownerAuth, {
      expiring_within_days: 3,
    });
    expect(listExpiring.memories.map((m) => m.id)).toContain(
      soonLesson.memory.id,
    );
    expect(listExpiring.memories.map((m) => m.id)).toContain(
      ttlLesson.memory.id,
    );

    // Reviving an expired context key clears old expires_at when omitted
    const revived = await memoryOps.upsertContext(app, ownerAuth, {
      project_slug: seed.projectPersonal.slug,
      key: "incident/old",
      title: "Expired incident alpha",
      content: "temporary outage note zebra",
      tags: ["incident"],
      source_agent: "test",
    });
    expect(revived.revised).toBe(true);
    expect(revived.memory.expires_at).toBeNull();

    // Insert another expired lesson and archive it with archiveExpiredMemories
    const expLesson = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Old expired lesson",
      content: "Will be archived by cleanup",
      tags: ["cleanup"],
      source_agent: "test",
      expires_at: pastIso,
    });
    const archived = await archiveExpiredMemories(app, ownerAuth);
    expect(archived.archived_count).toBe(1);

    const check = await admin.query<{ status: string }>(
      `SELECT status FROM memories WHERE id = $1`,
      [expLesson.memory.id],
    );
    expect(check.rows[0]?.status).toBe("archived");
  });

  it("supports structured search filters, recency decay, stale filter, and last_hit_at debounce", async () => {
    const fresh = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Fresh decision on queue",
      content: "Use Postgres job queue for background retries",
      tags: ["arch"],
      source_agent: "test",
      memory_type: "decision",
    });
    const stale = await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Old note on queue",
      content: "Use Postgres job queue for simple retries",
      tags: ["arch"],
      source_agent: "test",
      memory_type: "note",
    });
    // Backdate stale lesson by 120 days
    await admin.query(
      `UPDATE memories SET updated_at = now() - interval '120 days' WHERE id = $1`,
      [stale.memory.id],
    );

    // Filter by memory_type
    const onlyDecisions = await memoryOps.search(app, ownerAuth, {
      query: "queue",
      memory_type: "decision",
    });
    expect(onlyDecisions.hits.map((h) => h.id)).toEqual([fresh.memory.id]);

    // Filter by updated_after
    const recentOnly = await memoryOps.search(app, ownerAuth, {
      query: "queue",
      updated_after: new Date(Date.now() - 7 * 86_400_000).toISOString(),
    });
    expect(recentOnly.hits.map((h) => h.id)).toEqual([fresh.memory.id]);

    // Filter by updated_before
    const oldOnly = await memoryOps.search(app, ownerAuth, {
      query: "queue",
      updated_before: new Date(Date.now() - 30 * 86_400_000).toISOString(),
    });
    expect(oldOnly.hits.map((h) => h.id)).toEqual([stale.memory.id]);

    // Unfiltered search ranks fresh above stale due to recency decay
    const both = await memoryOps.search(app, ownerAuth, { query: "queue" });
    expect(both.hits.map((h) => h.id)).toEqual([fresh.memory.id, stale.memory.id]);
    expect(both.hits[0]!.score).toBeGreaterThan(both.hits[1]!.score);

    // Dashboard stale_days filter finds the 120-day-old lesson
    const staleList = await listMemories(app, ownerAuth, { stale_days: 60 });
    expect(staleList.memories.map((m) => m.id)).toEqual([stale.memory.id]);

    // Also add an irrelevant lesson to confirm omitted_lessons_count stays exact
    await memoryOps.saveLesson(app, ownerAuth, {
      scope: "workspace",
      title: "Unrelated frontend tip",
      content: "Use semantic HTML landmarks",
      tags: ["frontend"],
      source_agent: "test",
    });

    // getBrief sets last_hit_at once, and an immediate second call does not update it
    const brief1 = await memoryOps.getBrief(app, ownerAuth, {
      project_slug: seed.projectPersonal.slug,
      tags: ["arch"],
    });
    expect(brief1.omitted_lessons_count).toBe(1);

    const hit1 = await admin.query<{ last_hit_at: Date | null }>(
      `SELECT last_hit_at FROM memories WHERE id = $1`,
      [fresh.memory.id],
    );
    expect(hit1.rows[0]?.last_hit_at).not.toBeNull();

    await new Promise((r) => setTimeout(r, 30));

    await memoryOps.getBrief(app, ownerAuth, {
      project_slug: seed.projectPersonal.slug,
      tags: ["arch"],
    });
    const hit2 = await admin.query<{ last_hit_at: Date | null }>(
      `SELECT last_hit_at FROM memories WHERE id = $1`,
      [fresh.memory.id],
    );
    expect(hit2.rows[0]?.last_hit_at?.getTime()).toBe(
      hit1.rows[0]?.last_hit_at?.getTime(),
    );
  });

  it("handles hnsw.iterative_scan check cleanly without aborting tx", async () => {
    await admin.query(
      `UPDATE workspaces SET embeddings_mode = 'zero_retention' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
    const fakeEmbedder: EmbeddingProvider = {
      model: "fake-embed-1536",
      dimensions: 1536,
      async embed() {
        return [unitVec(0)];
      },
    };
    const res = await memoryOps.search(
      app,
      ownerAuth,
      { query: "personal" },
      { embeddings: fakeEmbedder },
    );
    expect(Array.isArray(res.hits)).toBe(true);
  });
});
