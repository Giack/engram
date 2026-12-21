#!/usr/bin/env tsx
/**
 * Copy repo-root skills/ into apps/mcp/skills/ so Vercel serverless
 * file tracing (and the Docker image) always have SKILL.md next to the app.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "skills");
const dest = join(root, "apps/mcp/skills");

if (!existsSync(source)) {
  console.error(`skills source missing: ${source}`);
  process.exit(1);
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dirname(dest), { recursive: true });
cpSync(source, dest, { recursive: true });
console.log(`synced ${source} -> ${dest}`);
