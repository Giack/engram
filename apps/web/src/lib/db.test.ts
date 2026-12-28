import { describe, expect, it } from "vitest";
import { resolveAppDatabaseUrl } from "./db.js";

describe("resolveAppDatabaseUrl fail-closed", () => {
  it("throws in production when DATABASE_APP_URL is unset", () => {
    expect(() =>
      resolveAppDatabaseUrl({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://admin@localhost/engram",
      } as NodeJS.ProcessEnv),
    ).toThrow(/DATABASE_APP_URL is required in production/);
  });

  it("allows fallback when ENGRAM_ALLOW_DB_FALLBACK=true in production", () => {
    expect(
      resolveAppDatabaseUrl({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://admin@localhost/engram",
        ENGRAM_ALLOW_DB_FALLBACK: "true",
      } as NodeJS.ProcessEnv),
    ).toBe("postgres://admin@localhost/engram");
  });

  it("allows DATABASE_URL fallback in non-production", () => {
    expect(
      resolveAppDatabaseUrl({
        NODE_ENV: "test",
        DATABASE_URL: "postgres://admin@localhost/engram",
      } as NodeJS.ProcessEnv),
    ).toBe("postgres://admin@localhost/engram");
  });

  it("prefers DATABASE_APP_URL when set", () => {
    expect(
      resolveAppDatabaseUrl({
        NODE_ENV: "production",
        DATABASE_APP_URL: "postgres://app@localhost/engram",
        DATABASE_URL: "postgres://admin@localhost/engram",
      } as NodeJS.ProcessEnv),
    ).toBe("postgres://app@localhost/engram");
  });

  it("throws when neither URL is set", () => {
    expect(() =>
      resolveAppDatabaseUrl({
        NODE_ENV: "development",
      } as NodeJS.ProcessEnv),
    ).toThrow(/DATABASE_APP_URL \(or DATABASE_URL\) is required/);
  });
});
