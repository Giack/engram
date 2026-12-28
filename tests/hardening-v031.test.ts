import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  EngramError,
  ProjectArchivedError,
  authenticateBearer,
  memoryOps,
  projectAccessMode,
  sha256Hex,
  withTenantTx,
  type EmbeddingProvider,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  mintApiKeyRaw,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

describe("projectAccessMode", () => {
  it("discriminates null / empty / allowlist", () => {
    expect(projectAccessMode(null)).toEqual({ kind: "all" });
    expect(projectAccessMode(undefined)).toEqual({ kind: "all" });
    expect(projectAccessMode([])).toEqual({ kind: "none" });
    expect(projectAccessMode(["a", "b"])).toEqual({
      kind: "allowlist",
      ids: ["a", "b"],
    });
  });
});

describe("Hardening v0.3.1 — allowlist, archive, concurrency, embeddings", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let projectAId: string;
  let projectBId: string;
  let projectASlug: string;
  let projectBSlug: string;
  let scopedKey: string;
  let emptyAllowlistKey: string;
  let archivedSlug: string;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    projectASlug = "allowed-app";
    projectBSlug = "other-app";
    archivedSlug = "archived-app";

    const projectA = await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name)
       VALUES ($1, $2, 'Allowed App') RETURNING id`,
      [seed.wsPersonal.id, projectASlug],
    );
    projectAId = projectA.rows[0].id as string;

    const projectB = await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name)
       VALUES ($1, $2, 'Other App') RETURNING id`,
      [seed.wsPersonal.id, projectBSlug],
    );
    projectBId = projectB.rows[0].id as string;

    await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name, archived_at)
       VALUES ($1, $2, 'Archived App', now())`,
      [seed.wsPersonal.id, archivedSlug],
    );

    const owner = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    await memoryOps.upsertContext(appPool, owner, {
      project_slug: projectASlug,
      key: "status/current",
      title: "A status",
      content: "secret project A alpha context",
      tags: ["core"],
      source_agent: "hardening",
    });
    await memoryOps.upsertContext(appPool, owner, {
      project_slug: projectBSlug,
      key: "status/current",
      title: "B status",
      content: "secret project B beta context",
      tags: ["core"],
      source_agent: "hardening",
    });
    await memoryOps.saveLesson(appPool, owner, {
      title: "Workspace lesson shared",
      content: "workspace lesson visible to all keys",
      tags: ["shared"],
      source_agent: "hardening",
    });

    scopedKey = mintApiKeyRaw("eng_scoped");
    emptyAllowlistKey = mintApiKeyRaw("eng_empty");

    await adminPool.query(
      `INSERT INTO api_keys (
         workspace_id, user_id, name, key_prefix, key_hash, permissions,
         allowed_project_ids, allow_user_lessons_read, allow_user_lessons_write
       ) VALUES ($1, $2, 'scoped', 'eng_scoped', $3, '{read,write}',
                 ARRAY[$4::uuid], true, false)`,
      [seed.wsPersonal.id, seed.userPersonal.id, sha256Hex(scopedKey), projectAId],
    );
    await adminPool.query(
      `INSERT INTO api_keys (
         workspace_id, user_id, name, key_prefix, key_hash, permissions,
         allowed_project_ids, allow_user_lessons_read, allow_user_lessons_write
       ) VALUES ($1, $2, 'empty', 'eng_empty', $3, '{read,write}',
                 '{}', true, false)`,
      [seed.wsPersonal.id, seed.userPersonal.id, sha256Hex(emptyAllowlistKey)],
    );
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  describe("1. allowedProjectIds bypass closed", () => {
    it("scoped key search without project_slug never leaks project B", async () => {
      const auth = await authenticateBearer(appPool, `Bearer ${scopedKey}`);
      const { hits } = await memoryOps.search(appPool, auth, {
        query: "secret project",
        limit: 25,
      });
      const projectHits = hits.filter((h) => h.scope === "project");
      expect(projectHits.every((h) => h.project_id === projectAId)).toBe(true);
      expect(projectHits.some((h) => h.project_id === projectBId)).toBe(false);
      expect(projectHits.some((h) => h.content.includes("beta"))).toBe(false);
    });

    it("scoped key cannot search project B by slug", async () => {
      const auth = await authenticateBearer(appPool, `Bearer ${scopedKey}`);
      await expect(
        memoryOps.search(appPool, auth, {
          query: "beta",
          project_slug: projectBSlug,
        }),
      ).rejects.toMatchObject({ code: "forbidden", status: 403 });
    });

    it("empty allowlist search returns no project-scoped hits", async () => {
      const auth = await authenticateBearer(
        appPool,
        `Bearer ${emptyAllowlistKey}`,
      );
      expect(auth.allowedProjectIds).toEqual([]);

      const withoutSlug = await memoryOps.search(appPool, auth, {
        query: "secret project",
        limit: 25,
      });
      expect(withoutSlug.hits.every((h) => h.scope !== "project")).toBe(true);

      await expect(
        memoryOps.search(appPool, auth, {
          query: "alpha",
          project_slug: projectASlug,
        }),
      ).rejects.toMatchObject({ code: "forbidden", status: 403 });
    });

    it("scoped and empty keys cannot archive project B memory", async () => {
      const { rows } = await adminPool.query<{ id: string }>(
        `SELECT id FROM memories
         WHERE project_id = $1 AND logical_key = 'status/current' AND status = 'active'`,
        [projectBId],
      );
      const memoryBId = rows[0]!.id;

      const scoped = await authenticateBearer(appPool, `Bearer ${scopedKey}`);
      await expect(
        memoryOps.archive(appPool, scoped, { memory_id: memoryBId }),
      ).rejects.toMatchObject({ code: "forbidden", status: 403 });

      const empty = await authenticateBearer(
        appPool,
        `Bearer ${emptyAllowlistKey}`,
      );
      await expect(
        memoryOps.archive(appPool, empty, { memory_id: memoryBId }),
      ).rejects.toMatchObject({ code: "forbidden", status: 403 });

      const stillActive = await adminPool.query(
        `SELECT status FROM memories WHERE id = $1`,
        [memoryBId],
      );
      expect(stillActive.rows[0].status).toBe("active");
    });
  });

  describe("2. archived projects blocked", () => {
    it("memory_get_brief / search / upsert fail with ProjectArchivedError", async () => {
      const auth = await authenticateBearer(
        appPool,
        `Bearer ${seed.keys.personalReadWrite}`,
      );

      await expect(
        memoryOps.getBrief(appPool, auth, {
          project_slug: archivedSlug,
          max_tokens: 500,
        }),
      ).rejects.toBeInstanceOf(ProjectArchivedError);

      await expect(
        memoryOps.search(appPool, auth, {
          query: "anything",
          project_slug: archivedSlug,
        }),
      ).rejects.toMatchObject({ code: "project_archived", status: 409 });

      await expect(
        memoryOps.upsertContext(appPool, auth, {
          project_slug: archivedSlug,
          key: "handoff/latest",
          title: "Should fail",
          content: "archived project must reject writes",
          source_agent: "hardening",
        }),
      ).rejects.toBeInstanceOf(ProjectArchivedError);

      // project_list with include_archived still works
      const { projects } = await memoryOps.projectList(appPool, auth, {
        include_archived: true,
      });
      expect(projects.some((p) => p.slug === archivedSlug)).toBe(true);
    });
  });

  describe("4. upsertContext concurrency + expected_version", () => {
    it("two concurrent upserts produce two ordered revisions without lost update", async () => {
      const auth = await authenticateBearer(
        appPool,
        `Bearer ${seed.keys.personalReadWrite}`,
      );
      const key = "handoff/latest";

      await memoryOps.upsertContext(appPool, auth, {
        project_slug: "ws_personal",
        key,
        title: "Handoff",
        content: "base handoff v0",
        source_agent: "agent-0",
      });

      const [a, b] = await Promise.all([
        memoryOps.upsertContext(appPool, auth, {
          project_slug: "ws_personal",
          key,
          title: "Handoff",
          content: "concurrent update from agent-A",
          source_agent: "agent-A",
        }),
        memoryOps.upsertContext(appPool, auth, {
          project_slug: "ws_personal",
          key,
          title: "Handoff",
          content: "concurrent update from agent-B",
          source_agent: "agent-B",
        }),
      ]);

      expect(a.memory.id).toBe(b.memory.id);
      expect(a.revised || a.created).toBeTruthy();
      expect(b.revised || b.created).toBeTruthy();

      const { rows: revs } = await withTenantTx(appPool, auth, (c) =>
        c.query(
          `SELECT content, source_agent, created_at
           FROM memory_revisions
           WHERE memory_id = $1
           ORDER BY created_at ASC`,
          [a.memory.id],
        ),
      );
      // base + the loser of the race = at least 2 revisions; both agents' contents preserved
      expect(revs.length).toBeGreaterThanOrEqual(2);

      const final = await withTenantTx(appPool, auth, (c) =>
        c.query(`SELECT content, source_agent FROM memories WHERE id = $1`, [
          a.memory.id,
        ]),
      );
      const finalContent = String(final.rows[0].content);
      expect(
        finalContent === "concurrent update from agent-A" ||
          finalContent === "concurrent update from agent-B",
      ).toBe(true);

      // Loser's content must appear in a revision (no silent overwrite)
      const revContents = revs.map((r) => String(r.content));
      const allContents = [...revContents, finalContent];
      expect(allContents).toContain("concurrent update from agent-A");
      expect(allContents).toContain("concurrent update from agent-B");
      expect(Math.max(a.version, b.version)).toBe(revs.length);
    });

    it("stale expected_version returns CONFLICT with current version/content", async () => {
      const auth = await authenticateBearer(
        appPool,
        `Bearer ${seed.keys.personalReadWrite}`,
      );
      const key = "decisions/conflict";

      const created = await memoryOps.upsertContext(appPool, auth, {
        project_slug: "ws_personal",
        key,
        title: "Decision",
        content: "version zero content",
        source_agent: "agent-0",
      });
      expect(created.version).toBe(0);

      const revised = await memoryOps.upsertContext(appPool, auth, {
        project_slug: "ws_personal",
        key,
        title: "Decision",
        content: "version one content",
        source_agent: "agent-1",
      });
      expect(revised.version).toBe(1);
      expect(revised.revised).toBe(true);

      let err: EngramError | undefined;
      try {
        await memoryOps.upsertContext(appPool, auth, {
          project_slug: "ws_personal",
          key,
          title: "Decision",
          content: "stale writer",
          source_agent: "agent-stale",
          expected_version: 0,
        });
      } catch (e) {
        err = e as EngramError;
      }
      expect(err).toBeInstanceOf(EngramError);
      expect(err).toMatchObject({ code: "conflict", status: 409 });
      const detail = err!.causeDetail as {
        current_version: number;
        memory: { content: string };
      };
      expect(detail.current_version).toBe(1);
      expect(detail.memory.content).toBe("version one content");
    });
  });

  describe("5. maybeEmbedText outside withTenantTx", () => {
    it("holds no DB connection while a slow embedding provider runs", async () => {
      const auth = await authenticateBearer(
        appPool,
        `Bearer ${seed.keys.personalReadWrite}`,
      );

      await adminPool.query(
        `UPDATE workspaces SET embeddings_mode = 'standard' WHERE id = $1`,
        [seed.wsPersonal.id],
      );

      let checkedOutDuringEmbed = -1;
      let embedEntered = false;
      const slow: EmbeddingProvider = {
        model: "test-model",
        dimensions: 1536,
        async embed() {
          embedEntered = true;
          await new Promise((r) => setTimeout(r, 50));
          checkedOutDuringEmbed = appPool.totalCount - appPool.idleCount;
          await new Promise((r) => setTimeout(r, 450));
          return [Array.from({ length: 1536 }, () => 0.01)];
        },
      };

      // Warm the pool so totalCount is stable.
      await withTenantTx(appPool, auth, async () => undefined);
      expect(appPool.idleCount).toBe(appPool.totalCount);

      // upsertContext embeds before withTenantTx (independent of halfvec).
      const result = await memoryOps.upsertContext(
        appPool,
        auth,
        {
          project_slug: "ws_personal",
          key: "status/embed-outside",
          title: "Embed outside tx",
          content: "embedding must not hold a tenant connection open",
          source_agent: "hardening",
        },
        { embeddings: slow },
      );

      expect(embedEntered).toBe(true);
      expect(checkedOutDuringEmbed).toBe(0);
      expect(result.created || result.revised).toBeTruthy();

      // saveLesson likewise embeds before opening the tx.
      checkedOutDuringEmbed = -1;
      embedEntered = false;
      await memoryOps.saveLesson(
        appPool,
        auth,
        {
          title: "Slow embed lesson",
          content: "lesson embedding outside transaction",
          tags: ["embed"],
          source_agent: "hardening",
        },
        { embeddings: slow },
      );
      expect(embedEntered).toBe(true);
      expect(checkedOutDuringEmbed).toBe(0);

      await adminPool.query(
        `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
        [seed.wsPersonal.id],
      );
    });
  });
});
