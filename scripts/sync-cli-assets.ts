#!/usr/bin/env tsx
/**
 * Copy repo-root db/migrations/ and skills/ into packages/cli/ so the
 * published @engram-team/cli npm package is completely self-contained.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function syncDir(srcRel: string, destRel: string): void {
  const src = join(root, srcRel);
  const dest = join(root, destRel);
  if (!existsSync(src)) {
    console.error(`asset source missing: ${src}`);
    process.exit(1);
  }
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
  console.log(`synced ${src} -> ${dest}`);
}

syncDir("db/migrations", "packages/cli/migrations");
syncDir("skills", "packages/cli/skills");
