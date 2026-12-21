"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";

interface ApiKey {
  id: string;
  name: string;
  key_prefix: string;
  permissions: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export default function ApiKeysPage(): React.ReactElement {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/api-keys");
    const data = (await res.json()) as {
      api_keys?: ApiKey[];
      error?: { message: string };
    };
    if (!res.ok) {
      setError(data.error?.message ?? "Failed to load keys");
      return;
    }
    setKeys(data.api_keys ?? []);
    setError(null);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function onMint(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setPending(true);
    setSecret(null);
    const fd = new FormData(e.currentTarget);
    const res = await fetch("/api/api-keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: String(fd.get("name") ?? ""),
        permissions: ["read", "write"],
        allow_user_lessons_write: fd.get("allow_user_write") === "on",
      }),
    });
    const data = (await res.json()) as {
      secret?: string;
      error?: { message: string };
    };
    setPending(false);
    if (!res.ok) {
      setError(data.error?.message ?? "Mint failed");
      return;
    }
    setSecret(data.secret ?? null);
    e.currentTarget.reset();
    await load();
  }

  async function revoke(id: string): Promise<void> {
    const res = await fetch(`/api/api-keys/${id}`, { method: "DELETE" });
    if (!res.ok) {
      const data = (await res.json()) as { error?: { message: string } };
      setError(data.error?.message ?? "Revoke failed");
      return;
    }
    await load();
  }

  return (
    <div className="stack">
      <div>
        <h1 className="page-title">API keys</h1>
        <p className="page-sub">
          Mint `sk_…` secrets (shown once). Stored as SHA-256 hashes only.
        </p>
      </div>

      <form className="panel stack" onSubmit={(e) => void onMint(e)}>
        <div className="row">
          <div className="field">
            <label htmlFor="name">Name</label>
            <input id="name" name="name" required maxLength={120} />
          </div>
          <label className="row muted" style={{ alignSelf: "end" }}>
            <input type="checkbox" name="allow_user_write" />
            Allow personal lesson writes
          </label>
        </div>
        <button className="btn btn-primary" type="submit" disabled={pending}>
          {pending ? "Minting…" : "Mint API key"}
        </button>
      </form>

      {secret ? (
        <div className="panel stack">
          <strong>Copy this secret now — it will not be shown again.</strong>
          <div className="secret-box">{secret}</div>
          <button className="btn" type="button" onClick={() => setSecret(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <div className="panel">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Prefix</th>
              <th>Permissions</th>
              <th>Created</th>
              <th>Last used</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td className="mono">{k.key_prefix}…</td>
                <td>{k.permissions.join(", ")}</td>
                <td>{new Date(k.created_at).toLocaleString()}</td>
                <td>
                  {k.last_used_at
                    ? new Date(k.last_used_at).toLocaleString()
                    : "—"}
                </td>
                <td>
                  {k.revoked_at ? (
                    <span className="badge badge-warn">revoked</span>
                  ) : (
                    <span className="badge badge-ok">active</span>
                  )}
                </td>
                <td>
                  {!k.revoked_at ? (
                    <button
                      className="btn btn-danger"
                      type="button"
                      onClick={() => void revoke(k.id)}
                    >
                      Revoke
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
