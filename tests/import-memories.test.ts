import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  LESSON_CONTENT_MAX,
  PROJECT_CONTENT_MAX,
  dedupePlannedContexts,
  detectAdapter,
  expandChunkedLessons,
  formatAgentDryRun,
  inferClaudeProjectSlug,
  parseFrontmatter,
  planAgentImport,
  toProjectSlug,
  toValidTags,
  validateAgentImportPlan,
} from "../scripts/lib/importers/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `engram-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("importers shared utils", () => {
  it("parseFrontmatter parses strings, booleans, inline arrays, and block lists", () => {
    const md = [
      "---",
      'name: "My Memory"',
      "type: feedback",
      "alwaysApply: true",
      "globs: [src/**/*.ts, tests/*.ts]",
      "tags:",
      "  - TypeScript",
      "  - 'best-practices'",
      "---",
      "# Body",
      "",
      "Content here.",
    ].join("\n");

    const parsed = parseFrontmatter(md);
    expect(parsed.attributes).toEqual({
      name: "My Memory",
      type: "feedback",
      alwaysApply: true,
      globs: ["src/**/*.ts", "tests/*.ts"],
      tags: ["TypeScript", "best-practices"],
    });
    expect(parsed.body).toBe("# Body\n\nContent here.");
  });

  it("toProjectSlug and toValidTags normalize invalid tokens", () => {
    expect(toProjectSlug("My_Cool App!!")).toBe("my-cool-app");
    expect(toProjectSlug("___")).toBe("imported-project");
    expect(
      toValidTags(["TypeScript", "bad_tag", "bad_tag", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]),
    ).toEqual(["typescript", "bad-tag", "a", "b", "c", "d", "e", "f", "g", "h"]);
  });

  it("expandChunkedLessons splits oversized lessons under LESSON_CONTENT_MAX", () => {
    const para = `${"word ".repeat(150).trim()}\n\n`;
    const big = para.repeat(10);
    expect(big.length).toBeGreaterThan(LESSON_CONTENT_MAX);
    const parts = expandChunkedLessons({
      title: "Huge Lesson",
      content: big,
      tags: ["imported"],
      source_path: "test.md",
    });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]!.title).toBe("Huge Lesson (part 1)");
    for (const p of parts) {
      expect(p.content.length).toBeLessThanOrEqual(LESSON_CONTENT_MAX);
    }
  });

  it("dedupePlannedContexts disambiguates duplicate keys", () => {
    const items = dedupePlannedContexts([
      {
        project_slug: "app",
        key: "rules/style",
        title: "One",
        content: "A",
        tags: ["imported"],
        source_path: "a.md",
      },
      {
        project_slug: "app",
        key: "rules/style",
        title: "Two",
        content: "B",
        tags: ["imported"],
        source_path: "b.md",
      },
    ]);
    expect(items.map((i) => i.key)).toEqual(["rules/style", "rules/style-2"]);
  });

  it("inferClaudeProjectSlug decodes encoded directory names", () => {
    expect(inferClaudeProjectSlug("-Users-alice-Workspace-my-app")).toBe(
      "my-app",
    );
    expect(inferClaudeProjectSlug("-home-bob-repos-api-server")).toBe(
      "api-server",
    );
  });
});

describe("claude-code adapter", () => {
  it("imports multi-project memory dir, routes frontmatter types, and strips index links", () => {
    const root = makeTempDir("claude-projects");
    writeRel(
      root,
      "-Users-alice-Workspace-my-app/memory/MEMORY.md",
      [
        "# Memory Index",
        "",
        "- [User Prefs](user_prefs.md) — tone",
        "- [Feedback](feedback_diff.md) — diffs",
        "- [Arch](project_arch.md) — arch notes",
        "- [External](ref_docs.md) — docs",
        "",
        "Keep summaries short.",
      ].join("\n"),
    );
    writeRel(
      root,
      "-Users-alice-Workspace-my-app/memory/user_prefs.md",
      "---\nname: User Tone\ntype: user\ntags: [style]\n---\nReply in concise English.\n",
    );
    writeRel(
      root,
      "-Users-alice-Workspace-my-app/memory/feedback_diff.md",
      "---\nname: Diff Feedback\ntype: feedback\n---\nAvoid unrelated refactors.\n",
    );
    writeRel(
      root,
      "-Users-alice-Workspace-my-app/memory/project_arch.md",
      "---\nname: Architecture\ntype: project\n---\nUse Postgres RLS everywhere.\n",
    );
    writeRel(
      root,
      "-Users-alice-Workspace-my-app/memory/ref_docs.md",
      "---\nname: Runbook Link\ntype: reference\n---\nSee internal runbook for deploys.\n",
    );

    expect(detectAdapter(root)).toBe("claude-code");
    const plan = planAgentImport("auto", { source: root });
    expect(validateAgentImportPlan(plan)).toEqual([]);
    expect(plan.adapter).toBe("claude-code");
    expect(plan.projects).toEqual([{ slug: "my-app", name: "My App" }]);
    expect(plan.userLessons).toHaveLength(1);
    expect(plan.userLessons[0]!.tags).toEqual(
      expect.arrayContaining(["imported", "claude-code", "user", "style"]),
    );
    expect(plan.workspaceLessons).toHaveLength(1);
    expect(plan.workspaceLessons[0]!.title).toBe("Diff Feedback");

    const idx = plan.projectContexts.find((c) => c.key === "memory/index");
    expect(idx?.content).toBe("Keep summaries short.");
    expect(
      plan.projectContexts.some((c) => c.key === "memory/project-arch"),
    ).toBe(true);
    expect(
      plan.projectContexts.some((c) => c.key === "reference/ref-docs"),
    ).toBe(true);
  });

  it("imports repo CLAUDE.md and .claude/rules/*.md", () => {
    const repo = makeTempDir("claude-repo");
    writeRel(
      repo,
      "CLAUDE.md",
      "# Repo Guide\n\nIntro notes.\n\n## Testing\n\nRun pnpm test.\n",
    );
    writeRel(
      repo,
      ".claude/rules/security.md",
      "---\nname: Security Rule\n---\nNever commit secrets.\n",
    );

    expect(detectAdapter(repo)).toBe("claude-code");
    const plan = planAgentImport("claude-code", {
      source: repo,
      projectSlug: "acme-web",
    });
    expect(validateAgentImportPlan(plan)).toEqual([]);
    expect(plan.projectContexts.map((c) => c.key).sort()).toEqual([
      "claude/overview",
      "claude/rules/security",
      "claude/testing",
    ]);
  });
});

describe("codex adapter", () => {
  it("imports global .codex dir into user/workspace lessons", () => {
    const parent = makeTempDir("codex-home");
    const codexDir = join(parent, ".codex");
    writeRel(
      codexDir,
      "AGENTS.md",
      "# Global\n\n## Style\n\nPrefer explicit types.\n",
    );
    writeRel(
      codexDir,
      "memories/team.md",
      "---\ntitle: Shared Convention\n---\nUse rebase merges.\n",
    );
    writeRel(
      codexDir,
      "memories/personal.md",
      "---\ntitle: Personal Pref\nscope: user\n---\nPrefer concise replies.\n",
    );

    expect(detectAdapter(codexDir)).toBe("codex");
    const plan = planAgentImport("auto", { source: codexDir });
    expect(validateAgentImportPlan(plan)).toEqual([]);
    expect(plan.projects).toEqual([]);
    expect(plan.userLessons.map((l) => l.title)).toEqual(
      expect.arrayContaining(["Style", "Personal Pref"]),
    );
    expect(plan.workspaceLessons.map((l) => l.title)).toEqual([
      "Shared Convention",
    ]);
  });

  it("imports repo AGENTS.md, AGENTS.override.md, and nested AGENTS.md", () => {
    const repo = makeTempDir("codex-repo");
    writeRel(repo, "AGENTS.md", "# Root\n\n## Commands\n\nUse pnpm.\n");
    writeRel(repo, "AGENTS.override.md", "Local override instructions.\n");
    writeRel(repo, "apps/api/AGENTS.md", "## API\n\nUse Hono.\n");

    expect(detectAdapter(repo)).toBe("codex");
    const plan = planAgentImport("codex", {
      source: repo,
      projectSlug: "codex-app",
    });
    expect(validateAgentImportPlan(plan)).toEqual([]);
    expect(plan.projectContexts.map((c) => c.key).sort()).toEqual([
      "codex/agents/apps/api/api",
      "codex/agents/commands",
      "codex/override",
    ]);
  });
});

describe("grok-build adapter", () => {
  it("imports GROK.md, .grok/rules, and .grok/memories.json", () => {
    const repo = makeTempDir("grok-repo");
    writeRel(repo, "GROK.md", "# Grok Guide\n\n## Workflow\n\nShip small PRs.\n");
    writeRel(repo, ".grok/rules/style.md", "Keep diffs minimal.\n");
    writeRel(
      repo,
      ".grok/memories.json",
      JSON.stringify({
        memories: [
          {
            title: "User Pref",
            content: "Answer in Italian.",
            scope: "user",
            tags: ["lang"],
          },
          {
            title: "Team Note",
            content: "Always run CI before merge.",
            scope: "workspace",
            pinned: true,
          },
          {
            key: "deploy-notes",
            title: "Deploy Notes",
            content: "Deploy via Vercel.",
            scope: "project",
          },
        ],
      }),
    );

    expect(detectAdapter(repo)).toBe("grok-build");
    const plan = planAgentImport("auto", {
      source: repo,
      projectSlug: "grok-app",
    });
    expect(validateAgentImportPlan(plan)).toEqual([]);
    expect(plan.userLessons).toHaveLength(1);
    expect(plan.workspaceLessons).toHaveLength(1);
    expect(plan.workspaceLessons[0]!.pinned).toBe(true);
    expect(plan.projectContexts.map((c) => c.key).sort()).toEqual([
      "grok/memory/deploy-notes",
      "grok/rules/style",
      "grok/workflow",
    ]);
  });
});

describe("cursor adapter", () => {
  it("imports .cursor/rules/*.mdc with metadata and .cursorrules", () => {
    const repo = makeTempDir("cursor-repo");
    writeRel(
      repo,
      ".cursor/rules/typescript.mdc",
      [
        "---",
        "description: TypeScript conventions",
        'globs: "*.ts, *.tsx"',
        "alwaysApply: true",
        "---",
        "Prefer strict null checks.",
      ].join("\n"),
    );
    writeRel(
      repo,
      ".cursorrules",
      "## Formatting\n\nUse Prettier defaults.\n",
    );

    expect(detectAdapter(repo)).toBe("cursor");
    const plan = planAgentImport("auto", {
      source: repo,
      projectSlug: "cursor-app",
    });
    expect(validateAgentImportPlan(plan)).toEqual([]);
    expect(plan.projectContexts).toHaveLength(2);
    const tsRule = plan.projectContexts.find(
      (c) => c.key === "cursor/rules/typescript",
    );
    expect(tsRule?.title).toBe("TypeScript conventions");
    expect(tsRule?.content).toContain("Globs: *.ts, *.tsx");
    expect(tsRule?.content).toContain("Always apply: true");
    expect(tsRule?.tags).toContain("always-apply");
  });
});

describe("markdown adapter", () => {
  it("imports generic multi-project markdown tree without legacy personal tags", () => {
    const fixture = join(process.cwd(), "tests/fixtures/markdown-context");
    expect(detectAdapter(fixture)).toBe("markdown");
    const plan = planAgentImport("markdown", { source: fixture });
    expect(validateAgentImportPlan(plan)).toEqual([]);
    expect(plan.projects.length).toBe(2);
    expect(
      plan.projectContexts.every((c) => c.tags.includes("markdown")),
    ).toBe(true);
    const dry = formatAgentDryRun(plan);
    expect(dry).toContain("Adapter: markdown");
    expect(dry).toContain("Validation: OK");
  });

  it("chunks oversized markdown sections under PROJECT_CONTENT_MAX", () => {
    const dir = makeTempDir("md-big");
    const big = `${"paragraph word ".repeat(120).trim()}\n\n`.repeat(12);
    expect(big.length).toBeGreaterThan(PROJECT_CONTENT_MAX);
    writeRel(dir, "spec.md", `# Big Spec\n\n## Details\n\n${big}\n`);

    const plan = planAgentImport("markdown", {
      source: dir,
      projectSlug: "big-md",
    });
    expect(validateAgentImportPlan(plan)).toEqual([]);
    expect(plan.projectContexts.length).toBeGreaterThan(1);
    for (const c of plan.projectContexts) {
      expect(c.content.length).toBeLessThanOrEqual(PROJECT_CONTENT_MAX);
    }
  });
});
