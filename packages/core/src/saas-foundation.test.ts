import { describe, expect, it } from "vitest";
import {
  EngramError,
  InMemorySlidingWindowRateLimiter,
  NoopBillingAdapter,
  NoopQuotaEnforcer,
  NoopRateLimiter,
  PLAN_LIMITS,
  getPlanLimits,
  isCloudEdition,
  planFromStripePriceId,
  rateLimitHeaders,
  resolveEdition,
  resolveStripePriceMapFromEnv,
} from "./index.js";

describe("edition resolution", () => {
  it("defaults to selfhosted when ENGRAM_EDITION is unset or empty", () => {
    expect(resolveEdition({})).toBe("selfhosted");
    expect(resolveEdition({ ENGRAM_EDITION: "  " })).toBe("selfhosted");
    expect(isCloudEdition({})).toBe(false);
  });

  it("accepts selfhosted and cloud case-insensitively", () => {
    expect(resolveEdition({ ENGRAM_EDITION: "SELFHOSTED" })).toBe("selfhosted");
    expect(resolveEdition({ ENGRAM_EDITION: "Cloud" })).toBe("cloud");
    expect(isCloudEdition({ ENGRAM_EDITION: "cloud" })).toBe(true);
  });

  it("throws misconfigured error on invalid edition", () => {
    expect(() => resolveEdition({ ENGRAM_EDITION: "enterprise" })).toThrow(
      EngramError,
    );
  });
});

describe("plan limits & no-op defaults", () => {
  it("exposes all plan tiers with enterprise unlimited", () => {
    expect(getPlanLimits("free")).toEqual(PLAN_LIMITS.free);
    expect(getPlanLimits("pro").maxActiveMemories).toBe(10_000);
    expect(getPlanLimits("team").maxSeatsPerWorkspace).toBe(25);
    expect(getPlanLimits("enterprise").maxActiveMemories).toBeNull();
    expect(getPlanLimits("enterprise").requestsPerMinute).toBeNull();
  });

  it("NoopQuotaEnforcer always allows without DB context", async () => {
    const enforcer = new NoopQuotaEnforcer();
    expect(enforcer.edition).toBe("selfhosted");
    const decision = await enforcer.check("active_memories", {
      workspaceId: "ws-1",
    });
    expect(decision).toEqual({
      allowed: true,
      resource: "active_memories",
      limit: null,
      current: 0,
    });
    await expect(
      enforcer.assert("monthly_tool_calls", { workspaceId: "ws-1" }),
    ).resolves.toBeUndefined();
  });

  it("NoopRateLimiter always allows with empty headers", async () => {
    const limiter = new NoopRateLimiter();
    expect(limiter.edition).toBe("selfhosted");
    const decision = await limiter.consume({
      tenantId: "ws-1",
      bucket: "mcp",
    });
    expect(decision.allowed).toBe(true);
    expect(rateLimitHeaders(decision)).toEqual({});
  });
});

describe("InMemorySlidingWindowRateLimiter", () => {
  it("enforces sliding window per tenant and emits headers", async () => {
    let now = 1_000_000;
    const limiter = new InMemorySlidingWindowRateLimiter({
      windowMs: 60_000,
      defaultLimit: 2,
      now: () => now,
    });

    const d1 = await limiter.consume({ tenantId: "t-a", bucket: "mcp" });
    expect(d1.allowed).toBe(true);
    expect(d1.remaining).toBe(1);
    expect(rateLimitHeaders(d1)).toMatchObject({
      "X-RateLimit-Limit": "2",
      "X-RateLimit-Remaining": "1",
    });

    const d2 = await limiter.consume({ tenantId: "t-a", bucket: "mcp" });
    expect(d2.allowed).toBe(true);
    expect(d2.remaining).toBe(0);

    const d3 = await limiter.consume({ tenantId: "t-a", bucket: "mcp" });
    expect(d3.allowed).toBe(false);
    expect(d3.retryAfterSeconds).toBe(60);
    expect(rateLimitHeaders(d3)["Retry-After"]).toBe("60");

    // Different tenant unaffected
    const other = await limiter.consume({ tenantId: "t-b", bucket: "mcp" });
    expect(other.allowed).toBe(true);
    expect(other.remaining).toBe(1);

    // After window slides past, tenant A is allowed again
    now += 61_000;
    const d4 = await limiter.consume({ tenantId: "t-a", bucket: "mcp" });
    expect(d4.allowed).toBe(true);
    expect(d4.remaining).toBe(1);
  });

  it("allows unlimited requests for enterprise plan", async () => {
    const limiter = new InMemorySlidingWindowRateLimiter({ defaultLimit: 1 });
    const d = await limiter.consume({
      tenantId: "t-ent",
      bucket: "api",
      plan: "enterprise",
    });
    expect(d.allowed).toBe(true);
    expect(d.limit).toBeNull();
  });
});

describe("billing adapter & Stripe price mapping", () => {
  it("NoopBillingAdapter reports disabled and returns 501", async () => {
    const adapter = new NoopBillingAdapter();
    expect(adapter.enabled).toBe(false);
    expect(await adapter.getBillingAccount("ws-1")).toBeNull();
    expect(
      await adapter.handleWebhookEvent({
        id: "evt_1",
        type: "checkout.session.completed",
        payload: {},
      }),
    ).toEqual({ handled: false, action: "ignored" });

    await expect(
      adapter.createCheckoutSession({
        workspaceId: "ws-1",
        plan: "pro",
        customerEmail: "a@b.com",
        successUrl: "https://x/ok",
        cancelUrl: "https://x/cancel",
      }),
    ).rejects.toMatchObject({ code: "billing_disabled", status: 501 });
    await expect(
      adapter.createPortalSession({
        workspaceId: "ws-1",
        returnUrl: "https://x/back",
      }),
    ).rejects.toMatchObject({ code: "billing_disabled", status: 501 });
    await expect(
      adapter.verifyAndParseWebhook("{}", "sig"),
    ).rejects.toMatchObject({ code: "billing_disabled", status: 501 });
  });

  it("maps Stripe price IDs from env to Engram plans", () => {
    const map = resolveStripePriceMapFromEnv({
      STRIPE_PRICE_PRO: "price_pro_123",
      STRIPE_PRICE_TEAM: "price_team_456",
    });
    expect(map).toEqual({ pro: "price_pro_123", team: "price_team_456" });
    expect(planFromStripePriceId("price_pro_123", map)).toBe("pro");
    expect(planFromStripePriceId("price_team_456", map)).toBe("team");
    expect(planFromStripePriceId("price_unknown", map)).toBeNull();
  });
});
