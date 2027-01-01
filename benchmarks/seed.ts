/**
 * Seed a clean Postgres (or embedded PGLite) with the benchmark dataset via @engram/core ops.
 */

import {
  applyMigrations,
  authenticateBearer,
  contentHash,
  defaultMigrationsDir,
  memoryOps,
  resetEmbeddingColumnCache,
  sha256Hex,
  type AuthContext,
  type DbPool,
  type EmbeddingProvider,
  type MemoryOpsDeps,
} from "@engram/core";
import { PgliteDbPool } from "../packages/cli/src/storage/pglite.js";
import {
  createAdminPool,
  createAppPool,
  mintApiKeyRaw,
  resetAndMigrate,
} from "../tests/helpers/db.js";
import type { BenchmarkMemory, Dataset } from "./types.js";

export interface SeededBenchmark {
  adminPool: DbPool;
  appPool: DbPool;
  workspaceId: string;
  userId: string;
  /** Full-access key (all projects). */
  fullKey: string;
  /** project_slug → allowlisted API key raw secret */
  allowlistKeys: Map<string, string>;
  /** project_slug → project uuid */
  projectIds: Map<string, string>;
  /** corpus_id → memory uuid (active rows only; expired still mapped) */
  corpusToId: Map<string, string>;
  deps: MemoryOpsDeps;
  authFull: AuthContext;
}

async function insertExpiredDirect(
  admin: DbPool,
  opts: {
    memory: BenchmarkMemory;
    workspaceId: string;
    userId: string;
    projectId: string | null;
  },
): Promise<string> {
  const { memory: m, workspaceId, userId, projectId } = opts;
  const hash = contentHash(m.title, m.content);
  const res = await admin.query(
    `INSERT INTO memories (
       scope, workspace_id, project_id, owner_user_id, logical_key,
       title, content, tags, source_agent, content_hash, memory_type,
       pinned, expires_at, status
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8::text[], 'benchmark', $9, $10,
       $11, $12::timestamptz, 'active'
     )
     RETURNING id`,
    [
      m.scope,
      m.scope === "user" ? null : workspaceId,
      m.scope === "project" ? projectId : null,
      userId,
      m.logical_key,
      m.title,
      m.content,
      m.tags,
      hash,
      m.memory_type,
      m.pinned ?? false,
      m.expires_at,
    ],
  );
  return String(res.rows[0]!.id);
}

async function populateSeeded(
  adminPool: DbPool,
  appPool: DbPool,
  dataset: Dataset,
  provider: EmbeddingProvider,
): Promise<SeededBenchmark> {
  const deps: MemoryOpsDeps = { embeddings: provider };

  const fullKey = mintApiKeyRaw("eng_bench");
  const allowlistKeys = new Map<string, string>();
  const projectIds = new Map<string, string>();
  const corpusToId = new Map<string, string>();

  const user = await adminPool.query(
    `INSERT INTO users (email) VALUES ('benchmark@example.com') RETURNING id`,
  );
  const userId = String(user.rows[0]!.id);

  const ws = await adminPool.query(
    `INSERT INTO workspaces (slug, name, plan, allow_personal_lessons_overlay, embeddings_mode)
     VALUES ($1, $2, 'pro', true, 'standard')
     RETURNING id`,
    [dataset.workspace_slug, dataset.workspace_name],
  );
  const workspaceId = String(ws.rows[0]!.id);

  await adminPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [workspaceId, userId],
  );

  for (const p of dataset.projects) {
    const row = await adminPool.query(
      `INSERT INTO projects (workspace_id, slug, name, repo_url, default_tags)
       VALUES ($1, $2, $3, $4, $5::text[])
       RETURNING id`,
      [workspaceId, p.slug, p.name, p.repo_url, p.default_tags],
    );
    projectIds.set(p.slug, String(row.rows[0]!.id));
  }

  await adminPool.query(
    `INSERT INTO api_keys (
       workspace_id, user_id, name, key_prefix, key_hash, permissions,
       allow_user_lessons_read, allow_user_lessons_write, allowed_project_ids
     ) VALUES ($1, $2, 'bench-full', 'eng_bench', $3, '{read,write}', true, true, NULL)`,
    [workspaceId, userId, sha256Hex(fullKey)],
  );

  for (const p of dataset.projects) {
    const raw = mintApiKeyRaw(`eng_${p.slug.slice(0, 8)}`);
    allowlistKeys.set(p.slug, raw);
    const pid = projectIds.get(p.slug)!;
    await adminPool.query(
      `INSERT INTO api_keys (
         workspace_id, user_id, name, key_prefix, key_hash, permissions,
         allow_user_lessons_read, allow_user_lessons_write, allowed_project_ids
       ) VALUES ($1, $2, $3, $4, $5, '{read,write}', true, true, $6::uuid[])`,
      [
        workspaceId,
        userId,
        `bench-${p.slug}`,
        raw.slice(0, 12),
        sha256Hex(raw),
        [pid],
      ],
    );
  }

  const authFull = await authenticateBearer(appPool, `Bearer ${fullKey}`);

  // Upsert active memories through public ops (embeddings + FTS).
  for (const m of dataset.memories) {
    if (m.expires_at) {
      const projectId = m.project_slug
        ? projectIds.get(m.project_slug) ?? null
        : null;
      const id = await insertExpiredDirect(adminPool, {
        memory: m,
        workspaceId,
        userId,
        projectId,
      });
      corpusToId.set(m.corpus_id, id);
      continue;
    }

    if (m.kind === "context") {
      if (!m.project_slug || !m.logical_key) {
        throw new Error(`context memory missing project/key: ${m.corpus_id}`);
      }
      const result = await memoryOps.upsertContext(
        appPool,
        authFull,
        {
          project_slug: m.project_slug,
          key: m.logical_key,
          title: m.title,
          content: m.content,
          tags: m.tags,
          source_agent: "benchmark",
          memory_type: m.memory_type,
          origin: m.origin ?? "agent",
        },
        deps,
      );
      corpusToId.set(m.corpus_id, result.memory.id);
    } else {
      let supersedesId: string | undefined;
      if (m.supersedes_corpus_id) {
        supersedesId = corpusToId.get(m.supersedes_corpus_id);
        if (!supersedesId) {
          throw new Error(
            `supersedes_corpus_id ${m.supersedes_corpus_id} not seeded before ${m.corpus_id}`,
          );
        }
      }
      const result = await memoryOps.saveLesson(
        appPool,
        authFull,
        {
          title: m.title,
          content: m.content,
          tags: m.tags,
          source_agent: "benchmark",
          pinned: m.pinned ?? false,
          memory_type: m.memory_type,
          scope: m.scope === "user" ? "user" : "workspace",
          dedupe: "off",
          origin: m.origin ?? "agent",
          ...(supersedesId ? { supersedes_id: supersedesId } : {}),
        },
        deps,
      );
      corpusToId.set(m.corpus_id, result.memory.id);
    }
  }

  // Backfill embeddings for expired rows too (still must not leak via search).
  for (const m of dataset.memories) {
    if (!m.expires_at) continue;
    const id = corpusToId.get(m.corpus_id);
    if (!id) continue;
    try {
      const [vec] = await provider.embed([`${m.title}\n${m.content}`]);
      if (!vec) continue;
      const literal = `[${vec.join(",")}]`;
      await adminPool.query(
        `UPDATE memories
         SET embedding = $2::halfvec(1536),
             embedding_model = $3,
             embedding_updated_at = now()
         WHERE id = $1`,
        [id, literal, provider.model],
      );
    } catch {
      // halfvec may be absent in some envs (e.g. PGLite) — FTS-only still valid
    }
  }

  return {
    adminPool,
    appPool,
    workspaceId,
    userId,
    fullKey,
    allowlistKeys,
    projectIds,
    corpusToId,
    deps,
    authFull,
  };
}

export async function seedBenchmark(
  dataset: Dataset,
  provider: EmbeddingProvider,
): Promise<SeededBenchmark> {
  resetEmbeddingColumnCache();
  await resetAndMigrate();

  const adminPool = createAdminPool();
  const appPool = createAppPool();
  try {
    return await populateSeeded(adminPool, appPool, dataset, provider);
  } catch (err) {
    await appPool.end().catch(() => {});
    await adminPool.end().catch(() => {});
    throw err;
  }
}

export async function seedBenchmarkPglite(
  dataset: Dataset,
  provider: EmbeddingProvider,
): Promise<SeededBenchmark> {
  resetEmbeddingColumnCache();
  const pool = new PgliteDbPool({ dataDir: "memory://" });
  try {
    await applyMigrations({
      client: pool,
      migrationsDir: defaultMigrationsDir(),
    });
    return await populateSeeded(pool, pool, dataset, provider);
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
}

export async function closeSeeded(seeded: SeededBenchmark): Promise<void> {
  await seeded.appPool.end();
  if (seeded.adminPool !== seeded.appPool) {
    await seeded.adminPool.end();
  }
}
