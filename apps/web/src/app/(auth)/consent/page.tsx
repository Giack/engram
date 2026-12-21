"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { authClient } from "@/lib/auth-client";

function ConsentForm(): React.ReactElement {
  const params = useSearchParams();
  const clientId = params.get("client_id") ?? "unknown client";
  const scope = params.get("scope") ?? "read write";
  const redirectUri = params.get("redirect_uri");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function decide(accept: boolean): Promise<void> {
    setPending(true);
    setError(null);
    const { error: err } = await authClient.oauth2.consent({
      accept,
      scope: accept ? scope : undefined,
    });
    setPending(false);
    if (err) {
      setError(err.message || "Consent failed");
    }
    // On success the auth client redirects to `url` from the response.
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card stack">
        <div>
          <div className="brand">ENGRAM</div>
          <h1>Authorize MCP client</h1>
          <p className="muted">
            Allow this client to access Engram memory for your active workspace.
          </p>
        </div>
        <dl className="consent-meta">
          <div>
            <dt>Client</dt>
            <dd>
              <code>{clientId}</code>
            </dd>
          </div>
          {redirectUri ? (
            <div>
              <dt>Redirect</dt>
              <dd>
                <code>{redirectUri}</code>
              </dd>
            </div>
          ) : null}
          <div>
            <dt>Scopes</dt>
            <dd>
              <code>{scope}</code>
            </dd>
          </div>
        </dl>
        {error ? <p className="error">{error}</p> : null}
        <div className="row" style={{ gap: "0.75rem" }}>
          <button
            className="btn btn-primary"
            type="button"
            disabled={pending}
            onClick={() => void decide(true)}
          >
            {pending ? "Working…" : "Allow"}
          </button>
          <button
            className="btn"
            type="button"
            disabled={pending}
            onClick={() => void decide(false)}
          >
            Deny
          </button>
        </div>
      </div>
    </div>
  );
}

export default function ConsentPage(): React.ReactElement {
  return (
    <Suspense>
      <ConsentForm />
    </Suspense>
  );
}
