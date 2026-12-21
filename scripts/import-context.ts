#!/usr/bin/env tsx
/**
 * Phase 2 migration: Giack/context Markdown tree → Engram.
 *
 *   projects/<slug>.md           → project `<slug>` context (H2 → logical keys)
 *   projects/<slug>/<doc>.md     → project `<slug>` context under docs/<doc>
 *   profile.md                   → user personal lessons
 *   inbox.md                     → workspace lessons (dated bullets)
 *
 * Ignores README.md, supabase/, and hidden directories.
 *
 * Usage:
 *   pnpm import-context -- --source ./context [--dry-run]
 *
 * Env (real mode only):
 *   DATABASE_URL / DATABASE_APP_URL
 *   ENGRAM_API_KEY  — Bearer key for the target workspace
 */
import { Pool } from "pg";
import { authenticateBearer } from "@engram/core";
import {
  applyImport,
  formatDryRun,
  planImport,
  validateImportPlan,
} from "./lib/context-import.js";

function parseArgs(argv: string[]) {
  let source: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue; // pnpm forwards a bare "--"
    if (a === "--source") source = argv[++i];
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: import-context --source <dir> [--dry-run]\n" +
          "Requires DATABASE_APP_URL (or DATABASE_URL) and ENGRAM_API_KEY unless --dry-run.",
      );
      process.exit(0);
    }
  }
  if (!source) {
    console.error("--source <dir> is required");
    process.exit(1);
  }
  return { source, dryRun };
}

async function main() {
  const { source, dryRun } = parseArgs(process.argv.slice(2));
  const plan = planImport(source);
  const issues = validateImportPlan(plan);

  if (dryRun) {
    console.log(formatDryRun(plan));
    if (issues.length) process.exit(1);
    return;
  }

  if (issues.length) {
    console.error(formatDryRun(plan));
    process.exit(1);
  }

  const databaseUrl =
    process.env["DATABASE_APP_URL"] ?? process.env["DATABASE_URL"];
  const apiKey = process.env["ENGRAM_API_KEY"];
  if (!databaseUrl || !apiKey) {
    console.error(
      "DATABASE_APP_URL (or DATABASE_URL) and ENGRAM_API_KEY are required unless --dry-run",
    );
    process.exit(1);
  }

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const auth = await authenticateBearer(pool, `Bearer ${apiKey}`);
    const result = await applyImport(pool, auth, plan);

    console.log(
      `Ensured projects: ${result.projectsEnsured.join(", ") || "(none)"}`,
    );
    for (const c of result.context) {
      console.log(
        `upsert ${c.project_slug}/${c.key}: created=${c.created} revised=${c.revised}`,
      );
    }
    for (const l of result.workspaceLessons) {
      console.log(`workspace lesson "${l.title}": deduped=${l.deduped}`);
    }
    for (const l of result.userLessons) {
      console.log(`personal lesson "${l.title}": deduped=${l.deduped}`);
    }

    const created = result.context.filter((c) => c.created).length;
    const revised = result.context.filter((c) => c.revised).length;
    const noop = result.context.filter((c) => !c.created && !c.revised).length;
    const wsNew = result.workspaceLessons.filter((l) => !l.deduped).length;
    const wsDup = result.workspaceLessons.filter((l) => l.deduped).length;
    const uNew = result.userLessons.filter((l) => !l.deduped).length;
    const uDup = result.userLessons.filter((l) => l.deduped).length;
    console.log(
      `Summary: context created=${created} revised=${revised} unchanged=${noop}; ` +
        `workspace lessons new=${wsNew} deduped=${wsDup}; ` +
        `user lessons new=${uNew} deduped=${uDup}`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
