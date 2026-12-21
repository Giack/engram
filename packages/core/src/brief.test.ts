import { describe, expect, it } from "vitest";
import {
  BRIEF_QUOTAS,
  isLessonRelevant,
  packBrief,
  packBriefWithQuotas,
  rankCandidates,
  rankLessonCandidates,
  tagOverlapCount,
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
    content_hash: "h",
    pinned: partial.pinned ?? false,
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
