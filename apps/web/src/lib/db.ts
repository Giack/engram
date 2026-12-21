import pg, { type Pool } from "pg";

let appPool: Pool | null = null;
let adminPool: Pool | null = null;

function requiredUrl(name: "DATABASE_APP_URL" | "DATABASE_URL"): string {
  const app = process.env["DATABASE_APP_URL"]?.trim();
  const admin = process.env["DATABASE_URL"]?.trim();
  if (name === "DATABASE_APP_URL") {
    const url = app || admin;
    if (!url) {
      throw new Error("DATABASE_APP_URL (or DATABASE_URL) is required");
    }
    return url;
  }
  if (!admin) {
    throw new Error("DATABASE_URL is required");
  }
  return admin;
}

/** Non-superuser pool — all tenant-scoped queries go through withTenantTx. */
export function getAppPool(): Pool {
  if (!appPool) {
    appPool = new pg.Pool({
      connectionString: requiredUrl("DATABASE_APP_URL"),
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
