import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { memoryOps } from "@engram/core";
import {
  loadSnapshotFromDb,
  openLocalStorage,
  runCompileRules,
  runExport,
  runInit,
  runPush,
} from "@engram-team/cli";

const MIGRATIONS_DIR = resolve(process.cwd(), "db/migrations");

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CLI commands", () => {
  it("init merges .mcp.json and .cursor/mcp.json non-destructively", async () => {
    const cwd = makeTempDir("engram-init-");
    const mcpPath = join(cwd, ".mcp.json");
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { existing: { command: "echo" } } }, null, 2),
      "utf8",
    );

    // dry-run does not modify files
    const dry = await runInit({
      cwd,
      client: "all",
      url: "https://engram.example.com",
      apiKey: "sk_test",
      dryRun: true,
    });
    expect(dry.files.every((f) => f.action === "would_write")).toBe(true);
    expect(dry.codexSnippet).toContain("codex mcp add engram");
    expect(existsSync(join(cwd, ".cursor", "mcp.json"))).toBe(false);

    // real remote init merges preserving existing server
    const real = await runInit({
      cwd,
      client: "all",
      url: "https://engram.example.com",
      apiKey: "sk_test",
    });
    expect(real.mode).toBe("remote");
    const merged = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(merged.mcpServers["existing"]).toEqual({ command: "echo" });
    expect(merged.mcpServers["engram"]).toMatchObject({
      type: "http",
      url: "https://engram.example.com/mcp",
    });

    const cursorCfg = JSON.parse(
      readFileSync(join(cwd, ".cursor", "mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(cursorCfg.mcpServers["engram"]).toMatchObject({
      type: "http",
      url: "https://engram.example.com/mcp",
    });
  });

  it("export writes Markdown + YAML frontmatter and blocks path traversal", async () => {
    const local = await openLocalStorage({
      inMemory: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    const outDir = makeTempDir("engram-export-");
    try {
      await memoryOps.projectUpsert(local.pool, local.auth, {
        slug: "web-app",
        name: "Web App",
      });
      await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "web-app",
        key: "decisions/auth",
        title: "Auth Strategy",
        content: "Use OAuth 2.1 with PKCE and EdDSA JWKS.",
        tags: ["auth", "security"],
        source_agent: "claude-code",
        memory_type: "decision",
      });
      await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "workspace",
        title: "Always use FORCE RLS",
        content: "Enable FORCE ROW LEVEL SECURITY on tenant tables.",
        tags: ["rls", "postgres"],
        source_agent: "claude-code",
        pinned: true,
      });
      await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "user",
        title: "Prefer concise replies",
        content: "Keep explanations direct and structured.",
        tags: ["style"],
        source_agent: "cursor",
      });

      const snapshot = await loadSnapshotFromDb(local.pool, local.auth, {
        includePersonal: true,
      });

      // Inject malicious logical_key to confirm export stays inside outDir
      snapshot.projectContexts.push({
        project_slug: "../escape",
        memory: {
          ...snapshot.projectContexts[0]!.memory,
          logical_key: "../../evil/file",
          title: "Traversal attempt",
        },
      });

      const manifest = await runExport({
        outDir,
        includePersonal: true,
        snapshot,
      });
      expect(manifest.counts.projects).toBe(1);
      expect(manifest.counts.workspace_lessons).toBe(1);
      expect(manifest.counts.user_lessons).toBe(1);

      const authFile = readFileSync(
        join(outDir, "projects/web-app/decisions/auth.md"),
        "utf8",
      );
      expect(authFile).toContain("---");
      expect(authFile).toContain(`memory_type: "decision"`);
      expect(authFile).toContain("Use OAuth 2.1 with PKCE and EdDSA JWKS.");

      // Verify sanitized traversal stayed strictly inside outDir
      expect(
        manifest.files.every((f) => !f.includes("..")),
      ).toBe(true);
      expect(existsSync(join(outDir, "engram-export.json"))).toBe(true);
    } finally {
      await local.close();
    }
  });

  it("compile-rules generates claude, codex, and cursor (.mdc) files", async () => {
    const local = await openLocalStorage({
      inMemory: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    const cwd = makeTempDir("engram-rules-");
    try {
      await memoryOps.projectUpsert(local.pool, local.auth, {
        slug: "api",
        name: "API Service",
      });
      await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "api",
        key: "status/current",
        title: "Current Status",
        content: "v0.5.0 local mode ready.",
        tags: ["status"],
        source_agent: "claude-code",
      });
      await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "workspace",
        title: "Pinned rule",
        content: "Never commit .env files.",
        tags: ["security"],
        source_agent: "claude-code",
        pinned: true,
      });

      const snapshot = await loadSnapshotFromDb(local.pool, local.auth, {
        projectSlug: "api",
      });

      const claude = await runCompileRules({
        target: "claude",
        projectSlug: "api",
        cwd,
        snapshot,
      });
      expect(claude.outPath).toBe(join(cwd, "CLAUDE.md"));
      expect(claude.content).toContain("Generated by Engram");
      expect(claude.content).toContain("Never commit .env files.");

      const codex = await runCompileRules({
        target: "codex",
        projectSlug: "api",
        cwd,
        snapshot,
      });
      expect(codex.outPath).toBe(join(cwd, "AGENTS.md"));
      expect(codex.content).toContain("v0.5.0 local mode ready.");

      const cursor = await runCompileRules({
        target: "cursor",
        projectSlug: "api",
        cwd,
        snapshot,
      });
      expect(cursor.outPath).toBe(join(cwd, ".cursor", "rules", "engram.mdc"));
      expect(cursor.content).toMatch(/^---\ndescription: /);
      expect(cursor.content).toContain("alwaysApply: true");
    } finally {
      await local.close();
    }
  });

  it("push promotes local PGLite memories via MCP HTTP with dry-run and skip-user-lessons", async () => {
    const local = await openLocalStorage({
      inMemory: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      await memoryOps.projectUpsert(local.pool, local.auth, {
        slug: "team-app",
        name: "Team App",
      });
      await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "team-app",
        key: "status/current",
        title: "Current Status",
        content: "Ready to push to team server.",
        tags: ["status"],
        source_agent: "claude-code",
        memory_type: "handoff",
      });
      await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "workspace",
        title: "Team convention",
        content: "Use Conventional Commits.",
        tags: ["git"],
        source_agent: "claude-code",
        pinned: true,
      });
      await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "user",
        title: "Personal editor pref",
        content: "Use vim bindings.",
        tags: ["editor"],
        source_agent: "cursor",
      });

      const snapshot = await loadSnapshotFromDb(local.pool, local.auth, {
        includePersonal: true,
      });

      const dry = await runPush({
        url: "https://engram.example.com",
        dryRun: true,
        skipUserLessons: true,
        snapshot,
      });
      expect(dry.dryRun).toBe(true);
      expect(dry.projectsPushed).toBe(1);
      expect(dry.userLessonsSkipped).toBe(1);

      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          id: number;
          params: { name: string; arguments: Record<string, unknown> };
        };
        calls.push({ name: body.params.name, args: body.params.arguments });
        const payload =
          body.params.name === "memory_upsert_context"
            ? { created: true, revised: false }
            : body.params.name === "memory_save_lesson"
              ? { deduped: false }
              : { ok: true };
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const pushed = await runPush({
        url: "https://engram.example.com",
        apiKey: "sk_team_test",
        skipUserLessons: true,
        snapshot,
        fetchImpl: mockFetch,
      });
      expect(pushed.dryRun).toBe(false);
      expect(pushed.contextsCreated).toBe(1);
      expect(pushed.workspaceLessonsNew).toBe(1);
      expect(pushed.userLessonsNew).toBe(0);
      expect(pushed.userLessonsSkipped).toBe(1);
      expect(calls.map((c) => c.name)).toEqual([
        "project_upsert",
        "memory_upsert_context",
        "memory_save_lesson",
      ]);
      expect(calls[1]?.args["memory_type"]).toBe("handoff");
      expect(calls[2]?.args["pinned"]).toBe(true);
    } finally {
      await local.close();
    }
  });

  it("runInit configures all cross-tool LLM clients (Claude, Cursor, VS Code, Gemini, Codex, Windsurf)", async () => {
    const dir = makeTempDir("init-all");
    const res = await runInit({
      client: "all",
      cwd: dir,
      url: "https://engram.example.com",
      dryRun: true,
    });
    expect(res.mode).toBe("remote");
    const paths = res.files.map((f) => f.path);
    expect(paths.some((p) => p.endsWith(".mcp.json"))).toBe(true);
    expect(paths.some((p) => p.endsWith(".cursor/mcp.json"))).toBe(true);
    expect(paths.some((p) => p.endsWith(".vscode/mcp.json"))).toBe(true);
    expect(paths.some((p) => p.endsWith(".gemini/settings.json"))).toBe(true);
    expect(res.codexSnippet).toContain("codex mcp add engram");
    expect(res.windsurfSnippet).toContain("https://engram.example.com/mcp");

    const real = await runInit({
      client: "all",
      cwd: dir,
      url: "https://engram.example.com",
    });
    expect(real.files.every((f) => f.action === "created")).toBe(true);
    const vscodeCfg = JSON.parse(
      readFileSync(join(dir, ".vscode/mcp.json"), "utf8"),
    ) as { servers: { engram: { url: string } } };
    expect(vscodeCfg.servers.engram.url).toBe("https://engram.example.com/mcp");

    const geminiCfg = JSON.parse(
      readFileSync(join(dir, ".gemini/settings.json"), "utf8"),
    ) as { mcpServers: { engram: { url: string } } };
    expect(geminiCfg.mcpServers.engram.url).toBe(
      "https://engram.example.com/mcp",
    );
  });

  it("runInit local mode prefers engram binary in PATH over npx", async () => {
    const binDir = makeTempDir("engram-bin-");
    const fakeBin = join(
      binDir,
      process.platform === "win32" ? "engram.exe" : "engram",
    );
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", "utf8");
    if (process.platform !== "win32") {
      chmodSync(fakeBin, 0o755);
    }

    const cwd = makeTempDir("engram-init-local-");
    const withBin = await runInit({
      cwd,
      client: ["claude", "codex"],
      dryRun: true,
      pathEnv: binDir,
    });
    expect(withBin.files[0]?.serverConfig).toEqual({
      command: "engram",
      args: ["mcp"],
    });
    expect(withBin.codexSnippet).toBe("codex mcp add engram -- engram mcp");

    const fallback = await runInit({
      cwd,
      client: ["claude", "codex"],
      dryRun: true,
      pathEnv: "",
    });
    expect(fallback.files[0]?.serverConfig).toEqual({
      command: "npx",
      args: ["-y", "@engram-team/cli", "mcp"],
    });
    expect(fallback.codexSnippet).toBe(
      "codex mcp add engram -- npx -y @engram-team/cli mcp",
    );
  });
});
