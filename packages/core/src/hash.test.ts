import { describe, expect, it } from "vitest";
import { normalizeRepoUrl } from "./hash.js";

describe("normalizeRepoUrl", () => {
  it("canonicalizes https and git SSH forms to host/owner/repo", () => {
    expect(normalizeRepoUrl("https://github.com/Owner/Repo.git")).toBe(
      "github.com/owner/repo",
    );
    expect(normalizeRepoUrl("https://github.com/owner/repo/")).toBe(
      "github.com/owner/repo",
    );
    expect(normalizeRepoUrl("git@github.com:Owner/Repo.git")).toBe(
      "github.com/owner/repo",
    );
    expect(normalizeRepoUrl("HTTP://GitHub.com/owner/repo")).toBe(
      "github.com/owner/repo",
    );
  });
});
