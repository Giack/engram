#!/usr/bin/env tsx
/**
 * Build a standalone zero-dependency Engram CLI executable using Node.js
 * Single Executable Applications (SEA).
 *
 * Inlines @engram/core, @electric-sql/pglite, jose, and zod into a single CJS
 * bundle, embeds PGLite WASM/data files, SQL migrations, and SKILL.md as SEA
 * assets, and injects the blob via postject.
 *
 * Usage:
 *   pnpm build:sea
 *   pnpm test:sea   (builds and runs a standalone /tmp smoke test)
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = join(root, "packages/cli");
const migrationsDir = join(root, "db/migrations");
const skillMdFile = join(root, "skills/shared-memory/SKILL.md");

const SEA_SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const POSTJECT_VERSION = "1.0.0-alpha.6";

function parseArgs(argv: string[]): {
  outDir: string;
  smokeTest: boolean;
  skipPrebuild: boolean;
} {
  let outDir = join(root, "dist-sea");
  let smokeTest = false;
  let skipPrebuild = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--smoke-test") {
      smokeTest = true;
    } else if (arg === "--skip-prebuild") {
      skipPrebuild = true;
    } else if (arg === "--out") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --out");
      outDir = resolve(val);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { outDir, smokeTest, skipPrebuild };
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; input?: string } = {},
): string {
  return execFileSync(cmd, args, {
    cwd: opts.cwd ?? root,
    input: opts.input,
    encoding: "utf8",
    stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

function findCommand(name: string): string | null {
  const pathEnv = process.env["PATH"] ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const candidates =
    process.platform === "win32" ? [`${name}.cmd`, `${name}.exe`, name] : [name];
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function resolvePgliteDistDir(): string {
  const req = createRequire(join(cliDir, "package.json"));
  const pgliteEntry = req.resolve("@electric-sql/pglite");
  return dirname(pgliteEntry);
}

async function smokeTestBinary(binPath: string): Promise<void> {
  const pkg = JSON.parse(
    readFileSync(join(cliDir, "package.json"), "utf8"),
  ) as { version: string };
  const smokeDir = mkdtempSync(join(tmpdir(), "engram-sea-smoke-"));
  const repoDir = join(smokeDir, "repo");
  const dataDir = join(smokeDir, "pgdata");
  const copiedBin = join(
    smokeDir,
    process.platform === "win32" ? "engram.exe" : "engram",
  );

  try {
    mkdirSync(repoDir, { recursive: true });
    copyFileSync(binPath, copiedBin);
    if (process.platform !== "win32") {
      chmodSync(copiedBin, 0o755);
    }

    run("git", ["init", "-b", "main"], { cwd: repoDir });
    run("git", ["config", "user.email", "sea@example.com"], { cwd: repoDir });
    run("git", ["config", "user.name", "SEA Smoke"], { cwd: repoDir });
    writeFileSync(join(repoDir, "README.md"), "# SEA Smoke Repo\n", "utf8");
    run("git", ["add", "README.md"], { cwd: repoDir });
    run("git", ["commit", "-m", "init"], { cwd: repoDir });

    const cleanEnv = { ...process.env, PATH: process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin:/bin" };
    const execSmoke = (args: string[], input?: string): string =>
      execFileSync(copiedBin, args, {
        cwd: repoDir,
        env: cleanEnv,
        input,
        encoding: "utf8",
        stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });

    // 1. --version
    const versionOut = execSmoke(["--version"]).trim();
    if (versionOut !== pkg.version) {
      throw new Error(
        `SEA --version mismatch: expected ${pkg.version}, got ${versionOut}`,
      );
    }
    console.log(`[sea-smoke] --version OK (${versionOut})`);

    // 2. audit
    execSmoke(["audit", "--cwd-only", "--no-color"]);
    console.log("[sea-smoke] audit OK");

    // 3. init (boots embedded PGLite from SEA assets + applies all migrations)
    execSmoke(["init", "--data-dir", dataDir]);
    const mcpCfg = JSON.parse(
      readFileSync(join(repoDir, ".mcp.json"), "utf8"),
    ) as { mcpServers: { engram: { command: string; args: string[] } } };
    if (mcpCfg.mcpServers.engram.command === "npx") {
      throw new Error(
        `SEA init unexpectedly emitted npx: ${JSON.stringify(mcpCfg)}`,
      );
    }
    console.log(`[sea-smoke] init OK (command=${mcpCfg.mcpServers.engram.command})`);

    // 4. hooks install (writes binary command, not npx)
    execSmoke(["hooks", "install", "--project", "sea-demo", "--data-dir", dataDir]);
    const claudeSettings = readFileSync(
      join(repoDir, ".claude/settings.json"),
      "utf8",
    );
    const gitPostCommit = readFileSync(
      join(repoDir, ".git/hooks/post-commit"),
      "utf8",
    );
    if (claudeSettings.includes("npx -y @engram-team/cli")) {
      throw new Error("SEA hooks install emitted npx in .claude/settings.json");
    }
    if (gitPostCommit.includes("npx -y @engram-team/cli")) {
      throw new Error("SEA hooks install emitted npx in .git/hooks/post-commit");
    }
    console.log("[sea-smoke] hooks install OK (direct binary invocation)");

    // 5. mcp stdio JSON-RPC (initialize, skills/list, tools/call project_list)
    const rpcInput =
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            clientInfo: { name: "sea-smoke", version: "1.0.0" },
          },
        }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "skills/list" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "project_list", arguments: { include_archived: false } },
        }),
      ].join("\n") + "\n";

    const mcpOut = execSmoke(["mcp", "--data-dir", dataDir], rpcInput);
    const frames = mcpOut
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id: number; result?: unknown; error?: unknown });
    if (frames.length !== 3) {
      throw new Error(`Expected 3 MCP responses, got ${frames.length}: ${mcpOut}`);
    }
    for (const f of frames) {
      if (f.error) {
        throw new Error(`MCP response #${f.id} returned error: ${JSON.stringify(f.error)}`);
      }
    }
    const skillsText = JSON.stringify(frames[1]?.result ?? {});
    if (!skillsText.includes("skill://shared-memory/SKILL.md")) {
      throw new Error(`SEA skills/list missing embedded SKILL.md: ${skillsText}`);
    }
    console.log("[sea-smoke] mcp stdio OK (initialize, skills/list, project_list)");
  } finally {
    rmSync(smokeDir, { recursive: true, force: true });
  }
}

function execInherit(cmd: string, args: string[], cwd: string = root): void {
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  execFileSync(cmd, args, {
    cwd,
    stdio: "inherit",
    ...(isWinCmd ? { shell: true } : {}),
  });
}

async function main(): Promise<void> {
  const { outDir, smokeTest, skipPrebuild } = parseArgs(process.argv.slice(2));

  if (!skipPrebuild) {
    console.log("[build-sea] building @engram/core and syncing CLI assets...");
    const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    execInherit(pnpmCmd, ["--filter", "@engram/core", "build"]);
    const tsxCmd = process.platform === "win32" ? "tsx.cmd" : "tsx";
    const localTsx = join(root, "node_modules/.bin", tsxCmd);
    execInherit(existsSync(localTsx) ? localTsx : tsxCmd, [
      "scripts/sync-cli-assets.ts",
    ]);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const cjsBundle = join(outDir, "engram.cjs");
  console.log("[build-sea] bundling single CJS entry via esbuild...");
  await build({
    entryPoints: [join(cliDir, "src/bin.ts")],
    outfile: cjsBundle,
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    banner: {
      js: 'const __engram_import_meta_url = require("node:url").pathToFileURL(typeof __filename === "string" ? __filename : process.execPath).href;',
    },
    define: {
      "import.meta.url": "__engram_import_meta_url",
    },
    logLevel: "warning",
  });

  const pgliteDist = resolvePgliteDistDir();
  const migrationFiles = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const manifestPath = join(outDir, "migrations-manifest.json");
  writeFileSync(manifestPath, JSON.stringify(migrationFiles, null, 2), "utf8");

  const assets: Record<string, string> = {
    "pglite.wasm": join(pgliteDist, "pglite.wasm"),
    "initdb.wasm": join(pgliteDist, "initdb.wasm"),
    "pglite.data": join(pgliteDist, "pglite.data"),
    "skills/shared-memory/SKILL.md": skillMdFile,
    "migrations/manifest.json": manifestPath,
  };
  for (const file of migrationFiles) {
    assets[`migrations/${file}`] = join(migrationsDir, file);
  }
  for (const [key, filePath] of Object.entries(assets)) {
    if (!existsSync(filePath)) {
      throw new Error(`Missing SEA asset '${key}' at ${filePath}`);
    }
  }

  const blobPath = join(outDir, "sea-prep.blob");
  const seaConfigPath = join(outDir, "sea-config.json");
  writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: cjsBundle,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useCodeCache: false,
        assets,
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log("[build-sea] generating SEA preparation blob...");
  execFileSync(
    process.execPath,
    ["--experimental-sea-config", seaConfigPath],
    { cwd: root, stdio: "inherit" },
  );

  const binPath = join(
    outDir,
    process.platform === "win32" ? "engram.exe" : "engram",
  );
  copyFileSync(process.execPath, binPath);
  if (process.platform !== "win32") {
    chmodSync(binPath, 0o755);
  }

  if (process.platform === "darwin") {
    console.log("[build-sea] removing existing macOS signature...");
    execFileSync("codesign", ["--remove-signature", binPath], {
      stdio: "inherit",
    });
  }

  console.log("[build-sea] injecting SEA blob via postject...");
  const postjectArgs = [
    binPath,
    "NODE_SEA_BLOB",
    blobPath,
    "--sentinel-fuse",
    SEA_SENTINEL_FUSE,
    ...(process.platform === "darwin" ? ["--macho-segment-name", "NODE_SEA"] : []),
  ];
  const postjectBin = findCommand("postject");
  if (postjectBin) {
    execInherit(postjectBin, postjectArgs);
  } else {
    const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
    execInherit(npxCmd, ["-y", `postject@${POSTJECT_VERSION}`, ...postjectArgs]);
  }

  if (process.platform === "darwin") {
    console.log("[build-sea] ad-hoc signing macOS executable...");
    execFileSync("codesign", ["--sign", "-", binPath], { stdio: "inherit" });
  }

  const sizeMb = (readFileSync(binPath).byteLength / (1024 * 1024)).toFixed(1);
  console.log(`[build-sea] built ${binPath} (${sizeMb} MB)`);

  if (smokeTest) {
    console.log("[build-sea] running standalone /tmp smoke test...");
    await smokeTestBinary(binPath);
    console.log("[build-sea] ALL SMOKE CHECKS PASSED!");
  }
}

main().catch((err) => {
  console.error("[build-sea] FAILED:", err);
  process.exit(1);
});
