import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeMcpUrl } from "./mcp-client.js";

export interface StoredOAuthCredential {
  mcp_url: string;
  issuer: string;
  token_endpoint: string;
  client_id: string;
  access_token: string;
  refresh_token?: string;
  /** Epoch milliseconds when `access_token` expires. */
  expires_at: number;
  scope?: string;
  updated_at: string;
}

export interface CredentialsStore {
  default_url?: string;
  endpoints: Record<string, StoredOAuthCredential>;
}

export interface ResolvedRemoteAuth {
  url: string;
  token: string;
  source: "api_key" | "oauth";
}

const REFRESH_SKEW_MS = 60_000;

export function defaultCredentialsPath(): string {
  const override = process.env["ENGRAM_CREDENTIALS_PATH"]?.trim();
  if (override) return override;
  return join(homedir(), ".engram", "credentials.json");
}

function writeStoreAtomic(filePath: string, store: CredentialsStore): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(store, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore on filesystems that do not support POSIX chmod
  }
}

export function loadCredentialsStore(
  filePath = defaultCredentialsPath(),
): CredentialsStore {
  if (!existsSync(filePath)) {
    return { endpoints: {} };
  }
  try {
    const raw = readFileSync(filePath, "utf8").trim();
    if (!raw) return { endpoints: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { endpoints: {} };
    }
    const obj = parsed as Partial<CredentialsStore>;
    const endpoints =
      obj.endpoints &&
      typeof obj.endpoints === "object" &&
      !Array.isArray(obj.endpoints)
        ? obj.endpoints
        : {};
    return {
      ...(typeof obj.default_url === "string"
        ? { default_url: obj.default_url }
        : {}),
      endpoints,
    };
  } catch {
    return { endpoints: {} };
  }
}

export function saveOAuthCredential(
  cred: StoredOAuthCredential,
  filePath = defaultCredentialsPath(),
): StoredOAuthCredential {
  const normalizedUrl = normalizeMcpUrl(cred.mcp_url);
  const stored: StoredOAuthCredential = {
    ...cred,
    mcp_url: normalizedUrl,
    updated_at: new Date().toISOString(),
  };
  const store = loadCredentialsStore(filePath);
  const next: CredentialsStore = {
    default_url: normalizedUrl,
    endpoints: {
      ...store.endpoints,
      [normalizedUrl]: stored,
    },
  };
  writeStoreAtomic(filePath, next);
  return stored;
}

export function deleteOAuthCredential(opts: {
  url?: string;
  all?: boolean;
  filePath?: string;
}): { removed: string[]; remaining: number } {
  const filePath = opts.filePath ?? defaultCredentialsPath();
  const store = loadCredentialsStore(filePath);
  const keys = Object.keys(store.endpoints);

  if (opts.all) {
    if (keys.length === 0) return { removed: [], remaining: 0 };
    writeStoreAtomic(filePath, { endpoints: {} });
    return { removed: keys, remaining: 0 };
  }

  const target = opts.url ? normalizeMcpUrl(opts.url) : store.default_url;
  if (!target || !store.endpoints[target]) {
    return { removed: [], remaining: keys.length };
  }

  const nextEndpoints = { ...store.endpoints };
  delete nextEndpoints[target];
  const remainingKeys = Object.keys(nextEndpoints);
  const nextDefault =
    store.default_url === target ? remainingKeys[0] : store.default_url;
  writeStoreAtomic(filePath, {
    ...(nextDefault ? { default_url: nextDefault } : {}),
    endpoints: nextEndpoints,
  });
  return { removed: [target], remaining: remainingKeys.length };
}

export async function refreshOAuthCredential(
  cred: StoredOAuthCredential,
  opts: {
    fetchImpl?: typeof fetch;
    filePath?: string;
  } = {},
): Promise<StoredOAuthCredential> {
  if (!cred.refresh_token) {
    throw new Error(`No refresh_token stored for ${cred.mcp_url}`);
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: cred.refresh_token,
    client_id: cred.client_id,
    resource: cred.mcp_url,
  });

  const res = await fetchImpl(cred.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `OAuth token refresh failed (${res.status}) for ${cred.mcp_url}: ${text.slice(0, 200)}`,
    );
  }
  const data = JSON.parse(text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!data.access_token) {
    throw new Error(`OAuth refresh response missing access_token`);
  }

  const expiresInSec =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
      ? data.expires_in
      : 3600;

  return saveOAuthCredential(
    {
      ...cred,
      access_token: data.access_token,
      refresh_token: data.refresh_token ?? cred.refresh_token,
      expires_at: Date.now() + expiresInSec * 1000,
      scope: data.scope ?? cred.scope,
    },
    opts.filePath,
  );
}

/**
 * Resolve remote Bearer credentials for an MCP endpoint URL.
 * Precedence: explicit `apiKey` (`--api-key` / `ENGRAM_API_KEY`) > stored OAuth
 * credential in `~/.engram/credentials.json` (with automatic JWT refresh).
 * Returns `null` when `!url` or when no credential is available.
 */
export async function resolveRemoteAuth(opts: {
  url?: string;
  apiKey?: string;
  credentialsPath?: string;
  fetchImpl?: typeof fetch;
}): Promise<ResolvedRemoteAuth | null> {
  if (!opts.url?.trim()) return null;
  const endpoint = normalizeMcpUrl(opts.url);

  if (opts.apiKey?.trim()) {
    return {
      url: endpoint,
      token: opts.apiKey.trim(),
      source: "api_key",
    };
  }

  const filePath = opts.credentialsPath ?? defaultCredentialsPath();
  const store = loadCredentialsStore(filePath);
  const cred = store.endpoints[endpoint];
  if (!cred) return null;

  const isExpiring = cred.expires_at - Date.now() < REFRESH_SKEW_MS;
  if (isExpiring && cred.refresh_token) {
    try {
      const refreshed = await refreshOAuthCredential(cred, {
        fetchImpl: opts.fetchImpl,
        filePath,
      });
      return {
        url: endpoint,
        token: refreshed.access_token,
        source: "oauth",
      };
    } catch {
      if (cred.expires_at > Date.now()) {
        return {
          url: endpoint,
          token: cred.access_token,
          source: "oauth",
        };
      }
      return null;
    }
  }

  if (cred.expires_at <= Date.now()) {
    return null;
  }

  return {
    url: endpoint,
    token: cred.access_token,
    source: "oauth",
  };
}
