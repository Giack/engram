import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  InMemorySlidingWindowRateLimiter,
  NoopQuotaEnforcer,
  PLAN_LIMITS,
  PlanQuotaEnforcer,
  authenticateBearer,
  memoryOps,
  type BillingAdapter,
} from "@engram/core";
import { createApp } from "../apps/mcp/src/app.js";
import { POST as billingWebhookPost } from "../apps/web/src/app/api/billing/webhook/route.js";
import {
  registerCloudExtensions,
  resetExtensionsForTests,
} from "../apps/web/src/lib/extensions.js";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

describe("SaaS foundation integration (quotas, MCP rate limiting, webhook)", () => {
  let adminPool: Pool;
  let appPool: Pool;
  let seed: SeedResult;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);
  }, 60_000);

  afterEach(() => {
    resetExtensionsForTests();
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("PlanQuotaEnforcer blocks new inserts past active_memories limit while allowing updates", async () => {
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalReadWrite}`,
    );

    // Seed already has 1 active project memory in ws_personal; cap free plan at 1.
    const enforcer = new PlanQuotaEnforcer({
      planLimits: {
        pro: {
          ...PLAN_LIMITS.pro,
          maxActiveMemories: 1,
        },
      },
    });

    // Updating existing logical key still succeeds.
    const updated = await memoryOps.upsertContext(
      appPool,
      auth,
      {
        project_slug: seed.projectPersonal.slug,
        key: "status/current",
        title: "Personal Status",
        content: "updated context within quota",
        tags: ["core"],
        source_agent: "test",
      },
      { quotas: enforcer },
    );
    expect(updated.revised).toBe(true);

    // Inserting a new logical key is rejected with 402 quota_exceeded.
    await expect(
      memoryOps.upsertContext(
        appPool,
        auth,
        {
          project_slug: seed.projectPersonal.slug,
          key: "notes/over-limit",
          title: "Over Limit Context",
          content: "should be blocked by quota",
          tags: ["core"],
          source_agent: "test",
        },
        { quotas: enforcer },
      ),
    ).rejects.toMatchObject({ code: "quota_exceeded", status: 402 });

    // Saving a new workspace lesson is also blocked.
    await expect(
      memoryOps.saveLesson(
        appPool,
        auth,
        {
          scope: "workspace",
          title: "Blocked Workspace Lesson",
          content: "should fail quota",
          tags: ["ops"],
          source_agent: "test",
        },
        { quotas: enforcer },
      ),
    ).rejects.toMatchObject({ code: "quota_exceeded", status: 402 });

    // NoopQuotaEnforcer allows writing past the limit.
    const allowed = await memoryOps.upsertContext(
      appPool,
      auth,
      {
        project_slug: seed.projectPersonal.slug,
        key: "notes/noop-allowed",
        title: "Noop Allowed Context",
        content: "selfhosted never blocks",
        tags: ["core"],
        source_agent: "test",
      },
      { quotas: new NoopQuotaEnforcer() },
    );
    expect(allowed.created).toBe(true);
  });

  it("PlanQuotaEnforcer checks seats_per_workspace, workspaces_per_user, and monthly_tool_calls", async () => {
    const enforcer = new PlanQuotaEnforcer({
      planLimits: {
        team: {
          ...PLAN_LIMITS.team,
          maxSeatsPerWorkspace: 2, // ws_company already has 2 members in seedFixtures
          monthlyToolCalls: 2,
        },
        pro: {
          ...PLAN_LIMITS.pro,
          maxWorkspacesPerUser: 1, // userPersonal owns 1 workspace
        },
      },
    });

    await expect(
      enforcer.assert("seats_per_workspace", {
        workspaceId: seed.wsCompany.id,
        pool: adminPool,
      }),
    ).rejects.toMatchObject({ code: "quota_exceeded", status: 402 });

    await expect(
      enforcer.assert("workspaces_per_user", {
        workspaceId: seed.wsPersonal.id,
        userId: seed.userPersonal.id,
        pool: adminPool,
      }),
    ).rejects.toMatchObject({ code: "quota_exceeded", status: 402 });

    await adminPool.query(
      `
      INSERT INTO usage_monthly (workspace_id, month, reads_count, writes_count)
      VALUES ($1, date_trunc('month', now() AT TIME ZONE 'UTC')::date, 2, 0)
      ON CONFLICT (workspace_id, month) DO UPDATE SET reads_count = 2, writes_count = 0
      `,
      [seed.wsCompany.id],
    );

    await expect(
      enforcer.assert("monthly_tool_calls", {
        workspaceId: seed.wsCompany.id,
        pool: adminPool,
      }),
    ).rejects.toMatchObject({ code: "quota_exceeded", status: 402 });
  });

  it("MCP /mcp rate limits per tenant and keeps selfhosted unrestricted", async () => {
    const pingBody = () =>
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

    // Default selfhosted app: no rate-limit headers, allows bursts.
    const selfhostedApp = createApp({ pool: appPool, oauth: null });
    for (let i = 0; i < 4; i += 1) {
      const res = await selfhostedApp.request("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${seed.keys.personalReadWrite}`,
        },
        body: pingBody(),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ratelimit-limit")).toBeNull();
    }

    // Cloud app with limit=2 per tenant.
    const cloudApp = createApp({
      pool: appPool,
      oauth: null,
      rateLimiter: new InMemorySlidingWindowRateLimiter({
        windowMs: 60_000,
        defaultLimit: 2,
      }),
    });

    const callAs = (key: string) =>
      cloudApp.request("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
        },
        body: pingBody(),
      });

    const r1 = await callAs(seed.keys.personalReadWrite);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-ratelimit-remaining")).toBe("1");

    const r2 = await callAs(seed.keys.personalReadWrite);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-ratelimit-remaining")).toBe("0");

    const r3 = await callAs(seed.keys.personalReadWrite);
    expect(r3.status).toBe(429);
    expect(r3.headers.get("retry-after")).toBeTruthy();
    const errBody = (await r3.json()) as {
      error: { code: number; data: { code: string } };
    };
    expect(errBody.error.code).toBe(-32029);
    expect(errBody.error.data.code).toBe("rate_limited");

    // Different tenant still succeeds.
    const otherRes = await callAs(seed.keys.companyReadWriteNoUserWrite);
    expect(otherRes.status).toBe(200);
    expect(otherRes.headers.get("x-ratelimit-remaining")).toBe("1");
  });

  it("POST /api/billing/webhook returns 501 by default and delegates to registered adapter", async () => {
    const disabledRes = await billingWebhookPost(
      new Request("http://localhost:3000/api/billing/webhook", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(disabledRes.status).toBe(501);
    const disabledJson = (await disabledRes.json()) as {
      error: { code: string };
    };
    expect(disabledJson.error.code).toBe("billing_disabled");

    const mockBilling: BillingAdapter = {
      provider: "stripe-mock",
      enabled: true,
      getBillingAccount: async () => null,
      createCheckoutSession: async () => ({
        url: "https://checkout.example",
        sessionId: "cs_1",
      }),
      createPortalSession: async () => ({ url: "https://portal.example" }),
      verifyAndParseWebhook: async (rawBody, sig) => {
        if (sig !== "valid-sig") {
          throw new Error("bad signature");
        }
        return {
          id: "evt_mock_1",
          type: "customer.subscription.updated",
          payload: JSON.parse(rawBody) as Record<string, unknown>,
        };
      },
      handleWebhookEvent: async () => ({
        handled: true,
        action: "updated_plan",
        workspaceId: seed.wsPersonal.id,
        plan: "pro",
      }),
    };

    registerCloudExtensions({ billingAdapter: mockBilling });

    const okRes = await billingWebhookPost(
      new Request("http://localhost:3000/api/billing/webhook", {
        method: "POST",
        headers: { "stripe-signature": "valid-sig" },
        body: JSON.stringify({ plan: "pro" }),
      }),
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      handled: boolean;
      action: string;
      plan: string;
    };
    expect(okJson).toMatchObject({
      handled: true,
      action: "updated_plan",
      plan: "pro",
    });
  });
});
