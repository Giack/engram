import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

describe("Vercel Hono entry (api/index default export)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let previousAppUrl: string | undefined;
  let previousUrl: string | undefined;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    // getPool() reads env; point it at the test app DB.
    previousAppUrl = process.env["DATABASE_APP_URL"];
    previousUrl = process.env["DATABASE_URL"];
    process.env["DATABASE_APP_URL"] =
      process.env["DATABASE_APP_URL"] ??
      "postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test";
  }, 60_000);

  afterAll(async () => {
    const { closePool } = await import("../apps/mcp/src/pool.js");
    await closePool();
    if (previousAppUrl === undefined) delete process.env["DATABASE_APP_URL"];
    else process.env["DATABASE_APP_URL"] = previousAppUrl;
    if (previousUrl === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = previousUrl;
    await appPool?.end();
    await adminPool?.end();
  });

  it("default export serves /health, skill markdown, and /mcp", async () => {
    // Dynamic import after env is set so pool picks up test DB.
    const mod = await import("../apps/mcp/src/index.ts");
    const app = mod.default;

    const health = await app.request("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });

    const healthz = await app.request("/healthz");
    expect(healthz.status).toBe(200);
    expect(await healthz.json()).toEqual({ ok: true });

    const skill = await app.request("/skills/shared-memory/SKILL.md");
    expect(skill.status).toBe(200);
    expect(skill.headers.get("content-type")).toMatch(/text\/markdown/);
    expect(await skill.text()).toContain("name: shared-memory");

    const mcp = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${seed.keys.personalReadWrite}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "vercel-test", version: "0.0.1" },
        },
      }),
    });
    expect(mcp.status).toBe(200);
    const body = await mcp.json();
    expect(body.result.serverInfo.name).toBe("engram");
    expect(
      body.result.capabilities.extensions["io.modelcontextprotocol/skills"],
    ).toBeDefined();
  });
});
