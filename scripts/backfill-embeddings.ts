#!/usr/bin/env tsx
/**
 * Idempotent backfill of memories.embedding for active rows whose tenant
 * workspace has embeddings_mode <> 'none'.
 *
 * Requires DATABASE_APP_URL (or DATABASE_URL) and ENGRAM_EMBEDDING_API_KEY
 * or OPENAI_API_KEY. Skips cleanly when halfvec/embedding column is absent.
 */
import pg from "pg";
import {
  embeddingProviderFromEnv,
  toVectorLiteral,
} from "../packages/core/src/embeddings.js";

const databaseUrl =
  process.env["DATABASE_APP_URL"] ?? process.env["DATABASE_URL"];
if (!databaseUrl) {
  console.error("DATABASE_APP_URL or DATABASE_URL is required");
  process.exit(1);
}

const BATCH = Number(process.env["ENGRAM_EMBED_BACKFILL_BATCH"] ?? 32);

async function main() {
  const provider = embeddingProviderFromEnv();
  if (!provider) {
    console.error(
      "No embedding API key (set ENGRAM_EMBEDDING_API_KEY or OPENAI_API_KEY)",
    );
    process.exit(1);
  }

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
  try {
    const col = await pool.query<{ ok: boolean }>(
      `
      SELECT (
        to_regtype('halfvec') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'memories'
            AND column_name = 'embedding'
        )
      ) AS ok
      `,
    );
    if (!col.rows[0]?.ok) {
      console.log("embedding column unavailable; nothing to backfill");
      return;
    }

    let total = 0;
    for (;;) {
      const { rows } = await pool.query<{
        id: string;
        title: string;
        content: string;
      }>(
        `
        SELECT m.id, m.title, m.content
        FROM memories m
        WHERE m.status = 'active'
          AND m.embedding IS NULL
          AND (
            (
              m.scope IN ('project', 'workspace')
              AND EXISTS (
                SELECT 1 FROM workspaces w
                WHERE w.id = m.workspace_id
                  AND w.embeddings_mode <> 'none'
              )
            )
            OR (
              m.scope = 'user'
              AND EXISTS (
                SELECT 1
                FROM workspace_members wm
                JOIN workspaces w ON w.id = wm.workspace_id
                WHERE wm.user_id = m.owner_user_id
                  AND w.embeddings_mode <> 'none'
              )
            )
          )
        ORDER BY m.updated_at DESC
        LIMIT $1
        `,
        [BATCH],
      );

      if (rows.length === 0) break;

      const texts = rows.map((r) => `${r.title}\n${r.content}`);
      let vectors: number[][];
      try {
        vectors = await provider.embed(texts);
      } catch (err) {
        console.error("embed batch failed", err);
        process.exit(1);
      }

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const vec = vectors[i];
        if (!vec) continue;
        await pool.query(
          `UPDATE memories SET embedding = $2::halfvec(1536) WHERE id = $1 AND embedding IS NULL`,
          [row.id, toVectorLiteral(vec)],
        );
        total += 1;
      }
      console.log(`backfilled ${total} so far`);
    }

    console.log(`done; backfilled ${total} memories`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
