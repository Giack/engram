import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "./middleware";

function request(
  path: string,
  opts?: { cookie?: string; search?: string },
): NextRequest {
  const url = new URL(`http://localhost:3000${path}${opts?.search ?? ""}`);
  const headers = new Headers();
  if (opts?.cookie) headers.set("cookie", opts.cookie);
  return new NextRequest(url, { headers });
}

describe("web middleware public OAuth paths", () => {
  it("allows /.well-known/oauth-authorization-server without a session", () => {
    const res = middleware(
      request("/.well-known/oauth-authorization-server"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("allows path-aware AS metadata without a session", () => {
    const res = middleware(
      request("/.well-known/oauth-authorization-server/api/auth"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("allows /api/auth OAuth endpoints without a session", () => {
    const res = middleware(request("/api/auth/oauth2/authorize"));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("allows /api/billing/webhook without a session", () => {
    const res = middleware(request("/api/billing/webhook"));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("allows /sign-in without a session", () => {
    const res = middleware(request("/sign-in"));
    expect(res.status).toBe(200);
  });

  it("redirects protected pages to /sign-in with next=", () => {
    const res = middleware(request("/dashboard"));
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/sign-in");
    expect(loc.searchParams.get("next")).toBe("/dashboard");
  });

  it("preserves query string in next when redirecting to sign-in", () => {
    const res = middleware(
      request("/dashboard", { search: "?tab=usage" }),
    );
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/sign-in");
    expect(loc.searchParams.get("next")).toBe("/dashboard?tab=usage");
  });

  it("keeps signed OAuth query on /sign-in when consent lacks a session", () => {
    const res = middleware(
      request("/consent", {
        search: "?client_id=abc&scope=read%20write&sig=deadbeef&ba_param=client_id",
      }),
    );
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/sign-in");
    expect(loc.searchParams.get("sig")).toBe("deadbeef");
    expect(loc.searchParams.get("client_id")).toBe("abc");
    expect(loc.searchParams.get("next")).toBeNull();
  });

  it("allows authenticated access to /consent", () => {
    const res = middleware(
      request("/consent", {
        cookie: "better-auth.session_token=sess.sig",
        search: "?client_id=abc",
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });
});
