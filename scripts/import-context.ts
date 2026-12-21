#!/usr/bin/env tsx
/**
 * One-shot migration from a Giack/context Markdown tree into Engram.
 *
 *   projects/*.md  -> ws_personal project context (keys inferred from headings/filename)
 *   profile.md     -> user-scoped personal lessons
 *
 * Usage:
 *   tsx scripts/import-context.ts --source ./context [--dry-run]
 *
 * Env:
 *   DATABASE_URL / DATABASE_APP_URL
 *   ENGRAM_API_KEY  — Bearer key for ws_personal (required unless --dry-run)
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Pool } from "pg";
import {
  authenticateBearer,
  contentHash,
  memoryOps,
} from "@engram/core";

function parseArgs(argv: string[]) {
  let source: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") source = argv[++i];
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: import-context --source <dir> [--dry-run]\nRequires ENGRAM_API_KEY unless --dry-run.",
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

/** Map Giack project markdown filenames / sections to logical keys. */
function inferKey(filename: string, heading?: string): string {
  const base = basename(filename, ".md").toLowerCase();
  const map: Record<string, string> = {
    status: "status/current",
    current: "status/current",
    decisions: "decisions/log",
    "next-steps": "next-steps",
    next: "next-steps",
    links: "links",
  };
  if (heading) {
    const h = heading.toLowerCase().replace(/\s+/g, "-");
    if (map[h]) return map[h]!;
  }
  return map[base] ?? `import/${base}`;
}

function splitSections(md: string): Array<{ title: string; content: string }> {
  const lines = md.split(/\r?\n/);
  const sections: Array<{ title: string; content: string }> = [];
  let title = "Imported";
  let buf: string[] = [];
  const flush = () => {
    const content = buf.join("\n").trim();
    if (content) sections.push({ title, content });
    buf = [];
  };
  for (const line of lines) {
    const m = /^#\s+(.+)$/.exec(line);
    if (m) {
      flush();
      title = m[1]!.trim();
    } else {
      buf.push(line);
    }
  }
  flush();
  return sections.length ? sections : [{ title: "Imported", content: md.trim() }];
}

async function main() {
  const { source, dryRun } = parseArgs(process.argv.slice(2));
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    console.error(`Source not found or not a directory: ${source}`);
    process.exit(1);
  }

  const actions: Array<{ kind: string; detail: string }> = [];

  const projectsDir = join(source, "projects");
  if (existsSync(projectsDir)) {
    for (const file of readdirSync(projectsDir).filter((f) => f.endsWith(".md"))) {
      const md = readFileSync(join(projectsDir, file), "utf8");
      const key = inferKey(file);
      const sections = splitSections(md);
      const title = sections[0]?.title ?? basename(file, ".md");
      const content = sections.map((s) => `## ${s.title}\n\n${s.content}`).join("\n\n");
      actions.push({
        kind: "upsert_context",
        detail: `${file} -> key=${key} hash=${contentHash(title, content).slice(0, 12)}`,
      });
    }
  }

  const profilePath = join(source, "profile.md");
  if (existsSync(profilePath)) {
    const md = readFileSync(profilePath, "utf8");
    for (const section of splitSections(md)) {
      actions.push({
        kind: "personal_lesson",
        detail: `${section.title} hash=${createHash("sha256").update(section.content).digest("hex").slice(0, 12)}`,
      });
    }
  }

  if (dryRun) {
    console.log(`Dry run: ${actions.length} actions`);
    for (const a of actions) console.log(`  [${a.kind}] ${a.detail}`);
    return;
  }

  const databaseUrl =
    process.env["DATABASE_APP_URL"] ?? process.env["DATABASE_URL"];
  const apiKey = process.env["ENGRAM_API_KEY"];
  if (!databaseUrl || !apiKey) {
    console.error("DATABASE_APP_URL and ENGRAM_API_KEY required");
    process.exit(1);
  }

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const auth = await authenticateBearer(pool, `Bearer ${apiKey}`);

    if (existsSync(projectsDir)) {
      for (const file of readdirSync(projectsDir).filter((f) =>
        f.endsWith(".md"),
      )) {
        const md = readFileSync(join(projectsDir, file), "utf8");
        const key = inferKey(file);
        const sections = splitSections(md);
        const title = sections[0]?.title ?? basename(file, ".md");
        const content = sections
          .map((s) => `## ${s.title}\n\n${s.content}`)
          .join("\n\n");
        const result = await memoryOps.upsertContext(pool, auth, {
          project_slug: "ws_personal",
          key,
          title,
          content,
          tags: ["imported", "giack"],
          source_agent: "import-context",
        });
        console.log(
          `upsert ${key}: created=${result.created} revised=${result.revised}`,
        );
      }
    }

    if (existsSync(profilePath)) {
      const md = readFileSync(profilePath, "utf8");
      for (const section of splitSections(md)) {
        const result = await memoryOps.savePersonalLesson(pool, auth, {
          title: section.title,
          content: section.content,
          tags: ["imported", "profile"],
          source_agent: "import-context",
        });
        console.log(
          `personal lesson ${section.title}: deduped=${result.deduped}`,
        );
      }
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
