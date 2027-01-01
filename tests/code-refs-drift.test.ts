import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DRIFT_COMMENT_MARKER,
  codePathMatchesFile,
  evaluateCodeDrift,
  formatDriftMarkdown,
  listMemories,
  memoryOps,
  normalizeCodePath,
  parseGitNameStatus,
  updateMemory,
} from "@engram/core";
import {
  openLocalStorage,
  runCheckDrift,
  runCli,
  runExport,
  runPush,
} from "@engram-team/cli";

const MIGRATIONS_DIR = join(process.cwd(), "db/migrations");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `engram-drift-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("code-refs & drift pure helpers", () => {
  it("normalizes repo paths and rejects traversal segments", () => {
    expect(normalizeCodePath("./packages\\core//src/auth.ts")).toBe(
      "packages/core/src/auth.ts",
    );
    expect(normalizeCodePath("/apps/web/src/")).toBe("apps/web/src");
    expect(() => normalizeCodePath("../secret.env")).toThrow(/traversal/);
    expect(() => normalizeCodePath("src/../../etc/passwd")).toThrow(/traversal/);
    expect(() => normalizeCodePath("   ")).toThrow(/empty/);
  });

  it("matches exact files, directory prefixes, and globs", () => {
    expect(codePathMatchesFile("src/auth.ts", "src/auth.ts")).toBe(true);
    expect(codePathMatchesFile("src/auth.ts", "src/auth.test.ts")).toBe(false);
    expect(codePathMatchesFile("packages/core/src", "packages/core/src/ops.ts")).toBe(true);
    expect(codePathMatchesFile("packages/core/src", "packages/core/src2/ops.ts")).toBe(false);
    expect(codePathMatchesFile("packages/**/*.ts", "packages/core/src/ops.ts")).toBe(true);
    expect(codePathMatchesFile("packages/*/src/*.ts", "packages/core/src/ops.ts")).toBe(true);
    expect(codePathMatchesFile("packages/*/src/*.ts", "packages/core/src/sub/ops.ts")).toBe(false);
    expect(codePathMatchesFile("src/v?.ts", "src/v1.ts")).toBe(true);
  });

  it("parses git diff --name-status output including renames and deletions", () => {
    const out = [
      "M\tpackages/core/src/rate-limit.ts",
      "A\tpackages/core/src/code-refs.ts",
      "D\tlegacy/old-auth.ts",
      "R092\tsrc/old-name.ts\tsrc/new-name.ts",
    ].join("\n");

    expect(parseGitNameStatus(out)).toEqual([
      { status: "modified", path: "packages/core/src/rate-limit.ts" },
      { status: "added", path: "packages/core/src/code-refs.ts" },
      { status: "deleted", path: "legacy/old-auth.ts" },
      {
        status: "renamed",
        previous_path: "src/old-name.ts",
        path: "src/new-name.ts",
      },
    ]);
  });

  it("evaluates severity (high for delete/rename, medium for modify) and renders PR markdown marker", () => {
    const now = new Date("2027-01-01T00:00:00.000Z");
    const report = evaluateCodeDrift(
      [
        { status: "modified", path: "src/rate-limit.ts" },
        { status: "renamed", previous_path: "src/legacy-auth.ts", path: "src/auth.ts" },
      ],
      [
        {
          id: "m1",
          scope: "workspace",
          project_slug: null,
          logical_key: null,
          title: "Rate limit sliding window decision",
          memory_type: "decision",
          source_agent: "claude-code",
          updated_at: now,
          verified_at: null,
          code_refs: [{ path: "src/rate-limit.ts", symbol: "RateLimiter" }],
        },
        {
          id: "m2",
          scope: "project",
          project_slug: "api",
          logical_key: "decisions/auth",
          title: "Legacy auth flow",
          memory_type: "decision",
          source_agent: "cursor",
          updated_at: now,
          verified_at: null,
          code_refs: [{ path: "src/legacy-auth.ts" }],
        },
      ],
    );

    expect(report.high_count).toBe(1);
    expect(report.medium_count).toBe(1);
    expect(report.drifted_memories[0]!.memory_id).toBe("m2");
    expect(report.drifted_memories[0]!.severity).toBe("high");
    expect(report.drifted_memories[1]!.severity).toBe("medium");

    const md = formatDriftMarkdown(report, {
      dashboardUrl: "https://engram.example.com",
      baseRef: "origin/main",
      headRef: "feat/auth",
    });
    expect(md.startsWith(DRIFT_COMMENT_MARKER)).toBe(true);
    expect(md).toContain("🔴 High");
    expect(md).toContain("🟡 Medium");
    expect(md).toContain("https://engram.example.com/memories?q=");
  });
});

describe("code_refs & PR drift end-to-end on PGLite", () => {
  it("supports code_refs CRUD, path-aware brief/search, drift marking, verification, export, and push", async () => {
    const local = await openLocalStorage({
      inMemory: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    const outDir = makeTempDir("export");
    try {
      await memoryOps.projectUpsert(local.pool, local.auth, {
        slug: "api",
        name: "API Service",
      });

      const ctx = await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "api",
        key: "decisions/rate-limit",
        title: "Sliding window rate limiting",
        content: "Use sliding window counter per workspace bucket.",
        tags: ["architecture"],
        source_agent: "claude-code",
        memory_type: "decision",
        code_refs: [
          { path: "packages/core/src/rate-limit.ts", symbol: "RateLimiter" },
        ],
      });
      expect(ctx.memory.code_refs).toHaveLength(1);

      // Metadata-only update attaching an extra code_ref should NOT be a no-op
      const ctxUpdated = await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "api",
        key: "decisions/rate-limit",
        title: "Sliding window rate limiting",
        content: "Use sliding window counter per workspace bucket.",
        tags: ["architecture"],
        source_agent: "claude-code",
        memory_type: "decision",
        code_refs: [
          { path: "packages/core/src/rate-limit.ts", symbol: "RateLimiter" },
          { path: "packages/core/src/quotas.ts" },
        ],
      });
      expect(ctxUpdated.revised).toBe(true);
      expect(ctxUpdated.memory.code_refs).toHaveLength(2);

      // Lesson with NO overlapping project tag — surfaced by brief `paths`
      const lesson = await memoryOps.saveLesson(local.pool, local.auth, {
        scope: "workspace",
        title: "Keep token validation strict",
        content: "Never bypass JWKS issuer checks in production auth middleware.",
        tags: ["security-only"],
        source_agent: "cursor",
        memory_type: "incident",
        code_refs: [{ path: "apps/mcp/src/**/*.ts" }],
      });
      expect(lesson.memory.code_refs[0]!.path).toBe("apps/mcp/src/**/*.ts");

      // Brief with paths includes lesson even without tag overlap
      const briefWithPath = await memoryOps.getBrief(local.pool, local.auth, {
        project_slug: "api",
        paths: ["apps/mcp/src/app.ts"],
        detail: "full",
      });
      expect(briefWithPath.items.some((i) => i.id === lesson.memory.id)).toBe(true);

      // Search filtered by paths glob
      const searchHits = await memoryOps.search(local.pool, local.auth, {
        query: "JWKS",
        paths: ["apps/mcp/src/app.ts"],
      });
      expect(searchHits.hits.some((h) => h.id === lesson.memory.id)).toBe(true);

      const searchMiss = await memoryOps.search(local.pool, local.auth, {
        query: "JWKS",
        paths: ["unrelated/file.ts"],
      });
      expect(searchMiss.hits).toHaveLength(0);

      // Run check-drift with markStale=true
      const drift = await runCheckDrift({
        pool: local.pool,
        auth: local.auth,
        files: [
          { status: "deleted", path: "packages/core/src/rate-limit.ts" },
        ],
        markStale: true,
      });
      expect(drift.high_count).toBe(1);
      expect(drift.drifted_memories[0]!.memory_id).toBe(ctx.memory.id);

      // Dashboard lists stale memories and clears staleness on mark_verified
      const staleList = await listMemories(local.pool, local.auth, {
        only_stale: true,
      });
      expect(staleList.memories.some((m) => m.id === ctx.memory.id)).toBe(true);

      const verified = await updateMemory(local.pool, local.auth, {
        memory_id: ctx.memory.id,
        mark_verified: true,
      });
      expect(verified.memory.stale_detected_at).toBeNull();
      expect(verified.memory.stale_reason).toBeNull();
      expect(verified.memory.verified_at).not.toBeNull();

      // Export preserves code_refs in YAML frontmatter
      await runExport({
        outDir,
        dataDir: undefined,
        snapshot: {
          projects: [
            {
              id: "p1",
              slug: "api",
              name: "API Service",
              repo_url: null,
              default_tags: [],
              archived_at: null,
              created_at: new Date(),
            },
          ],
          projectContexts: [{ project_slug: "api", memory: ctxUpdated.memory }],
          workspaceLessons: [lesson.memory],
          userLessons: [],
        },
      });
      const exportedMd = readFileSync(
        join(outDir, "projects/api/decisions/rate-limit.md"),
        "utf8",
      );
      expect(exportedMd).toContain("code_refs:");
      expect(exportedMd).toContain(`path: "packages/core/src/rate-limit.ts"`);

      // Push forwards code_refs over MCP HTTP
      const sentArgs: Array<{ name: string; args: Record<string, unknown> }> = [];
      await runPush({
        url: "https://engram.example.com",
        apiKey: "sk_test_123",
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as {
            params: { name: string; arguments: Record<string, unknown> };
          };
          sentArgs.push({
            name: body.params.name,
            args: body.params.arguments,
          });
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { structuredContent: { created: true, deduped: false } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
        snapshot: {
          projects: [],
          projectContexts: [{ project_slug: "api", memory: ctxUpdated.memory }],
          workspaceLessons: [lesson.memory],
          userLessons: [],
        },
      });

      expect(sentArgs[0]!.args["code_refs"]).toEqual(ctxUpdated.memory.code_refs);
      expect(sentArgs[1]!.args["code_refs"]).toEqual(lesson.memory.code_refs);
    } finally {
      await local.close();
    }
  });

  it("CLI check-drift returns exit code 2 with --fail-on-drift when drift exists", async () => {
    const dataDir = makeTempDir("pgdata");
    const local = await openLocalStorage({
      dataDir,
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      await memoryOps.projectUpsert(local.pool, local.auth, {
        slug: "web",
        name: "Web App",
      });
      await memoryOps.upsertContext(local.pool, local.auth, {
        project_slug: "web",
        key: "decisions/auth",
        title: "PKCE auth rule",
        content: "Always require S256 PKCE.",
        tags: ["auth"],
        source_agent: "claude-code",
        code_refs: [{ path: "apps/web/src/lib/auth.ts" }],
      });
    } finally {
      await local.close();
    }

    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const driftCode = await runCli([
        "check-drift",
        "--data-dir",
        dataDir,
        "--files",
        "apps/web/src/lib/auth.ts",
        "--fail-on-drift",
        "--markdown",
      ]);
      expect(driftCode).toBe(2);
      expect(chunks.join("")).toContain(DRIFT_COMMENT_MARKER);

      chunks.length = 0;
      const cleanCode = await runCli([
        "check-drift",
        "--data-dir",
        dataDir,
        "--files",
        "README.md",
        "--fail-on-drift",
        "--json",
      ]);
      expect(cleanCode).toBe(0);
      const parsed = JSON.parse(chunks.join("")) as { drifted_memories: unknown[] };
      expect(parsed.drifted_memories).toHaveLength(0);
    } finally {
      process.stdout.write = origWrite;
    }
  });
});
