import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  defaultCredentialsPath,
  deleteOAuthCredential,
  loadCredentialsStore,
  resolveRemoteAuth,
  saveOAuthCredential,
} from "../storage/credentials.js";
import { createRemoteMcpClient, normalizeMcpUrl } from "../storage/mcp-client.js";

export interface LoginOptions {
  url: string;
  noOpen?: boolean;
  port?: number;
  timeoutMs?: number;
  credentialsPath?: string;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => void;
  onAuthorizeUrl?: (url: string) => void;
}

export interface LoginResult {
  mcpUrl: string;
  issuer: string;
  credentialsPath: string;
  projectCount: number;
  expiresAt: string;
}

export interface WhoamiResult {
  authenticated: boolean;
  source?: "api_key" | "oauth";
  mcpUrl?: string;
  issuer?: string;
  expiresAt?: string;
  expired?: boolean;
  projectCount?: number;
  credentialsPath: string;
  endpoints: Array<{
    mcpUrl: string;
    issuer: string;
    expiresAt: string;
    hasRefreshToken: boolean;
    expired: boolean;
  }>;
}

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
}

interface AuthorizationServerMetadata {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
}

const DEFAULT_SCOPE = "openid offline_access read write";

function openInSystemBrowser(url: string): void {
  try {
    const cmd =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(cmd, args, {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // ignore browser-launch failures; URL is already printed to stdout
  }
}

function callbackHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 18vh auto; padding: 0 24px; color: #111; }
    h1 { font-size: 20px; margin-bottom: 8px; }
    p { color: #555; line-height: 1.5; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <p>${message}</p>
</body>
</html>`;
}

/**
 * Interactive OAuth 2.1 login (RFC 9728 + RFC 8414 + DCR + PKCE S256 + loopback).
 * Stores tokens with `0600` permissions in `~/.engram/credentials.json` so CLI
 * commands and agent/git hooks work without manual `ENGRAM_API_KEY` env vars.
 */
export async function runLogin(opts: LoginOptions): Promise<LoginResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const mcpUrl = normalizeMcpUrl(opts.url);
  const origin = new URL(mcpUrl).origin;
  const credentialsPath = opts.credentialsPath ?? defaultCredentialsPath();
  const timeoutMs = opts.timeoutMs ?? 180_000;

  // 1. RFC 9728 protected-resource metadata
  const prmRes = await fetchImpl(`${origin}/.well-known/oauth-protected-resource`);
  if (!prmRes.ok) {
    throw new Error(
      `Failed to fetch OAuth protected resource metadata from ${origin} (HTTP ${prmRes.status})`,
    );
  }
  const prm = (await prmRes.json()) as ProtectedResourceMetadata;
  const issuer = prm.authorization_servers?.[0]?.replace(/\/+$/, "");
  if (!issuer) {
    throw new Error(`No authorization_servers advertised by ${origin}`);
  }
  const resource = prm.resource ?? mcpUrl;

  // 2. RFC 8414 authorization-server metadata
  const asRes = await fetchImpl(`${issuer}/.well-known/oauth-authorization-server`);
  if (!asRes.ok) {
    throw new Error(
      `Failed to fetch OAuth authorization server metadata from ${issuer} (HTTP ${asRes.status})`,
    );
  }
  const asMeta = (await asRes.json()) as AuthorizationServerMetadata;
  if (
    !asMeta.authorization_endpoint ||
    !asMeta.token_endpoint ||
    !asMeta.registration_endpoint
  ) {
    throw new Error(
      `OAuth metadata at ${issuer} is missing authorization_endpoint, token_endpoint, or registration_endpoint`,
    );
  }

  // 3. Start ephemeral loopback server for callback
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  const state = randomBytes(16).toString("base64url");

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, {
        "content-type": "text/plain",
        connection: "close",
      });
      res.end("Not found");
      return;
    }

    const err = reqUrl.searchParams.get("error");
    if (err) {
      const desc = reqUrl.searchParams.get("error_description") ?? err;
      res.writeHead(400, {
        "content-type": "text/html; charset=utf-8",
        connection: "close",
      });
      res.end(callbackHtml("Authentication failed", desc), () => {
        rejectCode(new Error(`OAuth authorization failed: ${desc}`));
      });
      return;
    }

    const returnedState = reqUrl.searchParams.get("state");
    const code = reqUrl.searchParams.get("code");
    if (!code || returnedState !== state) {
      res.writeHead(400, {
        "content-type": "text/html; charset=utf-8",
        connection: "close",
      });
      res.end(
        callbackHtml("Invalid callback", "Missing code or mismatched OAuth state."),
        () => {
          rejectCode(new Error("OAuth callback missing code or state mismatch"));
        },
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      connection: "close",
    });
    res.end(
      callbackHtml(
        "Engram CLI authenticated",
        "You can close this browser tab and return to your terminal.",
      ),
      () => {
        resolveCode(code);
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });

  const timer = setTimeout(() => {
    rejectCode(new Error(`Timed out waiting for OAuth callback after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind loopback callback port");
    }
    const redirectUri = `http://127.0.0.1:${addr.port}/callback`;

    // 4. Dynamic Client Registration (RFC 7591)
    const regRes = await fetchImpl(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Engram CLI",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: DEFAULT_SCOPE,
      }),
    });
    const regText = await regRes.text();
    if (!regRes.ok) {
      throw new Error(
        `OAuth dynamic client registration failed (${regRes.status}): ${regText.slice(0, 200)}`,
      );
    }
    const regData = JSON.parse(regText) as { client_id?: string };
    if (!regData.client_id) {
      throw new Error("OAuth registration response missing client_id");
    }

    // 5. Build authorize URL and open browser
    const authorizeParams = new URLSearchParams({
      response_type: "code",
      client_id: regData.client_id,
      redirect_uri: redirectUri,
      scope: DEFAULT_SCOPE,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource,
    });
    const authorizeUrl = `${asMeta.authorization_endpoint}?${authorizeParams.toString()}`;
    opts.onAuthorizeUrl?.(authorizeUrl);
    if (!opts.noOpen) {
      (opts.openBrowser ?? openInSystemBrowser)(authorizeUrl);
    }

    // 6. Wait for callback code and exchange for JWT + refresh token
    const code = await codePromise;
    const tokenRes = await fetchImpl(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: regData.client_id,
        code_verifier: verifier,
        resource,
      }).toString(),
    });
    const tokenText = await tokenRes.text();
    if (!tokenRes.ok) {
      throw new Error(
        `OAuth token exchange failed (${tokenRes.status}): ${tokenText.slice(0, 200)}`,
      );
    }
    const tokens = JSON.parse(tokenText) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    if (!tokens.access_token) {
      throw new Error("OAuth token response missing access_token");
    }

    const expiresInSec =
      typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in)
        ? tokens.expires_in
        : 3600;
    const expiresAtMs = Date.now() + expiresInSec * 1000;

    // 7. Persist credential (0600)
    saveOAuthCredential(
      {
        mcp_url: mcpUrl,
        issuer,
        token_endpoint: asMeta.token_endpoint,
        client_id: regData.client_id,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: expiresAtMs,
        scope: tokens.scope ?? DEFAULT_SCOPE,
        updated_at: new Date().toISOString(),
      },
      credentialsPath,
    );

    // 8. Verify live MCP access
    const client = createRemoteMcpClient({
      url: mcpUrl,
      apiKey: tokens.access_token,
      fetchImpl,
    });
    const listRes = await client.callTool<{ projects?: unknown[] }>(
      "project_list",
      { include_archived: false },
    );

    return {
      mcpUrl,
      issuer,
      credentialsPath,
      projectCount: Array.isArray(listRes.projects) ? listRes.projects.length : 0,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  } finally {
    clearTimeout(timer);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
}

export function runLogout(opts: {
  url?: string;
  all?: boolean;
  credentialsPath?: string;
}): { removed: string[]; remaining: number; credentialsPath: string } {
  const credentialsPath = opts.credentialsPath ?? defaultCredentialsPath();
  const res = deleteOAuthCredential({
    url: opts.url,
    all: opts.all,
    filePath: credentialsPath,
  });
  return { ...res, credentialsPath };
}

export async function runWhoami(opts: {
  url?: string;
  apiKey?: string;
  credentialsPath?: string;
  fetchImpl?: typeof fetch;
}): Promise<WhoamiResult> {
  const credentialsPath = opts.credentialsPath ?? defaultCredentialsPath();
  const store = loadCredentialsStore(credentialsPath);
  const endpoints = Object.values(store.endpoints).map((c) => ({
    mcpUrl: c.mcp_url,
    issuer: c.issuer,
    expiresAt: new Date(c.expires_at).toISOString(),
    hasRefreshToken: Boolean(c.refresh_token),
    expired: c.expires_at <= Date.now(),
  }));

  const targetUrl = opts.url ?? store.default_url;
  if (!targetUrl) {
    return {
      authenticated: false,
      credentialsPath,
      endpoints,
    };
  }

  const resolved = await resolveRemoteAuth({
    url: targetUrl,
    apiKey: opts.apiKey,
    credentialsPath,
    fetchImpl: opts.fetchImpl,
  });
  if (!resolved) {
    const normalized = normalizeMcpUrl(targetUrl);
    const stored = store.endpoints[normalized];
    return {
      authenticated: false,
      mcpUrl: normalized,
      ...(stored
        ? {
            issuer: stored.issuer,
            expiresAt: new Date(stored.expires_at).toISOString(),
            expired: stored.expires_at <= Date.now(),
          }
        : {}),
      credentialsPath,
      endpoints,
    };
  }

  const stored = store.endpoints[resolved.url];
  let projectCount: number | undefined;
  try {
    const client = createRemoteMcpClient({
      url: resolved.url,
      apiKey: resolved.token,
      fetchImpl: opts.fetchImpl,
    });
    const res = await client.callTool<{ projects?: unknown[] }>("project_list", {
      include_archived: false,
    });
    projectCount = Array.isArray(res.projects) ? res.projects.length : 0;
  } catch {
    // leave projectCount undefined if live check fails
  }

  return {
    authenticated: true,
    source: resolved.source,
    mcpUrl: resolved.url,
    ...(stored
      ? {
          issuer: stored.issuer,
          expiresAt: new Date(stored.expires_at).toISOString(),
          expired: stored.expires_at <= Date.now(),
        }
      : {}),
    ...(projectCount !== undefined ? { projectCount } : {}),
    credentialsPath,
    endpoints,
  };
}
