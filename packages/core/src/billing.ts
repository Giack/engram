import { z } from "zod";
import { EngramError, type Plan } from "./types.js";

export const SubscriptionStatusSchema = z.enum([
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "incomplete",
]);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>;

export interface BillingAccount {
  workspaceId: string;
  plan: Plan;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
}

export interface BillingCheckoutRequest {
  workspaceId: string;
  plan: Plan;
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
}

export interface BillingCheckoutSession {
  url: string;
  sessionId: string;
}

export interface BillingPortalRequest {
  workspaceId: string;
  returnUrl: string;
}

export interface BillingPortalSession {
  url: string;
}

export type BillingWebhookEventType =
  | "checkout.session.completed"
  | "customer.subscription.created"
  | "customer.subscription.updated"
  | "customer.subscription.deleted"
  | "invoice.payment_failed";

export interface BillingWebhookEvent {
  id: string;
  type: BillingWebhookEventType | (string & {});
  payload: Record<string, unknown>;
}

export interface BillingWebhookResult {
  handled: boolean;
  action: "updated_plan" | "canceled" | "payment_failed" | "ignored";
  workspaceId?: string;
  plan?: Plan;
}

/**
 * Extension point for managed-cloud billing providers (e.g. Stripe).
 * Self-hosted OSS runtime ships with `NoopBillingAdapter` and zero billing SDK deps.
 */
export interface BillingAdapter {
  readonly provider: string;
  readonly enabled: boolean;
  getBillingAccount(workspaceId: string): Promise<BillingAccount | null>;
  createCheckoutSession(
    req: BillingCheckoutRequest,
  ): Promise<BillingCheckoutSession>;
  createPortalSession(req: BillingPortalRequest): Promise<BillingPortalSession>;
  verifyAndParseWebhook(
    rawBody: string,
    signatureHeader: string | null,
  ): Promise<BillingWebhookEvent>;
  handleWebhookEvent(
    event: BillingWebhookEvent,
  ): Promise<BillingWebhookResult>;
}

/** Default self-hosted adapter — zero cloud/Stripe coupling. */
export class NoopBillingAdapter implements BillingAdapter {
  readonly provider = "none";
  readonly enabled = false;

  async getBillingAccount(_workspaceId: string): Promise<BillingAccount | null> {
    return null;
  }

  async createCheckoutSession(
    _req: BillingCheckoutRequest,
  ): Promise<BillingCheckoutSession> {
    throw new EngramError(
      "billing_disabled",
      "Billing is not enabled in self-hosted edition",
      501,
    );
  }

  async createPortalSession(
    _req: BillingPortalRequest,
  ): Promise<BillingPortalSession> {
    throw new EngramError(
      "billing_disabled",
      "Billing is not enabled in self-hosted edition",
      501,
    );
  }

  async verifyAndParseWebhook(
    _rawBody: string,
    _signatureHeader: string | null,
  ): Promise<BillingWebhookEvent> {
    throw new EngramError(
      "billing_disabled",
      "Billing is not enabled in self-hosted edition",
      501,
    );
  }

  async handleWebhookEvent(
    _event: BillingWebhookEvent,
  ): Promise<BillingWebhookResult> {
    return { handled: false, action: "ignored" };
  }
}

/**
 * Resolve optional Stripe price IDs from environment without importing Stripe SDK.
 */
export function resolveStripePriceMapFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Partial<Record<Plan, string>> {
  const map: Partial<Record<Plan, string>> = {};
  const pro = env["STRIPE_PRICE_PRO"]?.trim();
  const team = env["STRIPE_PRICE_TEAM"]?.trim();
  const enterprise = env["STRIPE_PRICE_ENTERPRISE"]?.trim();
  if (pro) map.pro = pro;
  if (team) map.team = team;
  if (enterprise) map.enterprise = enterprise;
  return map;
}

export function planFromStripePriceId(
  priceId: string,
  priceMap: Partial<Record<Plan, string>>,
): Plan | null {
  for (const [plan, id] of Object.entries(priceMap) as [Plan, string | undefined][]) {
    if (id && id === priceId) return plan;
  }
  return null;
}
