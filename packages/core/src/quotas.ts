import type { DbClient, DbPool } from "./db.js";
import { resolveEdition, type Edition } from "./edition.js";
import { hasEmbeddingColumn } from "./ops.js";
import { EngramError, type Plan } from "./types.js";

export interface PlanLimits {
  plan: Plan;
  maxActiveMemories: number | null;
  maxWorkspacesPerUser: number | null;
  maxSeatsPerWorkspace: number | null;
  monthlyToolCalls: number | null;
  monthlyEmbeddings: number | null;
  requestsPerMinute: number | null;
}

export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: {
    plan: "free",
    maxActiveMemories: 500,
    maxWorkspacesPerUser: 1,
    maxSeatsPerWorkspace: 1,
    monthlyToolCalls: 5_000,
    monthlyEmbeddings: 1_000,
    requestsPerMinute: 60,
  },
  pro: {
    plan: "pro",
    maxActiveMemories: 10_000,
    maxWorkspacesPerUser: 3,
    maxSeatsPerWorkspace: 3,
    monthlyToolCalls: 100_000,
    monthlyEmbeddings: 25_000,
    requestsPerMinute: 300,
  },
  team: {
    plan: "team",
    maxActiveMemories: 100_000,
    maxWorkspacesPerUser: 10,
    maxSeatsPerWorkspace: 25,
    monthlyToolCalls: 1_000_000,
    monthlyEmbeddings: 250_000,
    requestsPerMinute: 1_200,
  },
  enterprise: {
    plan: "enterprise",
    maxActiveMemories: null,
    maxWorkspacesPerUser: null,
    maxSeatsPerWorkspace: null,
    monthlyToolCalls: null,
    monthlyEmbeddings: null,
    requestsPerMinute: null,
  },
};

export function getPlanLimits(plan: Plan): PlanLimits {
  return PLAN_LIMITS[plan];
}

export type QuotaResource =
  | "active_memories"
  | "workspaces_per_user"
  | "seats_per_workspace"
  | "monthly_tool_calls"
  | "monthly_embeddings";

export interface QuotaCheckContext {
  workspaceId: string;
  userId?: string;
  plan?: Plan;
  increment?: number;
  client?: DbClient;
  pool?: DbPool;
}

export interface QuotaDecision {
  allowed: boolean;
  resource: QuotaResource;
  limit: number | null;
  current: number;
  message?: string;
}

export interface QuotaEnforcer {
  readonly edition: Edition;
  check(resource: QuotaResource, ctx: QuotaCheckContext): Promise<QuotaDecision>;
  assert(resource: QuotaResource, ctx: QuotaCheckContext): Promise<void>;
}

/**
 * Self-hosted default: never hits the database and never blocks operations.
 */
export class NoopQuotaEnforcer implements QuotaEnforcer {
  readonly edition: Edition = "selfhosted";

  async check(
    resource: QuotaResource,
    _ctx: QuotaCheckContext,
  ): Promise<QuotaDecision> {
    return { allowed: true, resource, limit: null, current: 0 };
  }

  async assert(
    _resource: QuotaResource,
    _ctx: QuotaCheckContext,
  ): Promise<void> {
    // no-op in self-hosted edition
  }
}

export interface PlanQuotaEnforcerOptions {
  planLimits?: Partial<Record<Plan, PlanLimits>>;
}

function limitForResource(limits: PlanLimits, resource: QuotaResource): number | null {
  switch (resource) {
    case "active_memories":
      return limits.maxActiveMemories;
    case "workspaces_per_user":
      return limits.maxWorkspacesPerUser;
    case "seats_per_workspace":
      return limits.maxSeatsPerWorkspace;
    case "monthly_tool_calls":
      return limits.monthlyToolCalls;
    case "monthly_embeddings":
      return limits.monthlyEmbeddings;
  }
}

/**
 * Cloud quota enforcer backed by existing Engram Postgres tables
 * (`workspaces.plan`, `memories`, `workspace_members`, `usage_monthly`).
 */
export class PlanQuotaEnforcer implements QuotaEnforcer {
  readonly edition: Edition = "cloud";
  private readonly limitsMap: Record<Plan, PlanLimits>;

  constructor(opts?: PlanQuotaEnforcerOptions) {
    this.limitsMap = {
      ...PLAN_LIMITS,
      ...(opts?.planLimits ?? {}),
    };
  }

  private queryTarget(ctx: QuotaCheckContext): DbPool | DbClient {
    const db = ctx.client ?? ctx.pool;
    if (!db) {
      throw new EngramError(
        "internal",
        "PlanQuotaEnforcer requires a DbPool or DbClient in context",
        500,
      );
    }
    return db;
  }

  private async resolvePlan(ctx: QuotaCheckContext): Promise<Plan> {
    if (ctx.plan) return ctx.plan;
    const db = this.queryTarget(ctx);
    const { rows } = await db.query<{ plan: Plan }>(
      `SELECT plan FROM workspaces WHERE id = $1 LIMIT 1`,
      [ctx.workspaceId],
    );
    return rows[0]?.plan ?? "free";
  }

  private async currentUsage(
    resource: QuotaResource,
    ctx: QuotaCheckContext,
  ): Promise<number> {
    const db = this.queryTarget(ctx);
    switch (resource) {
      case "active_memories": {
        const { rows } = await db.query<{ n: number }>(
          `
          SELECT count(*)::int AS n
          FROM memories
          WHERE workspace_id = $1
            AND status = 'active'
            AND scope IN ('project', 'workspace')
          `,
          [ctx.workspaceId],
        );
        return Number(rows[0]?.n ?? 0);
      }
      case "seats_per_workspace": {
        const { rows } = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1`,
          [ctx.workspaceId],
        );
        return Number(rows[0]?.n ?? 0);
      }
      case "workspaces_per_user": {
        if (!ctx.userId) {
          throw new EngramError(
            "internal",
            "workspaces_per_user quota check requires userId",
            500,
          );
        }
        const { rows } = await db.query<{ n: number }>(
          `
          SELECT count(*)::int AS n
          FROM workspace_members
          WHERE user_id = $1 AND role = 'owner'
          `,
          [ctx.userId],
        );
        return Number(rows[0]?.n ?? 0);
      }
      case "monthly_tool_calls": {
        const { rows } = await db.query<{ n: string }>(
          `
          SELECT coalesce(reads_count + writes_count, 0)::bigint AS n
          FROM usage_monthly
          WHERE workspace_id = $1
            AND month = date_trunc('month', now() AT TIME ZONE 'UTC')::date
          `,
          [ctx.workspaceId],
        );
        return Number(rows[0]?.n ?? 0);
      }
      case "monthly_embeddings": {
        if (ctx.client) {
          const embedOk = await hasEmbeddingColumn(ctx.client);
          if (!embedOk) return 0;
        } else if (ctx.pool) {
          const client = await ctx.pool.connect();
          try {
            const embedOk = await hasEmbeddingColumn(client);
            if (!embedOk) return 0;
            const { rows } = await client.query<{ n: number }>(
              `
              SELECT count(*)::int AS n
              FROM memories
              WHERE workspace_id = $1
                AND updated_at >= date_trunc('month', now() AT TIME ZONE 'UTC')
                AND embedding IS NOT NULL
              `,
              [ctx.workspaceId],
            );
            return Number(rows[0]?.n ?? 0);
          } finally {
            client.release();
          }
        }
        const { rows } = await db.query<{ n: number }>(
          `
          SELECT count(*)::int AS n
          FROM memories
          WHERE workspace_id = $1
            AND updated_at >= date_trunc('month', now() AT TIME ZONE 'UTC')
            AND embedding IS NOT NULL
          `,
          [ctx.workspaceId],
        );
        return Number(rows[0]?.n ?? 0);
      }
    }
  }

  async check(
    resource: QuotaResource,
    ctx: QuotaCheckContext,
  ): Promise<QuotaDecision> {
    const plan = await this.resolvePlan(ctx);
    const limits = this.limitsMap[plan];
    const limit = limitForResource(limits, resource);
    if (limit === null) {
      return { allowed: true, resource, limit: null, current: 0 };
    }

    const increment = ctx.increment ?? 1;
    const current = await this.currentUsage(resource, ctx);
    const allowed =
      limit === 0 ? increment <= 0 : current + increment <= limit;

    if (allowed) {
      return { allowed: true, resource, limit, current };
    }
    return {
      allowed: false,
      resource,
      limit,
      current,
      message: `Workspace plan (${plan}) quota exceeded for ${resource}: ${current}/${limit}`,
    };
  }

  async assert(
    resource: QuotaResource,
    ctx: QuotaCheckContext,
  ): Promise<void> {
    const decision = await this.check(resource, ctx);
    if (!decision.allowed) {
      throw new EngramError(
        "quota_exceeded",
        decision.message ?? `Workspace plan quota exceeded for ${resource}`,
        402,
      );
    }
  }
}

export function createDefaultQuotaEnforcer(opts?: {
  edition?: Edition;
  planLimits?: Partial<Record<Plan, PlanLimits>>;
}): QuotaEnforcer {
  const edition = opts?.edition ?? resolveEdition();
  if (edition === "cloud") {
    return new PlanQuotaEnforcer({ planLimits: opts?.planLimits });
  }
  return new NoopQuotaEnforcer();
}
