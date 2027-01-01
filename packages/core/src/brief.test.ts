import { describe, expect, it } from "vitest";
import {
  BRIEF_QUOTAS,
  applyBriefDetail,
  formatBriefMarkdown,
  isLessonRelevant,
  packBrief,
  packBriefWithQuotas,
  rankCandidates,
  rankLessonCandidates,
  recencyDecayFactor,
  tagOverlapCount,
  type BriefItem,
  type BriefResult,
} from "./brief.js";
import type { Memory } from "./types.js";

function mem(
  partial: Partial<Memory> & Pick<Memory, "id" | "scope" | "title" | "content">,
): Memory {
  return {
    workspace_id: partial.workspace_id ?? "ws",
    project_id: partial.project_id ?? null,
    owner_user_id: partial.owner_user_id ?? "u",
    logical_key: partial.logical_key ?? null,
    tags: partial.tags ?? [],
    status: "active",
    superseded_by: null,
    source_agent: "test",
    origin: "agent",
    content_hash: "h",
    pinned: partial.pinned ?? false,
    memory_type: partial.memory_type ?? null,
    expires_at: partial.expires_at ?? null,
    last_hit_at: partial.last_hit_at ?? null,
    created_at: partial.created_at ?? new Date("2026-01-01"),
    updated_at: partial.updated_at ?? new Date("2026-01-02"),
    ...partial,
  };
}

describe("packBrief", () => {
  it("respects max_tokens and returns valid structure", () => {
    const project = { id: "p", slug: "demo", name: "Demo" };
    const candidates = rankCandidates(
      [
        mem({
          id: "1",
          scope: "project",
          logical_key: "status/current",
          title: "Status",
          content: "A".repeat(2000),
          project_id: "p",
        }),
      ],
      [
        mem({
          id: "2",
          scope: "workspace",
          title: "Lesson",
          content: "B".repeat(2000),
        }),
      ],
      [
        mem({
          id: "3",
          scope: "user",
          title: "Personal",
          content: "C".repeat(2000),
          workspace_id: null,
        }),
      ],
    );

    const brief = packBrief(project, candidates, 400);
    expect(brief.max_tokens).toBe(400);
    expect(brief.tokens_used).toBeLessThanOrEqual(400);
    expect(brief.items.length).toBeGreaterThan(0);
    expect(brief.items[0]?.scope).toBe("project");
    expect(brief.dropped + brief.items.filter((i) => i.trimmed).length).toBeGreaterThan(0);
    JSON.parse(JSON.stringify(brief));
  });
});

describe("packBriefWithQuotas", () => {
  it("enforces 65% / 20% (max 5) / 15% (max 3) budgets", () => {
    const project = { id: "p", slug: "demo", name: "Demo" };
    const maxTokens = 1000;
    const projectCands = [
      mem({
        id: "p1",
        scope: "project",
        logical_key: "status/current",
        title: "Status",
        content: "P".repeat(4000),
        project_id: "p",
      }),
    ].map((memory) => ({ memory, score: 1100 }));

    const wsCands = Array.from({ length: 8 }, (_, i) =>
      mem({
        id: `w${i}`,
        scope: "workspace",
        title: `WS ${i}`,
        content: "W".repeat(800),
        pinned: i === 0,
        tags: ["core"],
        updated_at: new Date(`2026-01-${String(i + 1).padStart(2, "0")}`),
      }),
    ).map((memory, i) => ({ memory, score: 100 - i }));

    const userCands = Array.from({ length: 5 }, (_, i) =>
      mem({
        id: `u${i}`,
        scope: "user",
        title: `User ${i}`,
        content: "U".repeat(800),
        workspace_id: null,
        tags: ["style"],
      }),
    ).map((memory, i) => ({ memory, score: 50 - i }));

    const brief = packBriefWithQuotas(
      project,
      projectCands,
      wsCands,
      userCands,
      maxTokens,
      13 - 0,
    );

    expect(brief.tokens_used).toBeLessThanOrEqual(maxTokens);
    const wsItems = brief.items.filter((i) => i.scope === "workspace");
    const userItems = brief.items.filter((i) => i.scope === "user");
    const projectItems = brief.items.filter((i) => i.scope === "project");

    expect(wsItems.length).toBeLessThanOrEqual(BRIEF_QUOTAS.workspaceMaxItems);
    expect(userItems.length).toBeLessThanOrEqual(BRIEF_QUOTAS.userMaxItems);
    expect(projectItems.length).toBeGreaterThan(0);

    const wsTokens = wsItems.reduce((s, i) => s + i.tokens, 0);
    const userTokens = userItems.reduce((s, i) => s + i.tokens, 0);
    expect(wsTokens).toBeLessThanOrEqual(
      Math.floor(maxTokens * BRIEF_QUOTAS.workspaceTokenRatio),
    );
    expect(userTokens).toBeLessThanOrEqual(
      Math.floor(maxTokens * BRIEF_QUOTAS.userTokenRatio),
    );

    // Unused lesson budget may expand project share beyond 65%.
    const projectTokens = projectItems.reduce((s, i) => s + i.tokens, 0);
    expect(projectTokens).toBeGreaterThan(0);
  });

  it("gives unused lesson budget to project context", () => {
    const project = { id: "p", slug: "demo", name: "Demo" };
    const maxTokens = 1000;
    const projectCands = [
      mem({
        id: "p1",
        scope: "project",
        logical_key: "status/current",
        title: "Big status",
        content: "P".repeat(5000),
        project_id: "p",
      }),
    ].map((memory) => ({ memory, score: 1100 }));

    const brief = packBriefWithQuotas(
      project,
      projectCands,
      [],
      [],
      maxTokens,
      0,
    );

    expect(brief.items.every((i) => i.scope === "project")).toBe(true);
    expect(brief.tokens_used).toBeGreaterThan(
      Math.floor(maxTokens * BRIEF_QUOTAS.projectTokenRatio),
    );
    expect(brief.tokens_used).toBeLessThanOrEqual(maxTokens);
  });
});

describe("relevance gate + ranking", () => {
  it("returns no relevant lessons when nothing matches", () => {
    const lessons = [
      mem({
        id: "1",
        scope: "workspace",
        title: "Unrelated",
        content: "cats",
        tags: ["pets"],
      }),
    ];
    const relevant = lessons.filter((m) =>
      isLessonRelevant({
        memory: m,
        relevanceTags: ["backend"],
        taskHintMatchedIds: new Set(),
      }),
    );
    expect(relevant).toHaveLength(0);
  });

  it("includes pinned and tag-overlapping lessons", () => {
    const pinned = mem({
      id: "p",
      scope: "workspace",
      title: "Pinned",
      content: "always",
      tags: ["other"],
      pinned: true,
    });
    const tagged = mem({
      id: "t",
      scope: "workspace",
      title: "Tagged",
      content: "match",
      tags: ["backend", "api"],
    });
    const miss = mem({
      id: "m",
      scope: "workspace",
      title: "Miss",
      content: "nope",
      tags: ["frontend"],
    });

    expect(
      isLessonRelevant({
        memory: pinned,
        relevanceTags: ["backend"],
      }),
    ).toBe(true);
    expect(
      isLessonRelevant({
        memory: tagged,
        relevanceTags: ["backend"],
      }),
    ).toBe(true);
    expect(
      isLessonRelevant({
        memory: miss,
        relevanceTags: ["backend"],
      }),
    ).toBe(false);
  });

  it("ranks pinned DESC, tag overlap DESC, updated_at DESC", () => {
    const olderOverlap2 = mem({
      id: "a",
      scope: "workspace",
      title: "A",
      content: "x",
      tags: ["a", "b"],
      updated_at: new Date("2026-01-01"),
    });
    const newerOverlap1 = mem({
      id: "b",
      scope: "workspace",
      title: "B",
      content: "x",
      tags: ["a"],
      updated_at: new Date("2026-02-01"),
    });
    const pinnedLowOverlap = mem({
      id: "c",
      scope: "workspace",
      title: "C",
      content: "x",
      tags: [],
      pinned: true,
      updated_at: new Date("2026-01-15"),
    });

    const ranked = rankLessonCandidates(
      [olderOverlap2, newerOverlap1, pinnedLowOverlap],
      { relevanceTags: ["a", "b"] },
    );
    expect(ranked.map((c) => c.memory.id)).toEqual(["c", "a", "b"]);
  });

  it("counts tag overlap", () => {
    expect(tagOverlapCount(["a", "b", "c"], ["b", "c", "d"])).toBe(2);
    expect(tagOverlapCount([], ["a"])).toBe(0);
  });
});

describe("applyBriefDetail + formatBriefMarkdown", () => {
  function sampleBrief(): BriefResult {
    const updatedAt = new Date("2026-12-30T00:00:00.000Z");
    const items: BriefItem[] = [
      {
        id: "11111111-1111-1111-1111-111111111111",
        scope: "project",
        title: "Status",
        content: "Full status body with plenty of detail about the project.",
        tags: ["core"],
        logical_key: "status/current",
        source_agent: "test",
        origin: "agent",
        updated_at: updatedAt,
        tokens: 20,
        trimmed: false,
      },
      {
        id: "22222222-2222-2222-2222-222222222222",
        scope: "project",
        title: "Handoff",
        content: "Session handoff notes for the next agent.",
        tags: ["engram"],
        logical_key: "handoff/latest",
        source_agent: "test",
        origin: "agent",
        updated_at: updatedAt,
        tokens: 15,
        trimmed: false,
      },
      {
        id: "33333333-3333-3333-3333-333333333333",
        scope: "project",
        title: "Decisions",
        content:
          "Long decisions log that should be indexed in compact mode. ".repeat(8),
        tags: ["decisions"],
        logical_key: "decisions/log",
        source_agent: "test",
        origin: "agent",
        updated_at: updatedAt,
        tokens: 120,
        trimmed: false,
      },
      {
        id: "44444444-4444-4444-4444-444444444444",
        scope: "workspace",
        title: "Workspace lesson",
        content:
          "Never mix embedding models in vector ranking. Keep model ids aligned. ".repeat(
            6,
          ),
        tags: ["embeddings", "invariants"],
        logical_key: null,
        source_agent: "test",
        origin: "agent",
        updated_at: updatedAt,
        tokens: 90,
        trimmed: false,
      },
      {
        id: "55555555-5555-5555-5555-555555555555",
        scope: "user",
        title: "Personal pref",
        content:
          "Prefer concise diffs over large rewrites when touching shared modules. ".repeat(
            5,
          ),
        tags: ["style"],
        logical_key: null,
        source_agent: "test",
        origin: "agent",
        updated_at: updatedAt,
        tokens: 70,
        trimmed: false,
      },
    ];
    return {
      project: { id: "p", slug: "demo", name: "Demo" },
      items,
      tokens_used: items.reduce((s, i) => s + i.tokens, 0),
      max_tokens: 1800,
      dropped: 0,
      omitted_lessons_count: 2,
    };
  }

  it("detail=compact keeps full bodies only for status/current + handoff/latest", () => {
    const compact = applyBriefDetail(sampleBrief(), "compact");
    const byKey = Object.fromEntries(
      compact.items.map((i) => [i.logical_key ?? i.scope, i]),
    );

    expect(byKey["status/current"]?.content).toContain("Full status body");
    expect(byKey["status/current"]?.indexed).toBeFalsy();
    expect(byKey["handoff/latest"]?.content).toContain("Session handoff");
    expect(byKey["handoff/latest"]?.indexed).toBeFalsy();

    expect(byKey["decisions/log"]?.indexed).toBe(true);
    expect(byKey["decisions/log"]?.content).toMatch(
      /^- \[33333333-3333-3333-3333-333333333333\] decisions\/log: Decisions · t\/1230/,
    );
    expect(byKey.workspace?.indexed).toBe(true);
    expect(byKey.workspace?.content).toContain("Workspace lesson");
    expect(byKey.user?.indexed).toBe(true);
    expect(byKey.user?.content).toContain("Personal pref");

    expect(compact.tokens_used).toBeLessThan(sampleBrief().tokens_used);
  });

  it("detail=full preserves all bodies", () => {
    const full = applyBriefDetail(sampleBrief(), "full");
    expect(full.items.every((i) => !i.indexed)).toBe(true);
    expect(full.items.find((i) => i.logical_key === "decisions/log")?.content).toContain(
      "Long decisions log",
    );
  });

  it("formatBriefMarkdown is substantially smaller than pretty JSON", () => {
    const compact = applyBriefDetail(sampleBrief(), "compact");
    const markdown = formatBriefMarkdown(compact);
    const prettyJson = JSON.stringify(compact, null, 2);
    const compactJson = JSON.stringify(compact);

    expect(markdown.startsWith("# demo — Demo")).toBe(true);
    expect(markdown).toContain("tokens=");
    expect(markdown).toContain("### [status/current] Status · t/1230");
    expect(markdown).toContain("Full status body");
    expect(markdown).toContain("### [handoff/latest] Handoff · t/1230");
    expect(markdown).toContain(
      "- [33333333-3333-3333-3333-333333333333] decisions/log:",
    );

    expect(markdown.length).toBeLessThan(prettyJson.length * 0.7);
    expect(markdown.length).toBeLessThan(compactJson.length);
  });
});

describe("recencyDecayFactor and decay-aware ranking", () => {
  it("returns 1.0 when fresh, 0.85 at half-life, and approaches 0.70 when old", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const halfLifeAgo = new Date(now.getTime() - 60 * 86_400_000);
    const veryOld = new Date(now.getTime() - 3650 * 86_400_000);

    expect(recencyDecayFactor(now, null, now)).toBeCloseTo(1.0, 5);
    expect(recencyDecayFactor(halfLifeAgo, null, now)).toBeCloseTo(0.85, 5);
    expect(recencyDecayFactor(veryOld, null, now)).toBeCloseTo(0.7, 3);
    // Fresh last_hit_at keeps an older memory warm
    expect(recencyDecayFactor(veryOld, now, now)).toBeCloseTo(1.0, 5);
  });

  it("ranks recently-used lessons ahead of stale ones while keeping pinned first", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const old = new Date(now.getTime() - 180 * 86_400_000);
    const fresh = new Date(now.getTime() - 1 * 86_400_000);

    const pinnedStale = mem({
      id: "pin",
      scope: "workspace",
      title: "Pinned rule",
      content: "always first",
      tags: ["core"],
      pinned: true,
      updated_at: old,
    });
    const staleMatch = mem({
      id: "stale",
      scope: "workspace",
      title: "Stale lesson",
      content: "old",
      tags: ["core"],
      updated_at: old,
    });
    const freshMatch = mem({
      id: "fresh",
      scope: "workspace",
      title: "Fresh lesson",
      content: "new",
      tags: ["core"],
      updated_at: fresh,
    });
    const warmedMatch = mem({
      id: "warmed",
      scope: "workspace",
      title: "Warmed lesson",
      content: "hit recently",
      tags: ["core"],
      updated_at: old,
      last_hit_at: now,
    });

    const ranked = rankLessonCandidates(
      [staleMatch, freshMatch, warmedMatch, pinnedStale],
      { relevanceTags: ["core"], now },
    );

    expect(ranked.map((r) => r.memory.id)).toEqual([
      "pin",
      "warmed",
      "fresh",
      "stale",
    ]);
  });
});
