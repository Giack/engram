import { describe, expect, it } from "vitest";
import { join } from "node:path";
import {
  UpsertProjectContextInputSchema,
  SaveLessonInputSchema,
  SavePersonalLessonInputSchema,
} from "@engram/core";
import {
  chunkContent,
  discoverContextTree,
  expandChunkedRecords,
  formatDryRun,
  mapHeadingToLogicalKey,
  parseInboxEntries,
  parseProfileLessons,
  planImport,
  splitH2Sections,
  toKebabSlug,
  validateImportPlan,
  PROJECT_CONTENT_MAX,
  SOURCE_AGENT,
} from "../scripts/lib/context-import.js";

const FIXTURE = join(process.cwd(), "tests/fixtures/markdown-context");

describe("context-import pure helpers", () => {
  it("maps Italian and English H2 headings to canonical keys", () => {
    expect(mapHeadingToLogicalKey("Stato")).toBe("status/current");
    expect(mapHeadingToLogicalKey("Status")).toBe("status/current");
    expect(mapHeadingToLogicalKey("Decisioni")).toBe("decisions/log");
    expect(mapHeadingToLogicalKey("Decisions")).toBe("decisions/log");
    expect(mapHeadingToLogicalKey("Prossimi passi")).toBe("next-steps");
    expect(mapHeadingToLogicalKey("Next steps")).toBe("next-steps");
    expect(mapHeadingToLogicalKey("Link")).toBe("links");
    expect(mapHeadingToLogicalKey("Links")).toBe("links");
    expect(mapHeadingToLogicalKey("Architettura")).toBe("arch/overview");
    expect(mapHeadingToLogicalKey("Architecture")).toBe("arch/overview");
  });

  it("maps custom headings to notes/<kebab> with valid LogicalKey", () => {
    const key = mapHeadingToLogicalKey("Note libere", {
      customNamespace: "notes",
    });
    expect(key).toBe("notes/note-libere");
    expect(key).toMatch(/^[a-z0-9/_-]+$/);
    expect(key.length).toBeLessThanOrEqual(120);
  });

  it("splits on ## and preserves non-empty intro as overview", () => {
    const sections = splitH2Sections(
      "# Title\n\nIntro text.\n\n## Stato\n\nVerde.\n",
    );
    expect(sections).toEqual([
      { heading: "", content: "Intro text." },
      { heading: "Stato", content: "Verde." },
    ]);
  });

  it("chunks content over 8000 chars on paragraph boundaries", () => {
    const para = ("word ".repeat(200)).trim() + "\n\n";
    const content = para.repeat(20);
    expect(content.length).toBeGreaterThan(PROJECT_CONTENT_MAX);
    const parts = chunkContent(content, PROJECT_CONTENT_MAX);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(PROJECT_CONTENT_MAX);
      expect(p.length).toBeGreaterThan(0);
    }
    expect(parts.join("").replace(/\s+/g, "")).toBe(
      content.replace(/\s+/g, ""),
    );

    const records = expandChunkedRecords({
      project_slug: "big",
      key: "status/current",
      title: "Stato",
      content,
      tags: ["imported"],
      source_path: "projects/big.md",
    });
    expect(records[0]!.key).toBe("status/current/part-1");
    expect(records[1]!.key).toBe("status/current/part-2");
    for (const r of records) {
      const parsed = UpsertProjectContextInputSchema.safeParse({
        project_slug: r.project_slug,
        key: r.key,
        title: r.title,
        content: r.content,
        tags: r.tags,
        source_agent: SOURCE_AGENT,
      });
      expect(parsed.success).toBe(true);
    }
  });

  it("parses profile.md into personal lessons with profile tags", () => {
    const lessons = parseProfileLessons(
      `# Profilo\n\nCiao.\n\n## Preferenze\n\nConciso.\n\n## Stack\n\n- Go\n`,
    );
    expect(lessons.map((l) => l.title)).toEqual([
      "Profilo",
      "Preferenze",
      "Stack",
    ]);
    expect(lessons[1]!.tags).toEqual(["profile", "preferenze"]);
    for (const lesson of lessons) {
      expect(
        SavePersonalLessonInputSchema.safeParse({
          title: lesson.title,
          content: lesson.content,
          tags: lesson.tags,
          source_agent: SOURCE_AGENT,
        }).success,
      ).toBe(true);
    }
  });

  it("parses inbox.md dated bullets with author tags and continuations", () => {
    const entries = parseInboxEntries(
      `# Inbox\n\n` +
        `- 2026-12-01 [claude-code] Prima.\n` +
        `- 2026-12-02 [idea-lab] Seconda.\n` +
        `- 2026-12-03 Senza autore.\n` +
        `- 2026-12-04 [Bad_Author] Invalido.\n` +
        `  Continuazione.\n`,
    );
    expect(entries).toHaveLength(4);
    expect(entries[0]!.tags).toEqual(["inbox", "claude-code"]);
    expect(entries[1]!.tags).toEqual(["inbox", "idea-lab"]);
    expect(entries[2]!.tags).toEqual(["inbox"]);
    expect(entries[3]!.tags).toEqual(["inbox"]); // Bad_Author rejected
    expect(entries[3]!.content).toContain("Continuazione");
    for (const e of entries) {
      expect(
        SaveLessonInputSchema.safeParse({
          title: e.title,
          content: e.content,
          tags: e.tags,
          source_agent: SOURCE_AGENT,
        }).success,
      ).toBe(true);
    }
  });

  it("discovers projects, nested docs, and ignores README/supabase/hidden", () => {
    const tree = discoverContextTree(FIXTURE);
    const slugs = tree.projects.map((p) => p.slug).sort();
    expect(slugs).toEqual(["big-project", "demo-app"]);
    const demo = tree.projects.find((p) => p.slug === "demo-app")!;
    expect(demo.rootMdPath).toBe("projects/demo-app.md");
    expect(demo.docs.map((d) => d.docSlug)).toEqual(["spec-v1"]);
    expect(tree.profileMd).toBeTruthy();
    expect(tree.inboxMd).toBeTruthy();
  });

  it("plans subdirectory docs under docs/<doc-slug>", () => {
    const plan = planImport(FIXTURE);
    const docKeys = plan.projectContexts
      .filter((c) => c.project_slug === "demo-app" && c.key.startsWith("docs/"))
      .map((c) => c.key)
      .sort();
    expect(docKeys).toContain("docs/spec-v1/overview");
    expect(docKeys).toContain("docs/spec-v1/obiettivo");
    expect(docKeys).toContain("docs/spec-v1/rischi");
  });

  it("plans Italian H2 mapping and custom notes keys for project roots", () => {
    const plan = planImport(FIXTURE);
    const keys = plan.projectContexts
      .filter(
        (c) => c.project_slug === "demo-app" && !c.key.startsWith("docs/"),
      )
      .map((c) => c.key)
      .sort();
    expect(keys).toEqual(
      expect.arrayContaining([
        "overview",
        "status/current",
        "decisions/log",
        "next-steps",
        "links",
        "arch/overview",
        "notes/note-libere",
      ]),
    );
  });

  it("chunks oversized project sections into part-N keys", () => {
    const plan = planImport(FIXTURE);
    const statusParts = plan.projectContexts.filter(
      (c) =>
        c.project_slug === "big-project" &&
        c.key.startsWith("status/current/part-"),
    );
    expect(statusParts.length).toBeGreaterThan(1);
    for (const part of statusParts) {
      expect(part.content.length).toBeLessThanOrEqual(PROJECT_CONTENT_MAX);
    }
  });

  it("validates the full fixture plan against Zod schemas", () => {
    const plan = planImport(FIXTURE);
    const issues = validateImportPlan(plan);
    expect(issues).toEqual([]);
    expect(plan.workspaceLessons.length).toBe(4);
    expect(plan.userLessons.length).toBeGreaterThanOrEqual(2);
    // dry-run formatter must not throw and should report OK
    const text = formatDryRun(plan);
    expect(text).toContain("Validation: OK");
    expect(text).toContain("Projects discovered: 2");
  });

  it("toKebabSlug strips accents", () => {
    expect(toKebabSlug("Architettura")).toBe("architettura");
    expect(toKebabSlug("Prossimi passi")).toBe("prossimi-passi");
  });
});
