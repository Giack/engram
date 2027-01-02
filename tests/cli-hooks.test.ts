import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  formatBriefMarkdown,
  getWorkspaceTrustStats,
  memoryOps,
} from "@engram/core";
import {
  CURSOR_HOOK_MARKER,
  GIT_HOOK_END,
  GIT_HOOK_START,
  MD_HOOK_END,
  MD_HOOK_START,
  findEngramBinaryInPath,
  installHooks,
  openLocalStorage,
  parseHookTargets,
  resolveCliInvocation,
  runHookPostCommit,
  runHookPreCompact,
  runHookSessionStart,
  uninstallHooks,
} from "@engram-team/cli";

const MIGRATIONS_DIR = join(process.cwd(), "db/migrations");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `engram-hooks-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initGitRepo(cwd: string): void {
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "dev@example.com"]);
  git(cwd, ["config", "user.name", "Test Dev"]);
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src/auth.ts"), "export const auth = true;\n", "utf8");
  writeFileSync(join(cwd, "README.md"), "# Demo\n", "utf8");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-m", "init"]);
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("native hooks installer & uninstaller", () => {
  it("merges and removes Claude, Cursor, and Git hooks non-destructively and idempotently", () => {
    const cwd = makeTempDir("install");
    initGitRepo(cwd);

    // Pre-existing Claude settings and unrelated hook
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(
      join(cwd, ".claude/settings.json"),
      JSON.stringify(
        {
          autoMemoryEnabled: false,
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: "echo user-hook" }] },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Pre-existing user Markdown files (must preserve existing text)
    writeFileSync(join(cwd, "AGENTS.md"), "# Existing Codex rules\n", "utf8");
    writeFileSync(join(cwd, "GEMINI.md"), "# Existing Gemini rules\n", "utf8");
    mkdirSync(join(cwd, ".github"), { recursive: true });
    writeFileSync(
      join(cwd, ".github/copilot-instructions.md"),
      "# Existing Copilot rules\n",
      "utf8",
    );

    // Pre-existing Git post-commit hook
    const gitHookPath = join(cwd, ".git/hooks/post-commit");
    mkdirSync(join(cwd, ".git/hooks"), { recursive: true });
    writeFileSync(gitHookPath, "#!/bin/sh\necho existing-git-hook\n", "utf8");

    // Install twice (second run must be idempotent)
    const first = installHooks({ cwd, projectSlug: "demo" });
    expect(first.changes).toHaveLength(7);
    expect(first.changes.find((c) => c.target === "claude")?.action).toBe("updated");
    expect(first.changes.find((c) => c.target === "cursor")?.action).toBe("created");
    expect(first.changes.find((c) => c.target === "codex")?.action).toBe("updated");
    expect(first.changes.find((c) => c.target === "gemini")?.action).toBe("updated");
    expect(first.changes.find((c) => c.target === "copilot")?.action).toBe("updated");
    expect(first.changes.find((c) => c.target === "windsurf")?.action).toBe("created");
    expect(first.changes.find((c) => c.target === "git")?.action).toBe("updated");

    expect(parseHookTargets("claude,codex,windsurf")).toEqual([
      "claude",
      "codex",
      "windsurf",
    ]);

    const second = installHooks({ cwd, projectSlug: "demo" });
    expect(second.changes.every((c) => c.action === "unchanged")).toBe(true);

    // Verify existing config preserved
    const settings = JSON.parse(
      readFileSync(join(cwd, ".claude/settings.json"), "utf8"),
    ) as {
      autoMemoryEnabled: boolean;
      hooks: { SessionStart: unknown[]; PreCompact: unknown[] };
    };
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings.hooks.SessionStart).toHaveLength(2);
    expect(settings.hooks.PreCompact).toHaveLength(1);

    const cursorRule = readFileSync(
      join(cwd, ".cursor/rules/engram-memory.mdc"),
      "utf8",
    );
    expect(cursorRule).toContain(CURSOR_HOOK_MARKER);
    expect(cursorRule).toContain("alwaysApply: true");

    const windsurfRule = readFileSync(
      join(cwd, ".windsurf/rules/engram-memory.md"),
      "utf8",
    );
    expect(windsurfRule).toContain(CURSOR_HOOK_MARKER);
    expect(windsurfRule).toContain("trigger: always_on");

    for (const [rel, header] of [
      ["AGENTS.md", "# Existing Codex rules"],
      ["GEMINI.md", "# Existing Gemini rules"],
      [".github/copilot-instructions.md", "# Existing Copilot rules"],
    ] as const) {
      const text = readFileSync(join(cwd, rel), "utf8");
      expect(text).toContain(header);
      expect(text).toContain(MD_HOOK_START);
      expect(text).toContain(MD_HOOK_END);
    }

    const postCommit = readFileSync(gitHookPath, "utf8");
    expect(postCommit).toContain("echo existing-git-hook");
    expect(postCommit).toContain(GIT_HOOK_START);
    expect(postCommit).toContain(GIT_HOOK_END);
    expect((statSync(gitHookPath).mode & 0o111) !== 0).toBe(true);

    // Uninstall leaves only user entries behind
    const removed = uninstallHooks({ cwd });
    expect(removed.changes.every((c) => c.action === "removed")).toBe(true);
    expect(existsSync(join(cwd, ".windsurf/rules/engram-memory.md"))).toBe(false);
    for (const [rel, header] of [
      ["AGENTS.md", "# Existing Codex rules"],
      ["GEMINI.md", "# Existing Gemini rules"],
      [".github/copilot-instructions.md", "# Existing Copilot rules"],
    ] as const) {
      const text = readFileSync(join(cwd, rel), "utf8");
      expect(text).toContain(header);
      expect(text).not.toContain(MD_HOOK_START);
    }

    const afterSettings = JSON.parse(
      readFileSync(join(cwd, ".claude/settings.json"), "utf8"),
    ) as {
      autoMemoryEnabled: boolean;
      hooks: { SessionStart: unknown[]; PreCompact?: unknown[] };
    };
    expect(afterSettings.autoMemoryEnabled).toBe(false);
    expect(afterSettings.hooks.SessionStart).toHaveLength(1);
    expect(afterSettings.hooks.PreCompact).toBeUndefined();

    expect(existsSync(join(cwd, ".cursor/rules/engram-memory.mdc"))).toBe(false);

    const afterGit = readFileSync(gitHookPath, "utf8");
    expect(afterGit).toContain("echo existing-git-hook");
    expect(afterGit).not.toContain(GIT_HOOK_START);
  });

  it("skips cursor rule removal if file is not managed by Engram", () => {
    const cwd = makeTempDir("cursor-custom");
    const rulePath = join(cwd, ".cursor/rules/engram-memory.mdc");
    mkdirSync(join(cwd, ".cursor/rules"), { recursive: true });
    writeFileSync(rulePath, "# Custom user rule\n", "utf8");

    const res = uninstallHooks({ cwd, target: "cursor" });
    expect(res.changes[0]!.action).toBe("skipped");
    expect(existsSync(rulePath)).toBe(true);
  });

  it("detects global engram binary in PATH and writes direct hook commands", () => {
    const binDir = makeTempDir("bin");
    const fakeBin = join(
      binDir,
      process.platform === "win32" ? "engram.exe" : "engram",
    );
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", "utf8");
    if (process.platform !== "win32") {
      chmodSync(fakeBin, 0o755);
    }

    expect(findEngramBinaryInPath(binDir)).toBe(fakeBin);
    expect(findEngramBinaryInPath("")).toBeNull();

    const withBin = resolveCliInvocation({ pathEnv: binDir, isSea: false });
    expect(withBin).toEqual({
      command: "engram",
      argsPrefix: [],
      shellPrefix: "engram",
      mode: "binary",
    });

    const fallback = resolveCliInvocation({ pathEnv: "", isSea: false });
    expect(fallback).toEqual({
      command: "npx",
      argsPrefix: ["-y", "@engram-team/cli"],
      shellPrefix: "npx -y @engram-team/cli",
      mode: "npx",
    });

    const seaNoPath = resolveCliInvocation({
      pathEnv: "",
      isSea: true,
      execPath: "/opt/Engram Tools/engram",
    });
    expect(seaNoPath).toEqual({
      command: "/opt/Engram Tools/engram",
      argsPrefix: [],
      shellPrefix: "'/opt/Engram Tools/engram'",
      mode: "binary",
    });

    const cwd = makeTempDir("binary-hooks");
    initGitRepo(cwd);

    const installed = installHooks({
      cwd,
      target: ["claude", "git"],
      projectSlug: "fast-hooks",
      pathEnv: binDir,
    });
    expect(installed.changes.every((c) => c.action === "created")).toBe(true);

    const settingsText = readFileSync(
      join(cwd, ".claude/settings.json"),
      "utf8",
    );
    expect(settingsText).toContain("engram hook session-start --project 'fast-hooks'");
    expect(settingsText).toContain("engram hook pre-compact --project 'fast-hooks'");
    expect(settingsText).not.toContain("npx -y @engram-team/cli");

    const gitHookText = readFileSync(join(cwd, ".git/hooks/post-commit"), "utf8");
    expect(gitHookText).toContain("engram hook post-commit --project 'fast-hooks' || true");
    expect(gitHookText).not.toContain("npx -y @engram-team/cli");

    // Re-installing (even with npx fallback) stays idempotent
    const rerun = installHooks({
      cwd,
      target: ["claude", "git"],
      projectSlug: "fast-hooks",
      pathEnv: "",
    });
    expect(rerun.changes.every((c) => c.action === "unchanged")).toBe(true);

    // Uninstall removes direct binary hooks cleanly
    const removed = uninstallHooks({ cwd, target: ["claude", "git"] });
    expect(removed.changes.every((c) => c.action === "removed")).toBe(true);
    const afterSettings = JSON.parse(
      readFileSync(join(cwd, ".claude/settings.json"), "utf8"),
    ) as { hooks?: unknown };
    expect(afterSettings.hooks).toBeUndefined();
  });
});

describe("runtime hooks & workspace trust stats on PGLite", () => {
  it("runs session-start, pre-compact, post-commit, and computes trust stats", async () => {
    const cwd = makeTempDir("runtime");
    initGitRepo(cwd);

    const local = await openLocalStorage({
      inMemory: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      await memoryOps.projectUpsert(local.pool, local.auth, {
        slug: "demo-repo",
        name: "Demo Repo",
      });

      const ctx = await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "demo-repo",
        key: "decisions/auth",
        title: "Strict PKCE enforcement",
        content: "Require S256 PKCE for all OAuth clients and rotate JWKS keys quarterly.",
        tags: ["auth"],
        source_agent: "claude-code",
        memory_type: "decision",
        code_refs: [{ path: "src/auth.ts" }],
      });

      await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "workspace",
        title: "External issue note",
        content: "Imported external note requiring untrusted fencing.",
        tags: ["security"],
        source_agent: "github-import",
        origin: "external_unverified",
      });

      // SessionStart injects compact brief
      const start = await runHookSessionStart({
        cwd,
        projectSlug: "demo-repo",
        pool: local.pool,
        auth: local.auth,
      });
      expect(start.injected).toBe(true);
      expect(start.output).toContain("# demo-repo");
      expect(start.output).toContain("Strict PKCE enforcement");

      // Modify src/auth.ts and run PreCompact → saves handoff/latest
      writeFileSync(
        join(cwd, "src/auth.ts"),
        "export const auth = true;\nexport const pkce = 'S256';\n",
        "utf8",
      );
      const compact = await runHookPreCompact({
        cwd,
        projectSlug: "demo-repo",
        pool: local.pool,
        auth: local.auth,
      });
      expect(compact.saved).toBe(true);

      const briefAfterCompact = await memoryOps.getBrief(local.pool, local.auth, {
        project_slug: "demo-repo",
        detail: "full",
      });
      expect(
        briefAfterCompact.items.some((i) => i.logical_key === "handoff/latest"),
      ).toBe(true);

      // Commit change to src/auth.ts → post-commit detects drift and marks stale
      git(cwd, ["add", "src/auth.ts"]);
      git(cwd, ["commit", "-m", "update auth pkce"]);

      const driftHook = await runHookPostCommit({
        cwd,
        projectSlug: "demo-repo",
        markStale: true,
        pool: local.pool,
        auth: local.auth,
      });
      expect(driftHook.drifted).toBeGreaterThanOrEqual(1);
      expect(driftHook.output).toContain("Strict PKCE enforcement");

      // Unrelated commit → zero drift noise
      writeFileSync(join(cwd, "README.md"), "# Demo updated\n", "utf8");
      git(cwd, ["add", "README.md"]);
      git(cwd, ["commit", "-m", "docs update"]);

      const cleanHook = await runHookPostCommit({
        cwd,
        projectSlug: "demo-repo",
        pool: local.pool,
        auth: local.auth,
      });
      expect(cleanHook.drifted).toBe(0);
      expect(cleanHook.output).toBe("");

      // Workspace trust stats
      const stats = await getWorkspaceTrustStats(local.pool, local.auth);
      expect(stats.total_active).toBe(3);
      expect(stats.code_grounded_count).toBeGreaterThanOrEqual(1);
      expect(stats.stale_count).toBeGreaterThanOrEqual(1);
      expect(stats.untrusted_count).toBe(1);
      expect(stats.reads_this_month).toBeGreaterThanOrEqual(2);
      expect(ctx.memory.id).toBeTruthy();
    } finally {
      await local.close();
    }
  });

  it("runHookSessionStart requests remote markdown brief directly", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const expectedMd =
      "# demo-repo — Demo\ntokens=42/1200 omitted=0 dropped=0\n\n### [status/current] Ready · a/0101\n\nAll green.\n";

    const fakeFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        params: { name: string; arguments: Record<string, unknown> };
      };
      calls.push({ name: body.params.name, args: body.params.arguments });

      if (body.params.name === "project_list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                projects: [{ slug: "demo-repo", repo_url: null }],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: expectedMd }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const res = await runHookSessionStart({
      projectSlug: "demo-repo",
      url: "https://engram.example.com/mcp",
      apiKey: "sk_test_fake_key",
      fetchImpl: fakeFetch,
    });

    expect(res.injected).toBe(true);
    expect(res.projectSlug).toBe("demo-repo");
    expect(res.output).toBe(expectedMd);
    expect(calls[1]?.name).toBe("memory_get_brief");
    expect(calls[1]?.args["format"]).toBe("markdown");
    expect(calls[1]?.args["detail"]).toBe("compact");
  });

  it("formatBriefMarkdown tolerates JSON-deserialized ISO updated_at strings", () => {
    const md = formatBriefMarkdown({
      project: { id: "p1", slug: "engram", name: "Engram" },
      tokens_used: 50,
      max_tokens: 1200,
      omitted_lessons_count: 0,
      dropped: 0,
      items: [
        {
          id: "m1",
          scope: "project",
          logical_key: "status/current",
          title: "Ready",
          content: "Shipped v0.5.2.",
          tags: ["release"],
          source_agent: "antigravity",
          origin: "agent",
          updated_at: "2027-01-01T21:47:25.714Z" as unknown as Date,
          indexed: false,
          supersedes: {
            id: "00000000-0000-0000-0000-000000000001",
            title: "Prev",
            updated_at: "2026-12-31T10:00:00.000Z",
          },
        },
      ],
    });
    expect(md).toContain("### [status/current] Ready · a/0101 · ↑00000000");
    expect(md).toContain("Shipped v0.5.2.");
  });
});
