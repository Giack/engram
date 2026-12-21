#!/usr/bin/env tsx
/**
 * Idempotent backfill of memories.embedding (+ embedding_model) for active
 * rows whose workspace has embeddings_mode <> 'none', plus active
 * scope='user' lessons (workspace_id IS NULL) owned by members of those
 * workspaces — unless --workspace <slug> scopes the run to one workspace.
 *
 * Prefer DATABASE_URL (admin / BYPASSRLS). memories has FORCE ROW LEVEL
 * SECURITY; DATABASE_APP_URL without tenant GUCs cannot see cross-tenant or
 * user-scope rows. Falls back to DATABASE_APP_URL only if DATABASE_URL is unset.
 *
 * Requires an embedding credential (EMBEDDING_API_KEY /
 * ENGRAM_EMBEDDING_API_KEY / VERCEL_OIDC_TOKEN / AI_GATEWAY_API_KEY /
 * OPENAI_API_KEY) or EMBEDDING_BASE_URL for local TEI.
 *
 * Usage:
 *   pnpm backfill-embeddings -- [--dry-run] [--workspace <slug>] [--batch-size <n>]
 */
import pg from "pg";
import { embeddingProviderFromEnv } from "../packages/core/src/embeddings.js";
import {
  parseBackfillArgs,
  resolveBackfillDatabaseUrl,
  runBackfill,
} from "./lib/backfill-embeddings.js";

const databaseUrl = resolveBackfillDatabaseUrl();
if (!databaseUrl) {
  console.error("DATABASE_URL (preferred) or DATABASE_APP_URL is required");
  process.exit(1);
}

async function main() {
  const args = parseBackfillArgs(process.argv.slice(2));
  const provider = embeddingProviderFromEnv();
  if (!provider) {
    console.error(
      "No embedding provider configured (set an API key or EMBEDDING_BASE_URL)",
    );
    process.exit(1);
  }

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
  try {
    const summary = await runBackfill(pool, {
      provider,
      workspaceSlug: args.workspaceSlug,
      batchSize: args.batchSize,
      dryRun: args.dryRun,
    });
    if (summary.failed > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
