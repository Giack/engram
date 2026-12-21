"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";

interface Workspace {
  id: string;
  slug: string;
  name: string;
  plan: string;
  embeddings_mode: "none" | "zero_retention" | "standard";
  external_org_id: string | null;
  created_at: string;
}

export default function SettingsPage(): React.ReactElement {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/workspace");
    const data = (await res.json()) as {
      workspace?: Workspace;
      error?: { message: string };
    };
    if (!res.ok) {
      setError(data.error?.message ?? "Failed to load workspace");
      return;
    }
    setWorkspace(data.workspace ?? null);
    setError(null);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function onSave(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setSaved(false);
    const fd = new FormData(e.currentTarget);
    const res = await fetch("/api/workspace", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        embeddings_mode: String(fd.get("embeddings_mode")),
      }),
    });
    const data = (await res.json()) as {
      workspace?: Workspace;
      error?: { message: string };
    };
    if (!res.ok) {
      setError(data.error?.message ?? "Update failed");
      return;
    }
    setWorkspace(data.workspace ?? null);
    setSaved(true);
  }

  if (!workspace) {
    return (
      <div>
        <h1 className="page-title">Workspace settings</h1>
        {error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}
      </div>
    );
  }

  return (
    <div className="stack">
      <div>
        <h1 className="page-title">Workspace settings</h1>
        <p className="page-sub">
          {workspace.name} · <span className="mono">{workspace.slug}</span>
        </p>
      </div>

      <div className="panel stack">
        <div>
          <div className="muted">Plan</div>
          <div>{workspace.plan}</div>
        </div>
        <div>
          <div className="muted">External org id</div>
          <div className="mono">{workspace.external_org_id ?? "—"}</div>
        </div>
        <div>
          <div className="muted">Created</div>
          <div>{new Date(workspace.created_at).toLocaleString()}</div>
        </div>
      </div>

      <form className="panel stack" onSubmit={(e) => void onSave(e)}>
        <div className="field">
          <label htmlFor="embeddings_mode">Embeddings mode</label>
          <select
            id="embeddings_mode"
            name="embeddings_mode"
            defaultValue={workspace.embeddings_mode}
          >
            <option value="none">none</option>
            <option value="zero_retention">zero_retention</option>
            <option value="standard">standard</option>
          </select>
        </div>
        {error ? <p className="error">{error}</p> : null}
        {saved ? <p className="muted">Saved.</p> : null}
        <button className="btn btn-primary" type="submit">
          Save
        </button>
      </form>
    </div>
  );
}
