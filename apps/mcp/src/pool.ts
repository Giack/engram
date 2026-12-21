import { Pool } from "pg";

let pool: Pool | null = null;

/**
 * Lazy singleton Pool for serverless (Vercel Fluid) and long-lived Node.
 * Prefer DATABASE_APP_URL (non-superuser, no BYPASSRLS).
 */
export function getPool(): Pool {
  if (pool) return pool;

  const databaseUrl =
    process.env["DATABASE_APP_URL"] ?? process.env["DATABASE_URL"];
  if (!databaseUrl) {
    throw new Error("DATABASE_APP_URL or DATABASE_URL is required");
  }

  pool = new Pool({
    connectionString: databaseUrl,
    // Keep small under Fluid Compute; connections are reused across invocations.
    max: Number(process.env["PG_POOL_MAX"] ?? 5),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });

  return pool;
}

/** Test / shutdown helper — ends the singleton pool if created. */
export async function closePool(): Promise<void> {
  if (!pool) return;
  await pool.end();
  pool = null;
}
