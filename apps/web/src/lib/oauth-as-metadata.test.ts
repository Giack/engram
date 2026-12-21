/**
 * Authorization-server discovery shape for MCP clients (Claude Code, etc.).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { resetAndMigrate } from "../../../../tests/helpers/db.js";

describe("OAuth authorization server metadata", () => {
  beforeAll(async () => {
    process.env["DATABASE_URL"] ??=
      "postgresql://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test";
    process.env["DATABASE_APP_URL"] ??=
      "postgresql://engram_app:engram_app_dev@127.0.0.1:5432/engram_test";
    process.env["BETTER_AUTH_SECRET"] ??=
      "test-only-better-auth-secret-32chars!!";
    process.env["BETTER_AUTH_URL"] ??= "http://localhost:3000";
    process.env["OAUTH_ISSUER"] ??= "http://localhost:3000";
    process.env["MCP_RESOURCE_URL"] ??= "http://localhost:8787/mcp";
    await resetAndMigrate();
  }, 60_000);

  it("exposes RFC 8414 metadata with PKCE + DCR + Engram scopes", async () => {
    const { oauthProviderAuthServerMetadata } = await import(
      "@better-auth/oauth-provider"
    );
    const { auth, mcpResourceUrl, oauthIssuer } = await import("./auth.js");

    const GET = oauthProviderAuthServerMetadata(auth);
    const res = await GET(
      new Request("http://localhost:3000/.well-known/oauth-authorization-server"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    expect(body.issuer).toBe(oauthIssuer());
    expect(body.authorization_endpoint).toBe(
      "http://localhost:3000/api/auth/oauth2/authorize",
    );
    expect(body.token_endpoint).toBe(
      "http://localhost:3000/api/auth/oauth2/token",
    );
    expect(body.registration_endpoint).toBe(
      "http://localhost:3000/api/auth/oauth2/register",
    );
    expect(body.jwks_uri).toBe("http://localhost:3000/api/auth/jwks");
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(body.response_types_supported).toEqual(["code"]);
    expect(body.grant_types_supported).toEqual(
      expect.arrayContaining([
        "authorization_code",
        "refresh_token",
      ]),
    );

    const scopes = body.scopes_supported as string[];
    expect(scopes).toEqual(expect.arrayContaining(["read", "write", "openid"]));

    // MCP resource is what issued JWT access tokens bind as aud.
    expect(mcpResourceUrl()).toBe("http://localhost:8787/mcp");
  });
});
