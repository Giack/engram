import {
  EngramError,
  NoopBillingAdapter,
  createDefaultQuotaEnforcer,
  createDefaultRateLimiter,
  rateLimitHeaders,
  resolveEdition,
  type BillingAdapter,
  type Edition,
  type QuotaEnforcer,
  type RateLimiter,
} from "@engram/core";

export interface CloudExtensions {
  quotaEnforcer?: QuotaEnforcer;
  rateLimiter?: RateLimiter;
  billingAdapter?: BillingAdapter;
}

let overrides: CloudExtensions = {};
let cachedQuota: QuotaEnforcer | null = null;
let cachedRateLimiter: RateLimiter | null = null;
let cachedBilling: BillingAdapter | null = null;

/**
 * Register managed-cloud adapters (e.g. Redis/KV rate limiter, Stripe billing).
 * Self-hosted deployments never call this and run with zero-overhead no-op defaults.
 */
export function registerCloudExtensions(ext: CloudExtensions): void {
  overrides = { ...overrides, ...ext };
  if (ext.quotaEnforcer) cachedQuota = ext.quotaEnforcer;
  if (ext.rateLimiter) cachedRateLimiter = ext.rateLimiter;
  if (ext.billingAdapter) cachedBilling = ext.billingAdapter;
}

export function resetExtensionsForTests(): void {
  overrides = {};
  cachedQuota = null;
  cachedRateLimiter = null;
  cachedBilling = null;
}

export function getEdition(): Edition {
  return resolveEdition();
}

export function getQuotaEnforcer(): QuotaEnforcer {
  if (overrides.quotaEnforcer) return overrides.quotaEnforcer;
  if (!cachedQuota) {
    cachedQuota = createDefaultQuotaEnforcer();
  }
  return cachedQuota;
}

export function getRateLimiter(): RateLimiter {
  if (overrides.rateLimiter) return overrides.rateLimiter;
  if (!cachedRateLimiter) {
    cachedRateLimiter = createDefaultRateLimiter();
  }
  return cachedRateLimiter;
}

export function getBillingAdapter(): BillingAdapter {
  if (overrides.billingAdapter) return overrides.billingAdapter;
  if (!cachedBilling) {
    cachedBilling = new NoopBillingAdapter();
  }
  return cachedBilling;
}

/**
 * Apply per-tenant API rate limiting. No-op in self-hosted edition.
 * Throws `EngramError("rate_limited", ..., 429, { headers })` when denied.
 */
export async function enforceApiRateLimit(
  workspaceId: string,
): Promise<Record<string, string>> {
  const decision = await getRateLimiter().consume({
    tenantId: workspaceId,
    bucket: "api",
  });
  const headers = rateLimitHeaders(decision);
  if (!decision.allowed) {
    throw new EngramError("rate_limited", "Rate limit exceeded", 429, {
      headers,
    });
  }
  return headers;
}
