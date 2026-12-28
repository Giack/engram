import pg, { type Pool } from "pg";

let appPool: Pool | null = null;
let adminPool: Pool | null = null;

/**
 * Resolve the app (RLS-enforced) connection string.
 * In production, DATABASE_APP_URL is required unless ENGRAM_ALLOW_DB_FALLBACK=true,
 * so a missing app URL never silently falls back to an admin/BYPASSRLS role.
 */
export function resolveAppDatabaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const app = env["DATABASE_APP_URL"]?.trim();
  const admin = env["DATABASE_URL"]?.trim();
  const production = env["NODE_ENV"] === "production";
  const allowFallback = env["ENGRAM_ALLOW_DB_FALLBACK"] === "true";

  if (app) return app;

  if (production && !allowFallback) {
    throw new Error(
      "DATABASE_APP_URL is required in production (refusing to fall back to DATABASE_URL, which may bypass RLS). Set ENGRAM_ALLOW_DB_FALLBACK=true only for explicit local/dev overrides.",
    );
  }

  if (!admin) {
    throw new Error("DATABASE_APP_URL (or DATABASE_URL) is required");
  }
  return admin;
}

/** Non-superuser pool — all tenant-scoped queries go through withTenantTx. */
export function getAppPool(): Pool {
  if (!appPool) {
    appPool = new pg.Pool({
      connectionString: resolveAppDatabaseUrl(),
      max: Number(process.env["PG_POOL_MAX"] ?? "5"),
    });
  }
  return appPool;
}

/**
 * Better Auth adapter pool. Prefers DATABASE_URL when set (migrations/admin),
 * otherwise DATABASE_APP_URL (granted on auth tables).
 */
export function getAuthPool(): Pool {
  if (!adminPool) {
    const url =
      process.env["DATABASE_URL"]?.trim() ||
      process.env["DATABASE_APP_URL"]?.trim();
    if (!url) {
      throw new Error("DATABASE_URL or DATABASE_APP_URL is required for auth");
    }
    adminPool = new pg.Pool({
      connectionString: url,
      max: Number(process.env["PG_POOL_MAX"] ?? "5"),
    });
  }
  return adminPool;
}

/** Test helper — reset cached pools between unit tests. */
export function resetDbPoolsForTests(): void {
  appPool = null;
  adminPool = null;
}
