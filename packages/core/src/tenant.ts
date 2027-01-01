import type { DbClient, DbPool } from "./db.js";
import type { AuthContext } from "./types.js";

/**
 * Run `fn` inside a single transaction with tenant GUC settings.
 * Uses `set_config(..., true)` so values are transaction-local and safe
 * under Supavisor / PgBouncer transaction pooling.
 */
export async function withTenantTx<T>(
  pool: DbPool,
  auth: AuthContext,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [
      auth.workspaceId,
    ]);
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [
      auth.userId,
    ]);
    await client.query(`SELECT set_config('app.allow_user_read', $1, true)`, [
      auth.allowUserLessonsRead ? "true" : "false",
    ]);
    await client.query(`SELECT set_config('app.allow_user_write', $1, true)`, [
      auth.allowUserLessonsWrite ? "true" : "false",
    ]);

    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}
