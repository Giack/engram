import type { PoolClient } from "pg";

function monthStart(d = new Date()): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01`;
}

export async function meterRead(
  client: PoolClient,
  workspaceId: string,
  briefTokensOut = 0,
): Promise<void> {
  const month = monthStart();
  await client.query(
    `
    INSERT INTO usage_monthly (workspace_id, month, reads_count, brief_tokens_out)
    VALUES ($1, $2::date, 1, $3)
    ON CONFLICT (workspace_id, month) DO UPDATE SET
      reads_count = usage_monthly.reads_count + 1,
      brief_tokens_out = usage_monthly.brief_tokens_out + EXCLUDED.brief_tokens_out
    `,
    [workspaceId, month, briefTokensOut],
  );
}

export async function meterWrite(
  client: PoolClient,
  workspaceId: string,
): Promise<void> {
  const month = monthStart();
  await client.query(
    `
    INSERT INTO usage_monthly (workspace_id, month, writes_count)
    VALUES ($1, $2::date, 1)
    ON CONFLICT (workspace_id, month) DO UPDATE SET
      writes_count = usage_monthly.writes_count + 1
    `,
    [workspaceId, month],
  );
}
