import type { Pool } from "pg";

export const DEFAULT_HEALTHZ_TIMEOUT_MS = 1_000;

export interface HealthzResult {
  ok: boolean;
  status: 200 | 503;
}

/**
 * Lightweight readiness probe: SELECT 1 against the app pool with a short timeout.
 * Never returns error details (no secrets / stack traces).
 */
export async function checkPostgresHealth(
  pool: Pool,
  timeoutMs: number = DEFAULT_HEALTHZ_TIMEOUT_MS,
): Promise<HealthzResult> {
  try {
    await Promise.race([
      pool.query("SELECT 1"),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("healthz timeout")), timeoutMs);
      }),
    ]);
    return { ok: true, status: 200 };
  } catch {
    return { ok: false, status: 503 };
  }
}
