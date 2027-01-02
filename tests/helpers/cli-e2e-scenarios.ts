import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface CliE2eOptions {
  /** Remote MCP endpoint URL (e.g. http://127.0.0.1:8787/mcp). */
  mcpUrl: string;
  /** Optional Web dashboard origin (e.g. http://127.0.0.1:3000). */
  webUrl?: string;
  /** Valid Engram API key with read+write permissions on the target workspace. */
  apiKey: string;
  /** Optional authenticated Cookie header for Dashboard REST checks. */
  cookieHeader?: string;
  /** Absolute path to CLI entry (`packages/cli/dist/bin.js` or packed `node_modules/.bin/engram`). */
  cliBin: string;
  /** Optional logger callback (used by scripts/e2e-docker.ts). */
  log?: (msg: string) => void;
}

interface CliRunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(
  cliBin: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string | undefined> },
): CliRunResult {
  const isJs = cliBin.endsWith(".js") || cliBin.endsWith(".mjs");
  const cmd = isJs ? process.execPath : cliBin;
  const cmdArgs = isJs ? [cliBin, ...args] : args;
  const res = spawnSync(cmd, cmdArgs, {
    cwd: opts.cwd,
    env: {
      ...process.env,
      NO_COLOR: "1",
      ...opts.env,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string): void {
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.email", "e2e@engram.test"]);
  runGit(dir, ["config", "user.name", "Engram E2E"]);
}

function countFilesRecursive(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += countFilesRecursive(full);
    else if (entry.name.endsWith(".md")) total += 1;
  }
  return total;
}

async function fetchWithSocketRetry(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("connection")) {
    headers.set("connection", "close");
  }
  const reqInit: RequestInit = { ...init, headers };
  try {
    return await fetch(url, reqInit);
  } catch (err) {
    const code =
      err instanceof TypeError && err.cause && typeof err.cause === "object"
        ? (err.cause as { code?: string }).code
        : undefined;
    if (code === "UND_ERR_SOCKET" || code === "ECONNRESET") {
      return await fetch(url, reqInit);
    }
    throw err;
  }
}

async function mcpToolCall(
  mcpUrl: string,
  apiKey: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetchWithSocketRetry(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  assert.equal(
    res.status,
    200,
    `MCP HTTP ${res.status} calling ${name}: ${text.slice(0, 300)}`,
  );
  const body = JSON.parse(text) as {
    error?: { code: number; message: string };
    result?: {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content?: Array<{ type: string; text?: string }>;
    };
  };
  assert.equal(body.error, undefined, `MCP error on ${name}: ${JSON.stringify(body.error)}`);
  assert.ok(body.result, `Empty MCP result on ${name}`);
  assert.notEqual(
    body.result.isError,
    true,
    `MCP tool error on ${name}: ${body.result.content?.[0]?.text ?? text}`,
  );
  return (
    body.result.structuredContent ??
    (body.result.content?.[0]?.text
      ? (JSON.parse(body.result.content[0].text) as Record<string, unknown>)
      : {})
  );
}

async function verifyStdioMcpTools(
  cliBin: string,
  dataDir: string,
): Promise<void> {
  const isJs = cliBin.endsWith(".js") || cliBin.endsWith(".mjs");
  const cmd = isJs ? process.execPath : cliBin;
  const cmdArgs = isJs ? [cliBin, "mcp", "--data-dir", dataDir] : ["mcp", "--data-dir", dataDir];

  const child = spawn(cmd, cmdArgs, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1" },
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    stdout += String(d);
  });
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });

  const payload = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "e2e", version: "1.0.0" },
        capabilities: {},
      },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    }),
  ].join("\n") + "\n";

  child.stdin.write(payload);
  child.stdin.end();

  const exitCode = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`stdio MCP timed out. stderr:\n${stderr}`));
    }, 30_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });

  assert.equal(exitCode, 0, `stdio MCP exited ${exitCode}: ${stderr}`);
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { id: number; result?: { tools?: Array<{ name: string; inputSchema?: { type?: string } }> } });

  const toolsResp = lines.find((l) => l.id === 2);
  const tools = toolsResp?.result?.tools ?? [];
  assert.equal(
    tools.length,
    8,
    `Expected 8 stdio MCP tools, got ${tools.length}: ${stdout}`,
  );
  for (const t of tools) {
    assert.equal(
      t.inputSchema?.type,
      "object",
      `Tool ${t.name} inputSchema.type must be "object"`,
    );
  }
}

/**
 * End-to-end exercise of the real CLI binary against two temporary fake git
 * projects (`alpha-api`, `beta-web`) and a live remote Engram MCP (+ optional
 * Web dashboard) instance.
 */
export async function runFakeProjectsCliE2e(opts: CliE2eOptions): Promise<void> {
  const log = opts.log ?? (() => {});
  const root = mkdtempSync(join(tmpdir(), "engram-cli-e2e-"));
  const alphaDir = join(root, "alpha-api");
  const betaDir = join(root, "beta-web");
  const localDb = join(root, "local-pgdata");
  const exportDir = join(root, "exported-md");
  const cliEnv = { ENGRAM_API_KEY: opts.apiKey };

  // Construct synthetic secret dynamically to avoid tripping push protection.
  const fakeSecret = ["ghp_", "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f"].join("");

  try {
    // 1. Setup two fake git repos
    log("e2e: creating fake repos alpha-api and beta-web...");
    mkdirSync(join(alphaDir, "src"), { recursive: true });
    mkdirSync(join(alphaDir, ".cursor/rules"), { recursive: true });
    mkdirSync(join(betaDir, "src"), { recursive: true });

    initGitRepo(alphaDir);
    initGitRepo(betaDir);

    writeFileSync(
      join(alphaDir, "src/auth.ts"),
      "export function verifyToken(token: string) { return token.length > 0; }\n",
      "utf8",
    );
    writeFileSync(join(alphaDir, "README.md"), "# Alpha API\n", "utf8");
    const duplicateRule =
      "- Always validate request payloads strictly with Zod at the API boundary.\n";
    writeFileSync(
      join(alphaDir, "CLAUDE.md"),
      [
        "# Alpha API Agent Notes",
        "",
        "## Architecture",
        duplicateRule,
        duplicateRule,
        `Temporary leaked token: ${fakeSecret}`,
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(alphaDir, ".cursor/rules/legacy.mdc"),
      "---\ndescription: legacy\n---\n" + duplicateRule,
      "utf8",
    );
    runGit(alphaDir, ["add", "."]);
    runGit(alphaDir, ["commit", "-m", "initial alpha commit"]);

    writeFileSync(join(betaDir, "README.md"), "# Beta Web\n", "utf8");
    writeFileSync(
      join(betaDir, "src/ui.tsx"),
      "export const App = () => null;\n",
      "utf8",
    );
    runGit(betaDir, ["add", "."]);
    runGit(betaDir, ["commit", "-m", "initial beta commit"]);

    // 2. Offline audit catches synthetic secret without ever printing it
    log("e2e: running offline engram audit...");
    const auditRes = runCli(
      opts.cliBin,
      ["audit", "--cwd-only", "--fail-on-secrets", "--no-color"],
      { cwd: alphaDir },
    );
    assert.equal(
      auditRes.status,
      2,
      `Expected audit exit 2 on secret, got ${auditRes.status}\n${auditRes.stdout}\n${auditRes.stderr}`,
    );
    assert.ok(
      !auditRes.stdout.includes(fakeSecret) && !auditRes.stderr.includes(fakeSecret),
      "Audit output leaked raw secret value!",
    );

    // Strip secret before import/push so secret guardrail passes cleanly
    writeFileSync(
      join(alphaDir, "CLAUDE.md"),
      [
        "# Alpha API Agent Notes",
        "",
        "## Architecture",
        duplicateRule,
        "Run pnpm typecheck before opening pull requests.",
        "",
      ].join("\n"),
      "utf8",
    );

    // 3. init + import (local PGLite) + idempotent push to remote MCP
    log("e2e: running init, import (PGLite), and idempotent push...");
    const initRes = runCli(
      opts.cliBin,
      ["init", "--client", "all", "--data-dir", localDb],
      { cwd: alphaDir },
    );
    assert.equal(initRes.status, 0, `init failed: ${initRes.stdout}\n${initRes.stderr}`);
    assert.ok(existsSync(join(alphaDir, ".mcp.json")));
    assert.ok(existsSync(join(alphaDir, ".cursor/mcp.json")));
    assert.ok(existsSync(join(alphaDir, ".vscode/mcp.json")));
    assert.ok(existsSync(join(alphaDir, ".gemini/settings.json")));
    assert.ok(
      initRes.stdout.includes("codex mcp add engram"),
      `Expected codex snippet in init stdout, got:\n${initRes.stdout}`,
    );
    assert.ok(
      initRes.stdout.includes("Windsurf"),
      `Expected Windsurf snippet in init stdout, got:\n${initRes.stdout}`,
    );

    const importRes = runCli(
      opts.cliBin,
      [
        "import",
        "--source",
        join(alphaDir, "CLAUDE.md"),
        "--from",
        "markdown",
        "--project",
        "alpha-api",
        "--data-dir",
        localDb,
      ],
      { cwd: alphaDir },
    );
    assert.equal(importRes.status, 0, `import failed: ${importRes.stdout}\n${importRes.stderr}`);

    const push1 = runCli(
      opts.cliBin,
      [
        "push",
        "--url",
        opts.mcpUrl,
        "--project",
        "alpha-api",
        "--skip-user-lessons",
        "--data-dir",
        localDb,
      ],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(push1.status, 0, `push #1 failed: ${push1.stdout}\n${push1.stderr}`);

    const push2 = runCli(
      opts.cliBin,
      [
        "push",
        "--url",
        opts.mcpUrl,
        "--project",
        "alpha-api",
        "--skip-user-lessons",
        "--data-dir",
        localDb,
      ],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(push2.status, 0, `push #2 failed: ${push2.stdout}\n${push2.stderr}`);
    assert.ok(
      push2.stdout.includes("created=0"),
      `Expected idempotent push #2 (created=0), got: ${push2.stdout}`,
    );

    // 4. Seed code-grounded memory on alpha-api + isolated memory on beta-web
    log("e2e: seeding code-grounded and isolated cross-project memories...");
    await mcpToolCall(opts.mcpUrl, opts.apiKey, "project_upsert", {
      slug: "alpha-api",
      name: "Alpha API",
    });
    await mcpToolCall(opts.mcpUrl, opts.apiKey, "project_upsert", {
      slug: "beta-web",
      name: "Beta Web",
    });
    await mcpToolCall(opts.mcpUrl, opts.apiKey, "memory_upsert_context", {
      project_slug: "alpha-api",
      key: "decisions/auth",
      title: "Enforce PKCE S256 on OAuth",
      content: "Always enforce S256 in src/auth.ts verifyToken.",
      tags: ["auth", "security"],
      source_agent: "e2e-suite",
      memory_type: "decision",
      code_refs: [{ path: "src/auth.ts", symbol: "verifyToken" }],
    });
    await mcpToolCall(opts.mcpUrl, opts.apiKey, "memory_upsert_context", {
      project_slug: "beta-web",
      key: "decisions/ui",
      title: "Beta Web Only Decision",
      content: "Unique beta-web marker BETA_ONLY_TOKEN_42.",
      tags: ["ui"],
      source_agent: "e2e-suite",
      memory_type: "decision",
    });

    // 5. Install remote hooks + verify live session-start & pre-compact
    log("e2e: installing hooks and testing remote session-start + pre-compact...");
    const hooksInstall = runCli(
      opts.cliBin,
      ["hooks", "install", "--url", opts.mcpUrl, "--project", "alpha-api"],
      { cwd: alphaDir },
    );
    assert.equal(
      hooksInstall.status,
      0,
      `hooks install failed: ${hooksInstall.stdout}\n${hooksInstall.stderr}`,
    );
    assert.ok(existsSync(join(alphaDir, ".claude/settings.json")));
    assert.ok(existsSync(join(alphaDir, ".cursor/rules/engram-memory.mdc")));
    for (const rel of [
      "AGENTS.md",
      "GEMINI.md",
      ".github/copilot-instructions.md",
      ".windsurf/rules/engram-memory.md",
    ]) {
      const full = join(alphaDir, rel);
      assert.ok(existsSync(full), `Expected managed hook file: ${rel}`);
      assert.ok(
        readFileSync(full, "utf8").includes("engram-managed-hook"),
        `Expected engram-managed-hook marker in ${rel}`,
      );
    }
    const postCommitPath = join(alphaDir, ".git/hooks/post-commit");
    assert.ok(existsSync(postCommitPath));
    assert.ok((statSync(postCommitPath).mode & 0o111) !== 0, "post-commit hook must be executable");

    const sessionStart = runCli(
      opts.cliBin,
      ["hook", "session-start", "--url", opts.mcpUrl, "--project", "alpha-api"],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(
      sessionStart.status,
      0,
      `session-start failed: ${sessionStart.stdout}\n${sessionStart.stderr}`,
    );
    assert.ok(
      sessionStart.stdout.includes("# alpha-api"),
      `Expected # alpha-api in session-start output, got:\n${sessionStart.stdout}`,
    );
    assert.ok(
      sessionStart.stdout.includes("Enforce PKCE S256 on OAuth"),
      `Expected code-grounded memory in session-start output, got:\n${sessionStart.stdout}`,
    );
    assert.ok(
      !sessionStart.stdout.includes("BETA_ONLY_TOKEN_42"),
      "Cross-project leak: beta-web memory appeared in alpha-api brief!",
    );

    const preCompact = runCli(
      opts.cliBin,
      ["hook", "pre-compact", "--url", opts.mcpUrl, "--project", "alpha-api"],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(
      preCompact.status,
      0,
      `pre-compact failed: ${preCompact.stdout}\n${preCompact.stderr}`,
    );

    const afterCompact = runCli(
      opts.cliBin,
      ["hook", "session-start", "--url", opts.mcpUrl, "--project", "alpha-api"],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.ok(
      afterCompact.stdout.includes("handoff/latest"),
      `Expected handoff/latest after pre-compact, got:\n${afterCompact.stdout}`,
    );

    // 5b. PATH binary detection (global `engram` skips `npx`)
    log("e2e: testing PATH binary detection (direct engram invocation)...");
    const fakeBinDir = join(root, "fake-bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeEngram = join(
      fakeBinDir,
      process.platform === "win32" ? "engram.exe" : "engram",
    );
    writeFileSync(fakeEngram, "#!/bin/sh\nexit 0\n", "utf8");
    if (process.platform !== "win32") {
      chmodSync(fakeEngram, 0o755);
    }
    const sep = process.platform === "win32" ? ";" : ":";
    const envWithBin = {
      ...cliEnv,
      PATH: `${fakeBinDir}${sep}${process.env["PATH"] ?? ""}`,
    };

    const betaInit = runCli(
      opts.cliBin,
      ["init", "--client", "claude,codex", "--data-dir", localDb],
      { cwd: betaDir, env: envWithBin },
    );
    assert.equal(betaInit.status, 0, `beta init failed: ${betaInit.stdout}\n${betaInit.stderr}`);
    const betaMcp = JSON.parse(readFileSync(join(betaDir, ".mcp.json"), "utf8")) as {
      mcpServers: { engram: { command: string; args: string[] } };
    };
    assert.equal(betaMcp.mcpServers.engram.command, "engram");
    assert.equal(betaMcp.mcpServers.engram.args[0], "mcp");
    assert.ok(
      betaInit.stdout.includes("codex mcp add engram -- engram mcp"),
      `Expected direct engram codex snippet, got:\n${betaInit.stdout}`,
    );

    const betaHooksInstall = runCli(
      opts.cliBin,
      [
        "hooks",
        "install",
        "--target",
        "claude,git",
        "--url",
        opts.mcpUrl,
        "--project",
        "beta-web",
      ],
      { cwd: betaDir, env: envWithBin },
    );
    assert.equal(
      betaHooksInstall.status,
      0,
      `beta hooks install failed: ${betaHooksInstall.stdout}\n${betaHooksInstall.stderr}`,
    );
    const betaClaude = readFileSync(join(betaDir, ".claude/settings.json"), "utf8");
    assert.ok(betaClaude.includes("engram hook session-start"));
    assert.ok(betaClaude.includes("engram hook pre-compact"));
    assert.ok(!betaClaude.includes("npx -y @engram-team/cli"));
    const betaGitHook = readFileSync(join(betaDir, ".git/hooks/post-commit"), "utf8");
    assert.ok(betaGitHook.includes("engram hook post-commit"));
    assert.ok(!betaGitHook.includes("npx -y @engram-team/cli"));

    const betaHooksUninstall = runCli(
      opts.cliBin,
      ["hooks", "uninstall", "--target", "claude,git"],
      { cwd: betaDir, env: envWithBin },
    );
    assert.equal(
      betaHooksUninstall.status,
      0,
      `beta hooks uninstall failed: ${betaHooksUninstall.stdout}\n${betaHooksUninstall.stderr}`,
    );
    assert.ok(
      !readFileSync(join(betaDir, ".claude/settings.json"), "utf8").includes("engram hook"),
    );
    assert.ok(
      !readFileSync(join(betaDir, ".git/hooks/post-commit"), "utf8").includes("engram-post-commit"),
    );

    // 6. Real git commit touching code_refs → post-commit & check-drift detect drift
    log("e2e: testing real git commit drift detection...");
    writeFileSync(
      join(alphaDir, "src/auth.ts"),
      "export function verifyToken(token: string) { return token.startsWith('v2_'); }\n",
      "utf8",
    );
    runGit(alphaDir, ["add", "src/auth.ts"]);
    runGit(alphaDir, ["commit", "-m", "touch auth"]);

    const postCommitRes = runCli(
      opts.cliBin,
      ["hook", "post-commit", "--url", opts.mcpUrl, "--project", "alpha-api"],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(postCommitRes.status, 0);
    assert.ok(
      postCommitRes.stderr.includes("Enforce PKCE S256 on OAuth"),
      `Expected drift warning on post-commit stderr, got:\n${postCommitRes.stderr}`,
    );

    const driftFail = runCli(
      opts.cliBin,
      [
        "check-drift",
        "--base",
        "HEAD~1",
        "--head",
        "HEAD",
        "--url",
        opts.mcpUrl,
        "--project",
        "alpha-api",
        "--fail-on-drift",
        "--no-color",
      ],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(
      driftFail.status,
      2,
      `Expected check-drift exit 2, got ${driftFail.status}\n${driftFail.stdout}\n${driftFail.stderr}`,
    );
    assert.ok(driftFail.stdout.includes("Enforce PKCE S256 on OAuth"));
    assert.ok(driftFail.stdout.includes("src/auth.ts"));

    // Unrelated commit → zero drift
    writeFileSync(join(alphaDir, "README.md"), "# Alpha API Updated\n", "utf8");
    runGit(alphaDir, ["add", "README.md"]);
    runGit(alphaDir, ["commit", "-m", "docs only"]);

    const driftClean = runCli(
      opts.cliBin,
      [
        "check-drift",
        "--base",
        "HEAD~1",
        "--head",
        "HEAD",
        "--url",
        opts.mcpUrl,
        "--project",
        "alpha-api",
        "--fail-on-drift",
        "--no-color",
      ],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(
      driftClean.status,
      0,
      `Expected clean check-drift exit 0, got ${driftClean.status}\n${driftClean.stdout}\n${driftClean.stderr}`,
    );

    // 7. Remote export + compile-rules + local stdio MCP
    log("e2e: testing remote export, compile-rules, and local stdio MCP...");
    const exportRes = runCli(
      opts.cliBin,
      ["export", "--url", opts.mcpUrl, "--project", "alpha-api", "--out", exportDir],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(exportRes.status, 0, `export failed: ${exportRes.stdout}\n${exportRes.stderr}`);
    assert.ok(countFilesRecursive(exportDir) >= 2, "Expected exported markdown files");

    const ruleOut = join(alphaDir, ".cursor/rules/engram.mdc");
    const compileRes = runCli(
      opts.cliBin,
      [
        "compile-rules",
        "--url",
        opts.mcpUrl,
        "--target",
        "cursor",
        "--project",
        "alpha-api",
        "--out",
        ruleOut,
      ],
      { cwd: alphaDir, env: cliEnv },
    );
    assert.equal(
      compileRes.status,
      0,
      `compile-rules failed: ${compileRes.stdout}\n${compileRes.stderr}`,
    );
    const compiledText = readFileSync(ruleOut, "utf8");
    assert.ok(
      compiledText.includes("alpha-api:handoff/latest"),
      `Compiled cursor rule missing handoff/latest:\n${compiledText}`,
    );
    assert.ok(
      !compiledText.includes("BETA_ONLY_TOKEN_42"),
      `Compiled cursor rule leaked cross-project content:\n${compiledText}`,
    );

    await verifyStdioMcpTools(opts.cliBin, localDb);

    // 8. Optional Web dashboard REST + SSR checks
    if (opts.webUrl && opts.cookieHeader) {
      log("e2e: testing web dashboard API & SSR pages...");
      const listRes = await fetchWithSocketRetry(
        `${opts.webUrl}/api/memories?project_slug=alpha-api`,
        { headers: { cookie: opts.cookieHeader } },
      );
      assert.equal(listRes.status, 200, `GET /api/memories returned ${listRes.status}`);
      const listJson = (await listRes.json()) as {
        memories: Array<{ id: string; logical_key: string | null }>;
      };
      const authMem = listJson.memories.find((m) => m.logical_key === "decisions/auth");
      assert.ok(authMem, "decisions/auth missing from dashboard /api/memories");

      const verifyRes = await fetchWithSocketRetry(`${opts.webUrl}/api/memories/${authMem.id}`, {
        method: "PATCH",
        headers: {
          cookie: opts.cookieHeader,
          origin: opts.webUrl,
          "content-type": "application/json",
        },
        body: JSON.stringify({ mark_verified: true }),
      });
      assert.equal(verifyRes.status, 200, `PATCH mark_verified returned ${verifyRes.status}`);

      for (const route of ["/dashboard", "/memories"]) {
        const pageRes = await fetchWithSocketRetry(`${opts.webUrl}${route}`, {
          headers: { cookie: opts.cookieHeader },
        });
        assert.equal(pageRes.status, 200, `GET ${route} returned ${pageRes.status}`);
      }
    }

    // 9. Hooks uninstall
    log("e2e: uninstalling hooks...");
    const uninstallRes = runCli(opts.cliBin, ["hooks", "uninstall"], {
      cwd: alphaDir,
    });
    assert.equal(
      uninstallRes.status,
      0,
      `hooks uninstall failed: ${uninstallRes.stdout}\n${uninstallRes.stderr}`,
    );
    assert.ok(!existsSync(join(alphaDir, ".cursor/rules/engram-memory.mdc")));
    log("e2e: all fake-project CLI scenarios passed!");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
