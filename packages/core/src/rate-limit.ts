import { resolveEdition, type Edition } from "./edition.js";
import { PLAN_LIMITS, type PlanLimits } from "./quotas.js";
import type { Plan } from "./types.js";

export interface RateLimitContext {
  tenantId: string;
  bucket: "mcp" | "api" | (string & {});
  plan?: Plan;
  cost?: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number | null;
  remaining: number | null;
  resetAtSeconds: number | null;
  retryAfterSeconds: number | null;
}

export interface RateLimiter {
  readonly edition: Edition;
  consume(ctx: RateLimitContext): Promise<RateLimitDecision>;
}

/** Self-hosted default: never limits traffic. */
export class NoopRateLimiter implements RateLimiter {
  readonly edition: Edition = "selfhosted";

  async consume(_ctx: RateLimitContext): Promise<RateLimitDecision> {
    return {
      allowed: true,
      limit: null,
      remaining: null,
      resetAtSeconds: null,
      retryAfterSeconds: null,
    };
  }
}

export interface InMemorySlidingWindowRateLimiterOptions {
  windowMs?: number;
  defaultLimit?: number | null;
  planLimits?: Partial<Record<Plan, PlanLimits>>;
  now?: () => number;
}

/**
 * In-memory sliding-window rate limiter suitable for single-instance cloud
 * deployments and tests. Multi-instance cloud deployments can plug in a
 * Redis/KV-backed `RateLimiter` implementation.
 */
export class InMemorySlidingWindowRateLimiter implements RateLimiter {
  readonly edition: Edition = "cloud";
  private readonly windowMs: number;
  private readonly defaultLimit: number | null;
  private readonly limitsMap: Record<Plan, PlanLimits>;
  private readonly now: () => number;
  private readonly buckets = new Map<string, number[]>();
  private opsSinceSweep = 0;

  constructor(opts?: InMemorySlidingWindowRateLimiterOptions) {
    this.windowMs = opts?.windowMs ?? 60_000;
    this.defaultLimit = opts?.defaultLimit ?? PLAN_LIMITS.free.requestsPerMinute;
    this.limitsMap = {
      ...PLAN_LIMITS,
      ...(opts?.planLimits ?? {}),
    };
    this.now = opts?.now ?? (() => Date.now());
  }

  private resolveLimit(plan: Plan | undefined): number | null {
    if (plan) return this.limitsMap[plan].requestsPerMinute;
    return this.defaultLimit;
  }

  private sweepIdleKeys(cutoff: number): void {
    for (const [key, timestamps] of this.buckets.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, fresh);
      }
    }
  }

  async consume(ctx: RateLimitContext): Promise<RateLimitDecision> {
    const limit = this.resolveLimit(ctx.plan);
    if (limit === null) {
      return {
        allowed: true,
        limit: null,
        remaining: null,
        resetAtSeconds: null,
        retryAfterSeconds: null,
      };
    }

    const nowMs = this.now();
    const cutoff = nowMs - this.windowMs;
    const cost = Math.max(1, ctx.cost ?? 1);
    const key = `${ctx.bucket}:${ctx.tenantId}`;

    this.opsSinceSweep += 1;
    if (this.opsSinceSweep >= 500) {
      this.opsSinceSweep = 0;
      this.sweepIdleKeys(cutoff);
    }

    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((t) => t > cutoff);

    if (active.length + cost > limit) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? nowMs;
      const resetAtMs = oldest + this.windowMs;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((resetAtMs - nowMs) / 1000),
      );
      return {
        allowed: false,
        limit,
        remaining: Math.max(0, limit - active.length),
        resetAtSeconds: Math.ceil(resetAtMs / 1000),
        retryAfterSeconds,
      };
    }

    for (let i = 0; i < cost; i += 1) {
      active.push(nowMs);
    }
    this.buckets.set(key, active);

    const oldest = active[0] ?? nowMs;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - active.length),
      resetAtSeconds: Math.ceil((oldest + this.windowMs) / 1000),
      retryAfterSeconds: null,
    };
  }
}

export function rateLimitHeaders(
  decision: RateLimitDecision,
): Record<string, string> {
  if (decision.limit === null) return {};
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(decision.limit),
    "X-RateLimit-Remaining": String(decision.remaining ?? 0),
  };
  if (decision.resetAtSeconds !== null) {
    headers["X-RateLimit-Reset"] = String(decision.resetAtSeconds);
  }
  if (!decision.allowed && decision.retryAfterSeconds !== null) {
    headers["Retry-After"] = String(decision.retryAfterSeconds);
  }
  return headers;
}

export function createDefaultRateLimiter(opts?: {
  edition?: Edition;
  windowMs?: number;
  defaultLimit?: number | null;
}): RateLimiter {
  const edition = opts?.edition ?? resolveEdition();
  if (edition === "cloud") {
    return new InMemorySlidingWindowRateLimiter({
      windowMs: opts?.windowMs,
      defaultLimit: opts?.defaultLimit,
    });
  }
  return new NoopRateLimiter();
}
