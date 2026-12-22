export interface OauthClientRedirectRecord {
  applicationType: string | null;
  redirectUris: string[] | null;
}

function parseHttpLoopback(uri: string): URL | null {
  if (!uri || uri.includes("#")) return null;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  if (parsed.username.length > 0 || parsed.password.length > 0) return null;
  if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    return null;
  }
  return parsed;
}

/**
 * Strip the port from an `http://localhost` or `http://127.0.0.1` redirect URI
 * for RFC 8252 §8.3 native loopback matching. Returns `null` for any other URI.
 */
export function stripLoopbackHttpPort(uri: string): string | null {
  const parsed = parseHttpLoopback(uri);
  if (!parsed) return null;
  return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}${parsed.search}`;
}

/**
 * Convert `http://localhost[:port]/...` to `http://127.0.0.1[:port]/...`
 * preserving port, pathname, and query string. Returns `null` otherwise.
 */
export function localhostToIpv4Loopback(uri: string): string | null {
  const parsed = parseHttpLoopback(uri);
  if (!parsed || parsed.hostname !== "localhost") return null;
  const port = parsed.port ? `:${parsed.port}` : "";
  return `http://127.0.0.1${port}${parsed.pathname}${parsed.search}`;
}

function matchesLoopbackUri(registered: string, candidate: string): boolean {
  if (registered === candidate) return true;
  const strippedCandidate = stripLoopbackHttpPort(candidate);
  if (!strippedCandidate) return false;
  return stripLoopbackHttpPort(registered) === strippedCandidate;
}

/**
 * Work around Vercel's edge rewriting `redirect_uri=http://127.0.0.1...` to
 * `http://localhost...` on GET `/oauth2/authorize` requests.
 *
 * Fail-closed: only restores `127.0.0.1` when the client is `native`, has NO
 * matching `localhost` redirect URI registered, and DOES have a matching
 * `127.0.0.1` redirect URI registered (allowing ephemeral port per RFC 8252).
 */
export async function restoreLoopbackRedirectUri(
  request: Request,
  lookupClient: (clientId: string) => Promise<OauthClientRedirectRecord | null>,
): Promise<Request> {
  if (request.method !== "GET") return request;

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return request;
  }

  if (!url.pathname.endsWith("/oauth2/authorize")) return request;

  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  if (!clientId || !redirectUri) return request;

  const restored = localhostToIpv4Loopback(redirectUri);
  if (!restored) return request;

  let client: OauthClientRedirectRecord | null;
  try {
    client = await lookupClient(clientId);
  } catch {
    return request;
  }

  if (!client || client.applicationType !== "native") return request;
  if (!Array.isArray(client.redirectUris) || client.redirectUris.length === 0) {
    return request;
  }

  const hasLocalhostMatch = client.redirectUris.some((u) =>
    matchesLoopbackUri(u, redirectUri),
  );
  if (hasLocalhostMatch) return request;

  const hasIpv4Match = client.redirectUris.some((u) =>
    matchesLoopbackUri(u, restored),
  );
  if (!hasIpv4Match) return request;

  url.searchParams.set("redirect_uri", restored);
  return new Request(url.toString(), {
    method: request.method,
    headers: request.headers,
  });
}
