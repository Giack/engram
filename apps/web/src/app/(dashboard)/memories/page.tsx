"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";

interface MemoryRow {
  id: string;
  scope: string;
  title: string;
  content: string;
  tags: string[];
  logical_key: string | null;
  pinned: boolean;
  status: string;
  project_slug: string | null;
  has_embedding: boolean;
  updated_at: string;
}

export default function MemoriesPage(): React.ReactElement {
  const [memories, setMemories] = useState<MemoryRow[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [projectSlug, setProjectSlug] = useState("");
  const [scope, setScope] = useState("project,workspace,user");
  const [selected, setSelected] = useState<MemoryRow | null>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (query) params.set("query", query);
    if (projectSlug) params.set("project_slug", projectSlug);
    if (scope) params.set("scopes", scope);
    const res = await fetch(`/api/memories?${params.toString()}`);
    const data = (await res.json()) as {
      memories?: MemoryRow[];
      total?: number;
      error?: { message: string };
    };
    if (!res.ok) {
      setError(data.error?.message ?? "Failed to load memories");
      return;
    }
    setMemories(data.memories ?? []);
    setTotal(data.total ?? 0);
    setError(null);
  }, [query, projectSlug, scope]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onCreateLesson(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const tags = String(fd.get("tags") ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const res = await fetch("/api/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "lesson",
        scope: String(fd.get("scope") ?? "workspace"),
        title: String(fd.get("title") ?? ""),
        content: String(fd.get("content") ?? ""),
        tags,
        source_agent: "dashboard",
        pinned: false,
      }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: { message: string } };
      setError(data.error?.message ?? "Create failed");
      return;
    }
    e.currentTarget.reset();
    await load();
  }

  async function onCreateContext(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const tags = String(fd.get("tags") ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const res = await fetch("/api/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "context",
        project_slug: String(fd.get("project_slug") ?? ""),
        key: String(fd.get("key") ?? ""),
        title: String(fd.get("title") ?? ""),
        content: String(fd.get("content") ?? ""),
        tags,
        source_agent: "dashboard",
      }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: { message: string } };
      setError(data.error?.message ?? "Create failed");
      return;
    }
    e.currentTarget.reset();
    await load();
  }

  async function togglePin(m: MemoryRow): Promise<void> {
    const res = await fetch(`/api/memories/${m.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pinned: !m.pinned }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: { message: string } };
      setError(data.error?.message ?? "Pin failed");
      return;
    }
    await load();
  }

  async function archive(m: MemoryRow): Promise<void> {
    const res = await fetch(`/api/memories/${m.id}`, { method: "DELETE" });
    if (!res.ok) {
      const data = (await res.json()) as { error?: { message: string } };
      setError(data.error?.message ?? "Archive failed");
      return;
    }
    setSelected(null);
    await load();
  }

  return (
    <div className="stack">
      <div>
        <h1 className="page-title">Memories</h1>
        <p className="page-sub">
          Browse project context, workspace lessons, and personal lessons ({total}{" "}
          matching).
        </p>
      </div>

      <div className="panel row">
        <div className="field">
          <label htmlFor="q">Search</label>
          <input
            id="q"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="FTS query"
          />
        </div>
        <div className="field">
          <label htmlFor="project">Project slug</label>
          <input
            id="project"
            value={projectSlug}
            onChange={(e) => setProjectSlug(e.target.value)}
            placeholder="optional"
          />
        </div>
        <div className="field">
          <label htmlFor="scopes">Scopes</label>
          <select
            id="scopes"
            value={scope}
            onChange={(e) => setScope(e.target.value)}
          >
            <option value="project,workspace,user">all</option>
            <option value="project">project</option>
            <option value="workspace">workspace</option>
            <option value="user">user</option>
          </select>
        </div>
        <button className="btn" type="button" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      {error ? <p className="error">{error}</p> : null}

      <div className="row" style={{ alignItems: "stretch" }}>
        <div className="panel" style={{ flex: 2 }}>
          <table className="table">
            <thead>
              <tr>
                <th>Title</th>
                <th>Scope</th>
                <th>Key / tags</th>
                <th>Meta</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {memories.map((m) => (
                <tr key={m.id}>
                  <td>
                    <button
                      className="btn"
                      type="button"
                      style={{ border: "none", background: "transparent", padding: 0 }}
                      onClick={() => setSelected(m)}
                    >
                      {m.pinned ? "📌 " : ""}
                      {m.title}
                    </button>
                  </td>
                  <td>
                    <span className="badge">{m.scope}</span>
                    {m.project_slug ? (
                      <div className="mono muted">{m.project_slug}</div>
                    ) : null}
                  </td>
                  <td>
                    <div className="mono">{m.logical_key ?? "—"}</div>
                    <div className="muted">{m.tags.join(", ") || "—"}</div>
                  </td>
                  <td>
                    {m.has_embedding ? (
                      <span className="badge badge-ok">embedded</span>
                    ) : (
                      <span className="badge">no vector</span>
                    )}
                  </td>
                  <td className="row">
                    <button className="btn" type="button" onClick={() => void togglePin(m)}>
                      {m.pinned ? "Unpin" : "Pin"}
                    </button>
                    <button
                      className="btn btn-danger"
                      type="button"
                      onClick={() => void archive(m)}
                    >
                      Archive
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="stack" style={{ flex: 1, minWidth: 280 }}>
          {selected ? (
            <div className="panel stack">
              <strong>{selected.title}</strong>
              <div className="mono muted">{selected.id}</div>
              <pre style={{ whiteSpace: "pre-wrap", margin: 0 }}>{selected.content}</pre>
            </div>
          ) : null}

          <form className="panel stack" onSubmit={(e) => void onCreateLesson(e)}>
            <strong>New lesson</strong>
            <div className="field">
              <label htmlFor="lesson-scope">Scope</label>
              <select id="lesson-scope" name="scope" defaultValue="workspace">
                <option value="workspace">workspace</option>
                <option value="user">user</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="lesson-title">Title</label>
              <input id="lesson-title" name="title" required minLength={3} />
            </div>
            <div className="field">
              <label htmlFor="lesson-content">Content</label>
              <textarea id="lesson-content" name="content" required rows={3} />
            </div>
            <div className="field">
              <label htmlFor="lesson-tags">Tags</label>
              <input id="lesson-tags" name="tags" required placeholder="style,ops" />
            </div>
            <button className="btn btn-primary" type="submit">
              Save lesson
            </button>
          </form>

          <form className="panel stack" onSubmit={(e) => void onCreateContext(e)}>
            <strong>Upsert project context</strong>
            <div className="field">
              <label htmlFor="ctx-project">Project slug</label>
              <input id="ctx-project" name="project_slug" required />
            </div>
            <div className="field">
              <label htmlFor="ctx-key">Logical key</label>
              <input id="ctx-key" name="key" required placeholder="handoff/latest" />
            </div>
            <div className="field">
              <label htmlFor="ctx-title">Title</label>
              <input id="ctx-title" name="title" required minLength={3} />
            </div>
            <div className="field">
              <label htmlFor="ctx-content">Content</label>
              <textarea id="ctx-content" name="content" required rows={3} />
            </div>
            <div className="field">
              <label htmlFor="ctx-tags">Tags</label>
              <input id="ctx-tags" name="tags" placeholder="core" />
            </div>
            <button className="btn btn-primary" type="submit">
              Upsert context
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
