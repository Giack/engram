"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";

interface Project {
  id: string;
  slug: string;
  name: string;
  repo_url: string | null;
  default_tags: string[];
  archived_at: string | null;
  created_at: string;
}

export default function ProjectsPage(): React.ReactElement {
  const [projects, setProjects] = useState<Project[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(
      `/api/projects?include_archived=${includeArchived ? "true" : "false"}`,
    );
    const data = (await res.json()) as {
      projects?: Project[];
      error?: { message: string };
    };
    if (!res.ok) {
      setError(data.error?.message ?? "Failed to load projects");
      return;
    }
    setProjects(data.projects ?? []);
    setError(null);
  }, [includeArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onCreate(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setPending(true);
    setError(null);
    const fd = new FormData(e.currentTarget);
    const tags = String(fd.get("default_tags") ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const res = await fetch("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slug: String(fd.get("slug") ?? ""),
        name: String(fd.get("name") ?? ""),
        repo_url: String(fd.get("repo_url") ?? "") || null,
        default_tags: tags,
      }),
    });
    const data = (await res.json()) as { error?: { message: string } };
    setPending(false);
    if (!res.ok) {
      setError(data.error?.message ?? "Create failed");
      return;
    }
    e.currentTarget.reset();
    await load();
  }

  async function setArchived(slug: string, archived: boolean): Promise<void> {
    const res = await fetch(`/api/projects/${encodeURIComponent(slug)}/archive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: { message: string } };
      setError(data.error?.message ?? "Archive failed");
      return;
    }
    await load();
  }

  return (
    <div className="stack">
      <div>
        <h1 className="page-title">Projects</h1>
        <p className="page-sub">
          Create and soft-archive workspace projects (`archived_at`).
        </p>
      </div>

      <form className="panel stack" onSubmit={(e) => void onCreate(e)}>
        <div className="row">
          <div className="field">
            <label htmlFor="slug">Slug</label>
            <input id="slug" name="slug" required pattern="[a-z0-9][a-z0-9-]{0,63}" />
          </div>
          <div className="field">
            <label htmlFor="name">Name</label>
            <input id="name" name="name" required maxLength={120} />
          </div>
        </div>
        <div className="row">
          <div className="field">
            <label htmlFor="repo_url">Repo URL</label>
            <input id="repo_url" name="repo_url" placeholder="https://github.com/org/repo" />
          </div>
          <div className="field">
            <label htmlFor="default_tags">Default tags</label>
            <input id="default_tags" name="default_tags" placeholder="core,ops" />
          </div>
        </div>
        <button className="btn btn-primary" type="submit" disabled={pending}>
          {pending ? "Saving…" : "Create / update"}
        </button>
      </form>

      <label className="row muted">
        <input
          type="checkbox"
          checked={includeArchived}
          onChange={(e) => setIncludeArchived(e.target.checked)}
        />
        Include archived
      </label>

      {error ? <p className="error">{error}</p> : null}

      <div className="panel">
        <table className="table">
          <thead>
            <tr>
              <th>Slug</th>
              <th>Name</th>
              <th>Repo</th>
              <th>Tags</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => (
              <tr key={p.id}>
                <td className="mono">{p.slug}</td>
                <td>{p.name}</td>
                <td className="mono">{p.repo_url ?? "—"}</td>
                <td>{p.default_tags.join(", ") || "—"}</td>
                <td>
                  {p.archived_at ? (
                    <span className="badge badge-warn">archived</span>
                  ) : (
                    <span className="badge badge-ok">active</span>
                  )}
                </td>
                <td>
                  {p.archived_at ? (
                    <button
                      className="btn"
                      type="button"
                      onClick={() => void setArchived(p.slug, false)}
                    >
                      Restore
                    </button>
                  ) : (
                    <button
                      className="btn btn-danger"
                      type="button"
                      onClick={() => void setArchived(p.slug, true)}
                    >
                      Archive
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
