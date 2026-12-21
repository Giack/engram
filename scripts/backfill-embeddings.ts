#!/usr/bin/env tsx
/**
 * Idempotent backfill of memories.embedding (+ embedding_model) for active
 * rows whose workspace has embeddings_mode <> 'none'.
 *
 * Requires DATABASE_APP_URL (or DATABASE_URL) and an embedding credential
 * (EMBEDDING_API_KEY / ENGRAM_EMBEDDING_API_KEY / VERCEL_OIDC_TOKEN /
 * AI_GATEWAY_API_KEY / OPENAI_API_KEY) or EMBEDDING_BASE_URL for local TEI.
 *
 * Usage:
 *   pnpm backfill-embeddings -- [--dry-run] [--workspace <slug>] [--batch-size <n>]
 */
import pg from "pg";
import { embeddingProviderFromEnv } from "../packages/core/src/embeddings.js";
import {
  parseBackfillArgs,
  runBackfill,
} from "./lib/backfill-embeddings.js";

const databaseUrl =
  process.env["DATABASE_APP_URL"] ?? process.env["DATABASE_URL"];
if (!databaseUrl) {
  console.error("DATABASE_APP_URL or DATABASE_URL is required");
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
