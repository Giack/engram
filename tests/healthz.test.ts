import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createApp } from "../apps/mcp/src/app.js";
import { checkPostgresHealth } from "../apps/mcp/src/healthz.js";
import {
  createAppPool,
  resetAndMigrate,
} from "./helpers/db.js";

describe("GET /healthz", () => {
  let appPool: Pool;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await resetAndMigrate();
    appPool = createAppPool();
    app = createApp({ pool: appPool, skillsRoot: `${process.cwd()}/skills` });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
  });

  it("returns 200 { ok: true } when Postgres is reachable", async () => {
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("returns 503 { ok: false } when Postgres check fails (no leak)", async () => {
    const failingPool = {
      query: async () => {
        throw new Error("ECONNREFUSED secret=should-not-leak");
      },
    } as unknown as Pool;

    const unhealthy = createApp({
      pool: failingPool,
      skillsRoot: `${process.cwd()}/skills`,
    });

    const res = await unhealthy.request("/healthz");
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ ok: false });
    expect(JSON.stringify(body)).not.toMatch(/secret|ECONNREFUSED|stack/i);
  });

  it("checkPostgresHealth times out as unhealthy", async () => {
    const slowPool = {
      query: async () =>
        new Promise(() => {
          /* never resolves */
        }),
    } as unknown as Pool;

    const result = await checkPostgresHealth(slowPool, 50);
    expect(result).toEqual({ ok: false, status: 503 });
  });
});
