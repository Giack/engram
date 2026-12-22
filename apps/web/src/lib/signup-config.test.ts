import { describe, expect, it } from "vitest";
import { isSignupsAllowed } from "./signup-config";

describe("isSignupsAllowed", () => {
  it("defaults to true when unset or blank", () => {
    expect(isSignupsAllowed({})).toBe(true);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "" })).toBe(true);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "   " })).toBe(true);
  });

  it("returns true for truthy values", () => {
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "true" })).toBe(true);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "TRUE" })).toBe(true);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "1" })).toBe(true);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "yes" })).toBe(true);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: " true " })).toBe(true);
  });

  it("returns false for falsy values (case-insensitive, trimmed)", () => {
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "false" })).toBe(false);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "FALSE" })).toBe(false);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "  False  " })).toBe(false);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "0" })).toBe(false);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "no" })).toBe(false);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "NO" })).toBe(false);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "off" })).toBe(false);
    expect(isSignupsAllowed({ ALLOW_SIGNUPS: "OFF" })).toBe(false);
  });
});
