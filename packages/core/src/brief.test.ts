import { describe, expect, it } from "vitest";
import { packBrief, rankCandidates } from "./brief.js";
import type { Memory } from "./types.js";

function mem(partial: Partial<Memory> & Pick<Memory, "id" | "scope" | "title" | "content">): Memory {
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
    // Lower-priority lessons should be dropped or trimmed
    expect(brief.dropped + brief.items.filter((i) => i.trimmed).length).toBeGreaterThan(0);
    JSON.parse(JSON.stringify(brief));
  });
});
