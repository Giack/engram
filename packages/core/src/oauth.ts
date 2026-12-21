import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { EngramError, type Permission } from "./types.js";

/**
 * Better Auth / OAuth 2.1 resource-server config for MCP dual-auth.
 * When null/absent, Engram stays API-key-only (`sk_…` / opaque bearers).
 */
export interface OauthConfig {
  /** Authorization server issuer (`iss` claim). */
  issuer: string;
  /** Expected JWT `aud` (usually the MCP resource URL). */
  audience: string;
  /** RFC 9728 `resource` identifier advertised in protected-resource metadata. */
  resourceUrl: string;
  /** Remote JWKS URL (production). Ignored when `jwks` / `getKey` is set. */
  jwksUrl?: string;
  /** Local JWKS for tests. */
  jwks?: JSONWebKeySet;
  /** Injected key resolver (tests / custom caches). */
  getKey?: JWTVerifyGetKey;
}

export function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

export function permissionsFromOauthScope(scope: unknown): Permission[] {
  if (typeof scope !== "string" || !scope.trim()) return [];
  return scope
    .split(/\s+/)
    .filter((p): p is Permission => p === "read" || p === "write");
}

export function oauthOrgIdFromClaims(payload: JWTPayload): string | null {
  const org =
    payload["org_id"] ??
    payload["organization_id"] ??
    payload["orgId"] ??
    payload["organizationId"];
  return typeof org === "string" && org.length > 0 ? org : null;
}

function resolveGetKey(oauth: OauthConfig): JWTVerifyGetKey {
  if (oauth.getKey) return oauth.getKey;
  if (oauth.jwks) return createLocalJWKSet(oauth.jwks);
  if (oauth.jwksUrl) return createRemoteJWKSet(new URL(oauth.jwksUrl));
  throw new EngramError(
    "misconfigured",
    "OAuth JWKS is not configured",
    500,
  );
}

/** Verify access token signature + iss/aud/exp/nbf; returns payload. */
export async function verifyOauthAccessToken(
  token: string,
  oauth: OauthConfig,
): Promise<JWTPayload> {
  try {
    const { payload } = await jwtVerify(token, resolveGetKey(oauth), {
      issuer: oauth.issuer,
      audience: oauth.audience,
    });
    return payload;
  } catch (err) {
    throw new EngramError(
      "unauthorized",
      "Invalid or expired OAuth access token",
      401,
      err,
    );
  }
}

/**
 * Resolve OAuth config from environment.
 * Enabled when `AUTH_MODE` allows oauth (`dual` | `oauth`) and
 * `OAUTH_ISSUER` + `OAUTH_JWKS_URL` are set. Audience/resource default to
 * `OAUTH_AUDIENCE` or `MCP_RESOURCE_URL`.
 */
export function resolveOauthConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OauthConfig | null {
  const mode = (env["AUTH_MODE"] ?? "api_key").trim().toLowerCase();
  const allowsOauth = mode === "dual" || mode === "oauth";
  if (!allowsOauth) return null;

  const issuer = env["OAUTH_ISSUER"]?.trim();
  const jwksUrl = env["OAUTH_JWKS_URL"]?.trim();
  if (!issuer || !jwksUrl) return null;

  const resourceUrl =
    env["MCP_RESOURCE_URL"]?.trim() || env["OAUTH_AUDIENCE"]?.trim();
  if (!resourceUrl) return null;

  const audience = env["OAUTH_AUDIENCE"]?.trim() || resourceUrl;

  return {
    issuer,
    jwksUrl,
    audience,
    resourceUrl,
  };
}

/** RFC 9728 OAuth 2.0 Protected Resource Metadata body. */
export function oauthProtectedResourceMetadata(oauth: OauthConfig): {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: string[];
  scopes_supported: string[];
} {
  return {
    resource: oauth.resourceUrl,
    authorization_servers: [oauth.issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["read", "write"],
  };
}

/** WWW-Authenticate value pointing at protected-resource metadata. */
export function wwwAuthenticateResourceMetadata(
  origin: string,
): string {
  const base = origin.replace(/\/$/, "");
  return `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`;
}
