#!/usr/bin/env tsx
/**
 * Generic coding-agent memory importer for Engram.
 *
 * Usage:
 *   pnpm import-memories -- --source <path> [--from auto|claude-code|codex|grok-build|cursor|markdown]
 *     [--project <slug>] [--project-name <name>] [--dry-run] [--skip-user-lessons]
 *     [--transport auto|mcp|db] [--url <mcp-url>]
 *
 * Env (real mode only):
 *   ENGRAM_API_KEY                 — Bearer key for the target workspace
 *   ENGRAM_URL                     — MCP endpoint URL (e.g. http://localhost:8787/mcp)
 *   DATABASE_APP_URL / DATABASE_URL — Direct Postgres connection (used when transport=db)
 */
import { Pool } from "pg";
import { authenticateBearer } from "@engram/core";
import {
  ADAPTER_NAMES,
  formatAgentDryRun,
  isAdapterOption,
  planAgentImport,
  validateAgentImportPlan,
  type AdapterOption,
  type ImportApplyResult,
} from "./lib/importers/index.js";
import { applyImportViaDb, applyImportViaMcp } from "./lib/importers/apply.js";

type TransportOption = "auto" | "mcp" | "db";

interface CliArgs {
  from: AdapterOption;
  source: string;
  projectSlug?: string;
  projectName?: string;
  dryRun: boolean;
  skipUserLessons: boolean;
  transport: TransportOption;
  url?: string;
}

function usage(): string {
  return [
    `Usage: import-memories --source <path> [options]`,
    ``,
    `Options:`,
    `  --from <adapter>       auto | ${ADAPTER_NAMES.join(" | ")} (default: auto)`,
    `  --source <path>        File or directory to import (required)`,
    `  --project <slug>       Override target project slug`,
    `  --project-name <name>  Override target project display name`,
    `  --dry-run              Preview import plan & validate without writing`,
    `  --skip-user-lessons    Skip scope=user personal lessons`,
    `  --transport <mode>     auto | mcp | db (default: auto)`,
    `  --url <mcp-url>        MCP endpoint URL (overrides ENGRAM_URL)`,
    `  -h, --help             Show this help`,
  ].join("\n");
}

function parseArgs(argv: string[]): CliArgs {
  let from: AdapterOption = "auto";
  let source: string | undefined;
  let projectSlug: string | undefined;
  let projectName: string | undefined;
  let dryRun = false;
  let skipUserLessons = false;
  let transport: TransportOption = "auto";
  let url: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue;
    if (a === "--help" || a === "-h") {
      console.log(usage());
      process.exit(0);
    } else if (a === "--from") {
      const val = argv[++i];
      if (!val || !isAdapterOption(val)) {
        console.error(
          `Invalid --from adapter: ${val ?? "(missing)"}. Expected auto or one of: ${ADAPTER_NAMES.join(", ")}`,
        );
        process.exit(1);
      }
      from = val;
    } else if (a === "--source") {
      source = argv[++i];
    } else if (a === "--project") {
      projectSlug = argv[++i];
    } else if (a === "--project-name") {
      projectName = argv[++i];
    } else if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--skip-user-lessons") {
      skipUserLessons = true;
    } else if (a === "--transport") {
      const val = argv[++i];
      if (val !== "auto" && val !== "mcp" && val !== "db") {
        console.error(
          `Invalid --transport: ${val ?? "(missing)"}. Expected auto, mcp, or db.`,
        );
        process.exit(1);
      }
      transport = val;
    } else if (a === "--url") {
      url = argv[++i];
    } else {
      console.error(`Unknown argument: ${a}\n\n${usage()}`);
      process.exit(1);
    }
  }

  if (!source) {
    console.error(`--source <path> is required\n\n${usage()}`);
    process.exit(1);
  }

  return {
    from,
    source,
    projectSlug,
    projectName,
    dryRun,
    skipUserLessons,
    transport,
    url,
  };
}

function printResult(result: ImportApplyResult): void {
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
    console.log(`user lesson "${l.title}": deduped=${l.deduped}`);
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
      `user lessons new=${uNew} deduped=${uDup} skipped=${result.skippedUserLessons}`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const plan = planAgentImport(args.from, {
    source: args.source,
    projectSlug: args.projectSlug,
    projectName: args.projectName,
  });
  const issues = validateAgentImportPlan(plan);

  if (args.dryRun) {
    console.log(
      formatAgentDryRun(plan, { skipUserLessons: args.skipUserLessons }),
    );
    if (issues.length > 0) process.exit(1);
    return;
  }

  if (issues.length > 0) {
    console.error(
      formatAgentDryRun(plan, { skipUserLessons: args.skipUserLessons }),
    );
    process.exit(1);
  }

  const apiKey = process.env["ENGRAM_API_KEY"]?.trim();
  if (!apiKey) {
    console.error("ENGRAM_API_KEY is required unless --dry-run");
    process.exit(1);
  }

  const mcpUrl = (args.url ?? process.env["ENGRAM_URL"])?.trim();
  const databaseUrl = (
    process.env["DATABASE_APP_URL"] ?? process.env["DATABASE_URL"]
  )?.trim();

  let resolvedTransport: "mcp" | "db";
  if (args.transport === "mcp") {
    resolvedTransport = "mcp";
  } else if (args.transport === "db") {
    resolvedTransport = "db";
  } else if (mcpUrl) {
    resolvedTransport = "mcp";
  } else if (databaseUrl) {
    resolvedTransport = "db";
  } else {
    console.error(
      "Set ENGRAM_URL (or --url) for MCP HTTP transport, or DATABASE_APP_URL / DATABASE_URL for direct DB transport.",
    );
    process.exit(1);
  }

  if (resolvedTransport === "mcp") {
    if (!mcpUrl) {
      console.error("ENGRAM_URL (or --url) is required for --transport mcp");
      process.exit(1);
    }
    const result = await applyImportViaMcp(
      {
        url: mcpUrl,
        apiKey,
        skipUserLessons: args.skipUserLessons,
      },
      plan,
    );
    printResult(result);
    return;
  }

  if (!databaseUrl) {
    console.error(
      "DATABASE_APP_URL (or DATABASE_URL) is required for --transport db",
    );
    process.exit(1);
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const auth = await authenticateBearer(pool, `Bearer ${apiKey}`);
    const result = await applyImportViaDb(pool, auth, plan, {
      skipUserLessons: args.skipUserLessons,
    });
    printResult(result);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
