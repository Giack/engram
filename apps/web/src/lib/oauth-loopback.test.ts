import { describe, expect, it, vi } from "vitest";
import {
  localhostToIpv4Loopback,
  restoreLoopbackRedirectUri,
  stripLoopbackHttpPort,
  type OauthClientRedirectRecord,
} from "./oauth-loopback";

const AUTH_BASE = "https://engram-web-eight.vercel.app/api/auth/oauth2/authorize";

function authGet(
  redirectUri: string,
  extra?: Record<string, string>,
  headers?: Record<string, string>,
): Request {
  const url = new URL(AUTH_BASE);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", "client_123");
  url.searchParams.set("redirect_uri", redirectUri);
  for (const [k, v] of Object.entries(extra ?? {})) {
    url.searchParams.set(k, v);
  }
  return new Request(url.toString(), { method: "GET", headers });
}

describe("oauth-loopback helpers", () => {
  it("strips port only for http localhost/127.0.0.1 without fragment or userinfo", () => {
    expect(stripLoopbackHttpPort("http://localhost:54747/callback?a=1")).toBe(
      "http://localhost/callback?a=1",
    );
    expect(stripLoopbackHttpPort("http://127.0.0.1:9999/callback")).toBe(
      "http://127.0.0.1/callback",
    );
    expect(stripLoopbackHttpPort("http://127.0.0.1/callback")).toBe(
      "http://127.0.0.1/callback",
    );
    expect(stripLoopbackHttpPort("https://localhost:3000/cb")).toBeNull();
    expect(stripLoopbackHttpPort("http://[::1]:3000/cb")).toBeNull();
    expect(stripLoopbackHttpPort("http://localhost:3000/cb#frag")).toBeNull();
    expect(stripLoopbackHttpPort("http://user:pass@localhost:3000/cb")).toBeNull();
  });

  it("converts http localhost to 127.0.0.1 preserving port, path, and query", () => {
    expect(localhostToIpv4Loopback("http://localhost:54747/callback?x=1")).toBe(
      "http://127.0.0.1:54747/callback?x=1",
    );
    expect(localhostToIpv4Loopback("http://localhost/callback")).toBe(
      "http://127.0.0.1/callback",
    );
    expect(localhostToIpv4Loopback("http://127.0.0.1:54747/callback")).toBeNull();
    expect(localhostToIpv4Loopback("https://localhost/callback")).toBeNull();
    expect(localhostToIpv4Loopback("http://[::1]:54747/callback")).toBeNull();
  });
});

describe("restoreLoopbackRedirectUri", () => {
  const nativeIpv4Only = async (): Promise<OauthClientRedirectRecord> => ({
    applicationType: "native",
    redirectUris: ["http://127.0.0.1:54747/callback"],
  });

  it("restores exact 127.0.0.1 redirect_uri for native client registered only with 127.0.0.1", async () => {
    const req = authGet(
      "http://localhost:54747/callback",
      { state: "s1", scope: "openid read" },
      { cookie: "better-auth.session_token=abc", accept: "text/html" },
    );
    const out = await restoreLoopbackRedirectUri(req, nativeIpv4Only);
    const outUrl = new URL(out.url);
    expect(outUrl.searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1:54747/callback",
    );
    expect(outUrl.searchParams.get("state")).toBe("s1");
    expect(outUrl.searchParams.get("scope")).toBe("openid read");
    expect(out.headers.get("cookie")).toBe("better-auth.session_token=abc");
    expect(out.headers.get("accept")).toBe("text/html");
  });

  it("restores 127.0.0.1 with an ephemeral port (RFC 8252 §8.3)", async () => {
    const req = authGet("http://localhost:9999/callback");
    const out = await restoreLoopbackRedirectUri(req, nativeIpv4Only);
    expect(new URL(out.url).searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1:9999/callback",
    );
  });

  it("restores without port and preserves query string on redirect_uri", async () => {
    const req = authGet("http://localhost/callback?foo=bar");
    const out = await restoreLoopbackRedirectUri(req, async () => ({
      applicationType: "native",
      redirectUris: ["http://127.0.0.1/callback?foo=bar"],
    }));
    expect(new URL(out.url).searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1/callback?foo=bar",
    );
  });

  it("leaves request unchanged when path does not match registered URI", async () => {
    const req = authGet("http://localhost:54747/other");
    const out = await restoreLoopbackRedirectUri(req, nativeIpv4Only);
    expect(out).toBe(req);
  });

  it("leaves request unchanged when client registers localhost (even alongside 127.0.0.1)", async () => {
    const req = authGet("http://localhost:54747/callback");
    const out = await restoreLoopbackRedirectUri(req, async () => ({
      applicationType: "native",
      redirectUris: [
        "http://127.0.0.1:54747/callback",
        "http://localhost:54747/callback",
      ],
    }));
    expect(out).toBe(req);
  });

  it("leaves request unchanged for web clients", async () => {
    const req = authGet("http://localhost:54747/callback");
    const out = await restoreLoopbackRedirectUri(req, async () => ({
      applicationType: "web",
      redirectUris: ["http://127.0.0.1:54747/callback"],
    }));
    expect(out).toBe(req);
  });

  it("skips lookup for non-authorize paths, POST, https, IPv6, fragment, and userinfo", async () => {
    const lookup = vi.fn(nativeIpv4Only);
    const cases = [
      new Request("https://engram-web-eight.vercel.app/api/auth/get-session"),
      new Request(AUTH_BASE + "?client_id=c&redirect_uri=http://localhost:1234/callback", {
        method: "POST",
      }),
      authGet("https://localhost:54747/callback"),
      authGet("http://[::1]:54747/callback"),
      authGet("http://localhost:54747/callback#frag"),
      authGet("http://u:p@localhost:54747/callback"),
    ];
    for (const req of cases) {
      const out = await restoreLoopbackRedirectUri(req, lookup);
      expect(out).toBe(req);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("fails closed when client is missing or lookup throws", async () => {
    const req = authGet("http://localhost:54747/callback");
    expect(await restoreLoopbackRedirectUri(req, async () => null)).toBe(req);
    expect(
      await restoreLoopbackRedirectUri(req, async () => {
        throw new Error("db down");
      }),
    ).toBe(req);
  });
});
