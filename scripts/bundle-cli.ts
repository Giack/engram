#!/usr/bin/env tsx
/**
 * Bundle @engram-team/cli with @engram/core inlined into dist/ so the
 * published npm package has ZERO private workspace dependencies.
 *
 * Keeps @electric-sql/pglite, jose, and zod external (PGLite needs its own
 * WASM/data assets on disk under node_modules).
 */
import { chmodSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = join(root, "packages/cli");
const distDir = join(cliDir, "dist");

async function main(): Promise<void> {
  rmSync(distDir, { recursive: true, force: true });

  await build({
    entryPoints: {
      bin: join(cliDir, "src/bin.ts"),
      index: join(cliDir, "src/index.ts"),
    },
    outdir: distDir,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    splitting: true,
    sourcemap: true,
    external: ["@electric-sql/pglite", "jose", "zod"],
    logLevel: "info",
  });

  chmodSync(join(distDir, "bin.js"), 0o755);
  console.log(`bundled @engram-team/cli -> ${distDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
