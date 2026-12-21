import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  contentHash,
  resetEmbeddingColumnCache,
  toVectorLiteral,
  type EmbeddingProvider,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";
import {
  parseBackfillArgs,
  runBackfill,
} from "../scripts/lib/backfill-embeddings.js";

class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions = 1536;
  calls = 0;

  constructor(model = "openai/text-embedding-3-small") {
    this.model = model;
  }

  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    return texts.map((_, i) => {
      const vec = new Array(this.dimensions).fill(0);
      vec[0] = 0.1 + i * 0.01;
      return vec;
    });
  }
}

describe("backfill-embeddings integration (real Postgres)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;

  beforeAll(async () => {
    await resetAndMigrate();
    resetEmbeddingColumnCache();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("updates NULL and stale-model rows; leaves matching rows; skips mode=none; dry-run", async () => {
    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'standard' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
    // company workspace stays embeddings_mode=none

    const provider = new FakeEmbeddingProvider();

    const nullMem = await adminPool.query(
      `
      INSERT INTO memories (
        scope, workspace_id, project_id, owner_user_id,
        title, content, tags, source_agent, content_hash
      ) VALUES (
        'workspace', $1, NULL, $2,
        'Needs embed', 'null embedding row', '{backfill}', 'test', $3
      )
      RETURNING id
      `,
      [
        seed.wsPersonal.id,
        seed.userPersonal.id,
        contentHash("Needs embed", "null embedding row"),
      ],
    );

    const staleVec = new Array(1536).fill(0);
    staleVec[5] = 1;
    const staleMem = await adminPool.query(
      `
      INSERT INTO memories (
        scope, workspace_id, project_id, owner_user_id,
        title, content, tags, source_agent, content_hash,
        embedding, embedding_model, embedding_updated_at
      ) VALUES (
        'workspace', $1, NULL, $2,
        'Stale model', 'stale embedding row', '{backfill}', 'test', $3,
        $4::halfvec(1536), 'other/model', now() - interval '1 day'
      )
      RETURNING id
      `,
      [
        seed.wsPersonal.id,
        seed.userPersonal.id,
        contentHash("Stale model", "stale embedding row"),
        toVectorLiteral(staleVec),
      ],
    );

    const freshVec = new Array(1536).fill(0);
    freshVec[7] = 1;
    const freshMem = await adminPool.query(
      `
      INSERT INTO memories (
        scope, workspace_id, project_id, owner_user_id,
        title, content, tags, source_agent, content_hash,
        embedding, embedding_model, embedding_updated_at
      ) VALUES (
        'workspace', $1, NULL, $2,
        'Fresh model', 'already current', '{backfill}', 'test', $3,
        $4::halfvec(1536), $5, now() - interval '1 hour'
      )
      RETURNING id, embedding_updated_at
      `,
      [
        seed.wsPersonal.id,
        seed.userPersonal.id,
        contentHash("Fresh model", "already current"),
        toVectorLiteral(freshVec),
        provider.model,
      ],
    );
    const freshUpdatedAt = freshMem.rows[0].embedding_updated_at;

    // mode=none workspace row must be ignored
    await adminPool.query(
      `
      INSERT INTO memories (
        scope, workspace_id, project_id, owner_user_id,
        title, content, tags, source_agent, content_hash
      ) VALUES (
        'workspace', $1, NULL, $2,
        'Company none', 'should skip', '{backfill}', 'test', $3
      )
      `,
      [
        seed.wsCompany.id,
        seed.userCompany.id,
        contentHash("Company none", "should skip"),
      ],
    );

    const dryArgs = parseBackfillArgs([
      "--dry-run",
      "--workspace",
      seed.wsPersonal.slug,
      "--batch-size",
      "16",
    ]);
    const dry = await runBackfill(adminPool, {
      provider,
      workspaceSlug: dryArgs.workspaceSlug,
      batchSize: dryArgs.batchSize,
      dryRun: dryArgs.dryRun,
      log: () => {},
    });
    expect(dry.workspaces).toBe(1);
    expect(dry.scanned).toBeGreaterThanOrEqual(2);
    expect(dry.updated).toBe(0);
    expect(provider.calls).toBe(0);

    const { rows: stillNull } = await adminPool.query(
      `SELECT embedding FROM memories WHERE id = $1`,
      [nullMem.rows[0].id],
    );
    expect(stillNull[0].embedding).toBeNull();

    const summary = await runBackfill(adminPool, {
      provider,
      workspaceSlug: seed.wsPersonal.slug,
      batchSize: 16,
      dryRun: false,
      log: () => {},
    });

    expect(summary.workspaces).toBe(1);
    expect(summary.updated).toBeGreaterThanOrEqual(2);
    expect(summary.failed).toBe(0);
    expect(provider.calls).toBeGreaterThan(0);

    const { rows: after } = await adminPool.query(
      `
      SELECT id, embedding IS NOT NULL AS has_emb, embedding_model
      FROM memories
      WHERE id = ANY($1::uuid[])
      `,
      [[nullMem.rows[0].id, staleMem.rows[0].id, freshMem.rows[0].id]],
    );
    const byId = new Map(after.map((r) => [r.id as string, r]));
    expect(byId.get(nullMem.rows[0].id)?.has_emb).toBe(true);
    expect(byId.get(nullMem.rows[0].id)?.embedding_model).toBe(provider.model);
    expect(byId.get(staleMem.rows[0].id)?.embedding_model).toBe(provider.model);
    expect(byId.get(freshMem.rows[0].id)?.embedding_model).toBe(provider.model);

    const { rows: freshAfter } = await adminPool.query(
      `SELECT embedding_updated_at FROM memories WHERE id = $1`,
      [freshMem.rows[0].id],
    );
    expect(new Date(freshAfter[0].embedding_updated_at).getTime()).toBe(
      new Date(freshUpdatedAt).getTime(),
    );

    // Idempotent second run: matching-model rows untouched / not re-updated
    const callsBefore = provider.calls;
    const again = await runBackfill(adminPool, {
      provider,
      workspaceSlug: seed.wsPersonal.slug,
      batchSize: 16,
      dryRun: false,
      log: () => {},
    });
    expect(again.scanned).toBe(0);
    expect(again.updated).toBe(0);
    expect(provider.calls).toBe(callsBefore);

    // mode=none workspace skipped even without --workspace filter
    const companyOnly = await runBackfill(adminPool, {
      provider,
      workspaceSlug: seed.wsCompany.slug,
      dryRun: false,
      log: () => {},
    });
    expect(companyOnly.workspaces).toBe(0);

    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
  });

  it("backfills active scope=user lessons when no --workspace; skips with --workspace; idempotent", async () => {
    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'standard' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
    // company workspace stays embeddings_mode=none — company-only members gated out

    const provider = new FakeEmbeddingProvider("openai/text-embedding-3-small");

    const eligibleUser = await adminPool.query(
      `
      INSERT INTO memories (
        scope, workspace_id, project_id, owner_user_id,
        title, content, tags, source_agent, content_hash
      ) VALUES (
        'user', NULL, NULL, $1,
        'User lesson needs embed', 'personal preference null emb', '{backfill,user}',
        'test', $2
      )
      RETURNING id
      `,
      [
        seed.userPersonal.id,
        contentHash(
          "User lesson needs embed",
          "personal preference null emb",
        ),
      ],
    );

    const gatedUser = await adminPool.query(
      `
      INSERT INTO memories (
        scope, workspace_id, project_id, owner_user_id,
        title, content, tags, source_agent, content_hash
      ) VALUES (
        'user', NULL, NULL, $1,
        'Gated user lesson', 'owner only in mode=none workspace', '{backfill,user}',
        'test', $2
      )
      RETURNING id
      `,
      [
        seed.userCompany.id,
        contentHash(
          "Gated user lesson",
          "owner only in mode=none workspace",
        ),
      ],
    );

    const scoped = await runBackfill(adminPool, {
      provider,
      workspaceSlug: seed.wsPersonal.slug,
      batchSize: 16,
      dryRun: false,
      log: () => {},
    });
    expect(scoped.userLessonsScanned).toBe(0);
    expect(scoped.userLessonsUpdated).toBe(0);

    const { rows: stillNullAfterWorkspace } = await adminPool.query(
      `SELECT embedding FROM memories WHERE id = $1`,
      [eligibleUser.rows[0].id],
    );
    expect(stillNullAfterWorkspace[0].embedding).toBeNull();

    const logs: string[] = [];
    const first = await runBackfill(adminPool, {
      provider,
      batchSize: 16,
      dryRun: false,
      log: (m) => logs.push(m),
    });

    expect(first.userLessonsScanned).toBeGreaterThanOrEqual(1);
    expect(first.userLessonsUpdated).toBeGreaterThanOrEqual(1);
    expect(first.failed).toBe(0);
    expect(logs.some((l) => l.startsWith("user-lessons "))).toBe(true);

    const { rows: afterFirst } = await adminPool.query(
      `
      SELECT id, embedding IS NOT NULL AS has_emb, embedding_model
      FROM memories
      WHERE id = ANY($1::uuid[])
      `,
      [[eligibleUser.rows[0].id, gatedUser.rows[0].id]],
    );
    const byId = new Map(afterFirst.map((r) => [r.id as string, r]));
    expect(byId.get(eligibleUser.rows[0].id)?.has_emb).toBe(true);
    expect(byId.get(eligibleUser.rows[0].id)?.embedding_model).toBe(
      provider.model,
    );
    expect(byId.get(gatedUser.rows[0].id)?.has_emb).toBe(false);

    const callsBefore = provider.calls;
    const again = await runBackfill(adminPool, {
      provider,
      batchSize: 16,
      dryRun: false,
      log: () => {},
    });
    expect(again.userLessonsScanned).toBe(0);
    expect(again.userLessonsUpdated).toBe(0);
    expect(again.updated).toBe(0);
    expect(provider.calls).toBe(callsBefore);

    await adminPool.query(
      `UPDATE workspaces SET embeddings_mode = 'none' WHERE id = $1`,
      [seed.wsPersonal.id],
    );
  });
});
