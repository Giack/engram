import Link from "next/link";
import { getWorkspace, listApiKeys, memoryOps } from "@engram/core";
import { getAppPool } from "@/lib/db";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function DashboardPage(): Promise<React.ReactElement> {
  const { authContext, session } = await requireDashboardAuth();
  const pool = getAppPool();
  const [{ workspace }, { projects }, { api_keys }] = await Promise.all([
    getWorkspace(pool, authContext),
    memoryOps.projectList(pool, authContext, { include_archived: false }),
    listApiKeys(pool, authContext),
  ]);

  const activeKeys = api_keys.filter((k) => !k.revoked_at).length;

  return (
    <div className="stack">
      <div>
        <h1 className="page-title">Overview</h1>
        <p className="page-sub">
          Signed in as {session.user.email} · workspace{" "}
          <span className="mono">{workspace.slug}</span>
        </p>
      </div>
      <div className="row">
        <div className="panel" style={{ flex: 1 }}>
          <div className="muted">Active projects</div>
          <div style={{ fontSize: "1.8rem", fontWeight: 650 }}>
            {projects.length}
          </div>
          <Link href="/projects">Manage projects</Link>
        </div>
        <div className="panel" style={{ flex: 1 }}>
          <div className="muted">API keys</div>
          <div style={{ fontSize: "1.8rem", fontWeight: 650 }}>
            {activeKeys}
          </div>
          <Link href="/api-keys">Manage keys</Link>
        </div>
        <div className="panel" style={{ flex: 1 }}>
          <div className="muted">Embeddings mode</div>
          <div style={{ fontSize: "1.2rem", fontWeight: 650 }}>
            {workspace.embeddings_mode}
          </div>
          <Link href="/settings">Workspace settings</Link>
        </div>
      </div>
    </div>
  );
}
