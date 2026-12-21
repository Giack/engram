import { describe, expect, it } from "vitest";
import {
  GetBriefInputSchema,
  ProjectListInputSchema,
  ProjectSlugSchema,
  ProjectUpsertInputSchema,
  SaveLessonInputSchema,
  TagsListSchema,
} from "./schemas.js";

describe("ProjectSlugSchema", () => {
  it("trims and lowercases valid slugs", () => {
    expect(ProjectSlugSchema.parse("  Demo-App ")).toBe("demo-app");
  });

  it("rejects invalid slugs", () => {
    expect(() => ProjectSlugSchema.parse("")).toThrow();
    expect(() => ProjectSlugSchema.parse("-bad")).toThrow();
    expect(() => ProjectSlugSchema.parse("Bad_Slug")).toThrow();
    expect(() => ProjectSlugSchema.parse("a".repeat(65))).toThrow();
  });
});

describe("TagsListSchema", () => {
  it("deduplicates and caps at 10", () => {
    expect(TagsListSchema.parse(["a", "b", "a"])).toEqual(["a", "b"]);
    expect(() =>
      TagsListSchema.parse(Array.from({ length: 11 }, (_, i) => `t${i}`)),
    ).toThrow();
  });
});

describe("ProjectUpsertInputSchema", () => {
  it("accepts required fields and normalizes slug/name", () => {
    const parsed = ProjectUpsertInputSchema.parse({
      slug: " Acme ",
      name: "  Acme App  ",
    });
    expect(parsed).toEqual({ slug: "acme", name: "Acme App" });
    expect(parsed.repo_url).toBeUndefined();
    expect(parsed.default_tags).toBeUndefined();
  });

  it("accepts explicit null repo_url and empty default_tags", () => {
    const parsed = ProjectUpsertInputSchema.parse({
      slug: "acme",
      name: "Acme",
      repo_url: null,
      default_tags: [],
    });
    expect(parsed.repo_url).toBeNull();
    expect(parsed.default_tags).toEqual([]);
  });

  it("rejects short repo_url and invalid tags", () => {
    expect(() =>
      ProjectUpsertInputSchema.parse({
        slug: "acme",
        name: "Acme",
        repo_url: "ab",
      }),
    ).toThrow();
    expect(() =>
      ProjectUpsertInputSchema.parse({
        slug: "acme",
        name: "Acme",
        default_tags: ["Bad Tag"],
      }),
    ).toThrow();
  });
});

describe("ProjectListInputSchema", () => {
  it("defaults include_archived to false and rejects extras", () => {
    expect(ProjectListInputSchema.parse({})).toEqual({
      include_archived: false,
    });
    expect(ProjectListInputSchema.parse({ include_archived: true })).toEqual({
      include_archived: true,
    });
    expect(() => ProjectListInputSchema.parse({ extra: true })).toThrow();
  });
});

describe("GetBriefInputSchema", () => {
  it("defaults detail=compact and format=markdown", () => {
    const parsed = GetBriefInputSchema.parse({ project_slug: "demo" });
    expect(parsed.detail).toBe("compact");
    expect(parsed.format).toBe("markdown");
    expect(parsed.max_tokens).toBe(1800);
  });
});

describe("SaveLessonInputSchema", () => {
  it("defaults scope=workspace and accepts scope=user", () => {
    const base = {
      title: "Lesson title",
      content: "Lesson body",
      tags: ["core"],
      source_agent: "test",
    };
    expect(SaveLessonInputSchema.parse(base).scope).toBe("workspace");
    expect(SaveLessonInputSchema.parse({ ...base, scope: "user" }).scope).toBe(
      "user",
    );
  });
});
