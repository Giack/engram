import { execFileSync } from "node:child_process";
import {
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
  getWorkspaceTrustStats,
  memoryOps,
} from "@engram/core";
import {
  CURSOR_HOOK_MARKER,
  GIT_HOOK_END,
  GIT_HOOK_START,
  installHooks,
  openLocalStorage,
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

    // Pre-existing Git post-commit hook
    const gitHookPath = join(cwd, ".git/hooks/post-commit");
    mkdirSync(join(cwd, ".git/hooks"), { recursive: true });
    writeFileSync(gitHookPath, "#!/bin/sh\necho existing-git-hook\n", "utf8");

    // Install twice (second run must be idempotent)
    const first = installHooks({ cwd, projectSlug: "demo" });
    expect(first.changes.find((c) => c.target === "claude")?.action).toBe("updated");
    expect(first.changes.find((c) => c.target === "cursor")?.action).toBe("created");
    expect(first.changes.find((c) => c.target === "git")?.action).toBe("updated");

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

    const postCommit = readFileSync(gitHookPath, "utf8");
    expect(postCommit).toContain("echo existing-git-hook");
    expect(postCommit).toContain(GIT_HOOK_START);
    expect(postCommit).toContain(GIT_HOOK_END);
    expect((statSync(gitHookPath).mode & 0o111) !== 0).toBe(true);

    // Uninstall leaves only user entries behind
    const removed = uninstallHooks({ cwd });
    expect(removed.changes.every((c) => c.action === "removed")).toBe(true);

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
});
