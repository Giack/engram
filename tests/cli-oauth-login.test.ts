import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  deleteOAuthCredential,
  loadCredentialsStore,
  resolveRemoteAuth,
  runLogin,
  runLogout,
  runWhoami,
  saveOAuthCredential,
} from "@engram-team/cli";

const tempDirs: string[] = [];

function makeTempCredsPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `engram-oauth-${name}-`));
  tempDirs.push(dir);
  return join(dir, "credentials.json");
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CLI OAuth credentials store & login flow", () => {
  it("persists credentials with 0600 permissions, respects precedence, and deletes cleanly", async () => {
    const credsPath = makeTempCredsPath("store");

    saveOAuthCredential(
      {
        mcp_url: "https://engram.example.com",
        issuer: "https://auth.example.com",
        token_endpoint: "https://auth.example.com/oauth2/token",
        client_id: "cli-123",
        access_token: "jwt-initial",
        refresh_token: "rt-1",
        expires_at: Date.now() + 3600_000,
        updated_at: new Date().toISOString(),
      },
      credsPath,
    );

    const mode = statSync(credsPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const store = loadCredentialsStore(credsPath);
    expect(store.default_url).toBe("https://engram.example.com/mcp");
    expect(store.endpoints["https://engram.example.com/mcp"]?.client_id).toBe(
      "cli-123",
    );

    // Explicit API key takes precedence over stored OAuth
    const fromKey = await resolveRemoteAuth({
      url: "https://engram.example.com/mcp",
      apiKey: "sk_override_key",
      credentialsPath: credsPath,
    });
    expect(fromKey).toEqual({
      url: "https://engram.example.com/mcp",
      token: "sk_override_key",
      source: "api_key",
    });

    // Without API key, resolves stored OAuth token
    const fromOAuth = await resolveRemoteAuth({
      url: "https://engram.example.com",
      credentialsPath: credsPath,
    });
    expect(fromOAuth).toEqual({
      url: "https://engram.example.com/mcp",
      token: "jwt-initial",
      source: "oauth",
    });

    const del = deleteOAuthCredential({
      url: "https://engram.example.com/mcp",
      filePath: credsPath,
    });
    expect(del.removed).toEqual(["https://engram.example.com/mcp"]);
    expect(del.remaining).toBe(0);
  });

  it("auto-refreshes expiring OAuth tokens and persists rotated refresh token", async () => {
    const credsPath = makeTempCredsPath("refresh");

    saveOAuthCredential(
      {
        mcp_url: "https://engram.example.com/mcp",
        issuer: "https://auth.example.com",
        token_endpoint: "https://auth.example.com/oauth2/token",
        client_id: "cli-refresh",
        access_token: "jwt-stale",
        refresh_token: "rt-old",
        expires_at: Date.now() + 10_000, // inside 60s refresh window
        updated_at: new Date().toISOString(),
      },
      credsPath,
    );

    let refreshBody = "";
    const fakeFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/oauth2/token")) {
        refreshBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            access_token: "jwt-fresh",
            refresh_token: "rt-new",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    };

    const resolved = await resolveRemoteAuth({
      url: "https://engram.example.com/mcp",
      credentialsPath: credsPath,
      fetchImpl: fakeFetch,
    });
    expect(resolved?.source).toBe("oauth");
    expect(resolved?.token).toBe("jwt-fresh");
    expect(refreshBody).toContain("grant_type=refresh_token");
    expect(refreshBody).toContain("refresh_token=rt-old");

    const updated =
      loadCredentialsStore(credsPath).endpoints["https://engram.example.com/mcp"];
    expect(updated?.access_token).toBe("jwt-fresh");
    expect(updated?.refresh_token).toBe("rt-new");
  });

  it("completes full runLogin PKCE S256 loopback flow, whoami, and logout", async () => {
    const credsPath = makeTempCredsPath("flow");
    const mcpOrigin = "https://mcp.engram.test";
    const asOrigin = "https://auth.engram.test";
    let capturedAuthz: URL | null = null;
    let tokenGrantBody = "";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === `${mcpOrigin}/.well-known/oauth-protected-resource`) {
        return new Response(
          JSON.stringify({
            resource: `${mcpOrigin}/mcp`,
            authorization_servers: [asOrigin],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `${asOrigin}/.well-known/oauth-authorization-server`) {
        return new Response(
          JSON.stringify({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/oauth2/authorize`,
            token_endpoint: `${asOrigin}/oauth2/token`,
            registration_endpoint: `${asOrigin}/oauth2/register`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `${asOrigin}/oauth2/register`) {
        return new Response(JSON.stringify({ client_id: "dcr-cli-01" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === `${asOrigin}/oauth2/token`) {
        tokenGrantBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            access_token: "header.payload.sig",
            refresh_token: "rt-flow-1",
            expires_in: 7200,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `${mcpOrigin}/mcp`) {
        const auth = new Headers(init?.headers).get("authorization");
        expect(auth).toBe("Bearer header.payload.sig");
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                projects: [{ slug: "engram" }, { slug: "engram-cloud" }],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL in mock fetch: ${url}`);
    };

    const res = await runLogin({
      url: `${mcpOrigin}/mcp`,
      credentialsPath: credsPath,
      fetchImpl: fakeFetch,
      noOpen: true,
      timeoutMs: 10_000,
      onAuthorizeUrl: (authorizeUrl) => {
        capturedAuthz = new URL(authorizeUrl);
        const redirectUri = capturedAuthz.searchParams.get("redirect_uri")!;
        const state = capturedAuthz.searchParams.get("state")!;
        // Simulate browser redirect back to loopback server
        void fetch(`${redirectUri}?code=test-auth-code&state=${state}`);
      },
    });

    expect(res.mcpUrl).toBe(`${mcpOrigin}/mcp`);
    expect(res.issuer).toBe(asOrigin);
    expect(res.projectCount).toBe(2);
    expect(capturedAuthz).not.toBeNull();
    expect(capturedAuthz!.searchParams.get("code_challenge_method")).toBe("S256");
    expect(tokenGrantBody).toContain("code=test-auth-code");
    expect(tokenGrantBody).toContain("code_verifier=");

    const who = await runWhoami({
      url: `${mcpOrigin}/mcp`,
      credentialsPath: credsPath,
      fetchImpl: fakeFetch,
    });
    expect(who.authenticated).toBe(true);
    expect(who.source).toBe("oauth");
    expect(who.projectCount).toBe(2);

    const out = runLogout({ all: true, credentialsPath: credsPath });
    expect(out.removed).toEqual([`${mcpOrigin}/mcp`]);
    expect(out.remaining).toBe(0);
  });
});
