import { describe, expect, it } from "vitest";
import { normalizeMemberRole } from "@engram/core";
import { safeNextPath } from "./safe-redirect";

describe("safeNextPath", () => {
  it("accepts safe relative paths", () => {
    expect(safeNextPath("/dashboard")).toBe("/dashboard");
    expect(safeNextPath("/accept-invitation/abc-123")).toBe(
      "/accept-invitation/abc-123",
    );
    expect(safeNextPath("/memories?scope=workspace")).toBe(
      "/memories?scope=workspace",
    );
  });

  it("rejects protocol-relative, absolute, and empty values", () => {
    expect(safeNextPath("//evil.example/path")).toBe("/dashboard");
    expect(safeNextPath("https://evil.example/path")).toBe("/dashboard");
    expect(safeNextPath("http://evil.example")).toBe("/dashboard");
    expect(safeNextPath("javascript:alert(1)")).toBe("/dashboard");
    expect(safeNextPath("")).toBe("/dashboard");
    expect(safeNextPath(null)).toBe("/dashboard");
    expect(safeNextPath(undefined)).toBe("/dashboard");
    expect(safeNextPath("   ", "/custom")).toBe("/custom");
  });
});

describe("normalizeMemberRole", () => {
  it("normalizes single and comma-separated roles to highest Engram role", () => {
    expect(normalizeMemberRole("owner")).toBe("owner");
    expect(normalizeMemberRole("admin")).toBe("admin");
    expect(normalizeMemberRole("member")).toBe("member");
    expect(normalizeMemberRole("member,admin")).toBe("admin");
    expect(normalizeMemberRole("admin, owner")).toBe("owner");
    expect(normalizeMemberRole("MEMBER")).toBe("member");
    expect(normalizeMemberRole("")).toBe("member");
    expect(normalizeMemberRole(null)).toBe("member");
    expect(normalizeMemberRole(undefined)).toBe("member");
  });
});
