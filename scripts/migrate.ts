#!/usr/bin/env tsx
/**
 * Apply db/migrations/*.sql in lexicographic order against DATABASE_URL.
 * Zero dependency on Vercel or Neon CLI.
 */
import pg from "pg";
import {
  applyMigrations,
  defaultMigrationsDir,
  ensureAppRole,
} from "./lib/migrate.js";

const databaseUrl = process.env["DATABASE_URL"];
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

async function main(): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const appPassword = process.env["ENGRAM_APP_PASSWORD"]?.trim();
    if (appPassword) {
      await ensureAppRole(client, appPassword, (message) =>
        console.log(message),
      );
    }
    const result = await applyMigrations({
      client,
      migrationsDir: defaultMigrationsDir(),
      log: (message) => console.log(message),
    });
    console.log(
      `migrations complete (applied=${result.applied.length}, skipped=${result.skipped.length})`,
    );
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
