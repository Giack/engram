import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JSONWebKeySet,
} from "jose";
import {
  authenticateBearer,
  EngramError,
  memoryOps,
  type OauthConfig,
} from "@engram/core";
import { createApp } from "../apps/mcp/src/app.js";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

const ISSUER = "https://auth.test.example";
const RESOURCE = "https://mcp.test.example/mcp";
const EXT_USER = "user_ext_1";
const EXT_ORG = "org_ext_1";

async function mintJwt(
  privateKey: CryptoKey,
  claims: {
    sub: string;
    scope: string;
    org_id?: string;
    organization_id?: string;
  },
  overrides: { aud?: string; iss?: string; exp?: number } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { sub, ...payload } = claims;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: "test-key" })
    .setIssuer(overrides.iss ?? ISSUER)
    .setAudience(overrides.aud ?? RESOURCE)
    .setIssuedAt(now)
    .setExpirationTime(overrides.exp ?? now + 3600)
    .setSubject(sub)
    .sign(privateKey);
}

async function rpc(
  app: ReturnType<typeof createApp>,
  token: string | null,
  method: string,
  params?: Record<string, unknown>,
) {
  const res = await app.request("https://mcp.test.example/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

describe("OAuth dual-auth + protected resource metadata", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let privateKey: CryptoKey;
  let jwks: JSONWebKeySet;
  let oauth: OauthConfig;
  let appWithOauth: ReturnType<typeof createApp>;
  let appKeyOnly: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    await adminPool.query(
      `UPDATE users SET external_auth_id = $1 WHERE id = $2`,
      [EXT_USER, seed.userPersonal.id],
    );
    await adminPool.query(
      `UPDATE workspaces SET external_org_id = $1 WHERE id = $2`,
      [EXT_ORG, seed.wsPersonal.id],
    );

    const pair = await generateKeyPair("RS256");
    privateKey = pair.privateKey;
    const pub = await exportJWK(pair.publicKey);
    pub.kid = "test-key";
    pub.alg = "RS256";
    pub.use = "sig";
    jwks = { keys: [pub] };

    oauth = {
      issuer: ISSUER,
      audience: RESOURCE,
      resourceUrl: RESOURCE,
      jwks,
    };

    appWithOauth = createApp({
      pool: appPool,
      skillsRoot: `${process.cwd()}/skills`,
      oauth,
    });
    appKeyOnly = createApp({
      pool: appPool,
      skillsRoot: `${process.cwd()}/skills`,
      oauth: null,
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("GET /.well-known/oauth-protected-resource returns RFC 9728 when enabled", async () => {
    const res = await appWithOauth.request(
      "/.well-known/oauth-protected-resource",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
      scopes_supported: ["read", "write"],
    });

    const aliased = await appWithOauth.request(
      "/.well-known/oauth-protected-resource/mcp",
    );
    expect(aliased.status).toBe(200);
  });

  it("GET /.well-known/oauth-protected-resource is 404 when OAuth disabled", async () => {
    const res = await appKeyOnly.request(
      "/.well-known/oauth-protected-resource",
    );
    expect(res.status).toBe(404);
  });

  it("401 includes WWW-Authenticate resource_metadata when OAuth enabled", async () => {
    const { status, headers } = await rpc(appWithOauth, null, "initialize");
    expect(status).toBe(401);
    expect(headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="https://mcp.test.example/.well-known/oauth-protected-resource"`,
    );
  });

  it("401 has no WWW-Authenticate resource_metadata when OAuth disabled", async () => {
    const { status, headers } = await rpc(appKeyOnly, null, "initialize");
    expect(status).toBe(401);
    expect(headers.get("WWW-Authenticate")).toBeNull();
  });

  it("valid JWT authenticates and enforces tenant isolation like API keys", async () => {
    const token = await mintJwt(privateKey, {
      sub: EXT_USER,
      org_id: EXT_ORG,
      scope: "read write",
    });

    const auth = await authenticateBearer(appPool, `Bearer ${token}`, {
      oauth,
    });
    expect(auth.apiKeyId).toBeNull();
    expect(auth.keyPrefix).toBe("oauth");
    expect(auth.workspaceId).toBe(seed.wsPersonal.id);
    expect(auth.userId).toBe(seed.userPersonal.id);
    expect(auth.permissions).toEqual(["read", "write"]);

    const { projects } = await memoryOps.projectList(appPool, auth);
    expect(projects.map((p) => p.slug)).toEqual(["ws_personal"]);

    // Cross-tenant project must stay invisible under FORCE RLS + withTenantTx.
    expect(projects.some((p) => p.slug === "acme-app")).toBe(false);

    const listed = await rpc(appWithOauth, token, "tools/call", {
      name: "project_list",
      arguments: {},
    });
    expect(listed.status).toBe(200);
    expect(listed.body.result.isError).toBeFalsy();
    const payload = JSON.parse(listed.body.result.content[0].text);
    expect(payload.projects.map((p: { slug: string }) => p.slug)).toEqual([
      "ws_personal",
    ]);
  });

  it("existing sk_/opaque API keys still work with OAuth enabled", async () => {
    const { status, body } = await rpc(
      appWithOauth,
      seed.keys.personalReadWrite,
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.1" },
      },
    );
    expect(status).toBe(200);
    expect(body.result.protocolVersion).toBe("2025-06-18");
  });

  it("rejects wrong aud, wrong iss, expired token", async () => {
    const wrongAud = await mintJwt(
      privateKey,
      { sub: EXT_USER, org_id: EXT_ORG, scope: "read" },
      { aud: "https://other.example/mcp" },
    );
    await expect(
      authenticateBearer(appPool, `Bearer ${wrongAud}`, { oauth }),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    const wrongIss = await mintJwt(
      privateKey,
      { sub: EXT_USER, org_id: EXT_ORG, scope: "read" },
      { iss: "https://evil.example" },
    );
    await expect(
      authenticateBearer(appPool, `Bearer ${wrongIss}`, { oauth }),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    const expired = await mintJwt(
      privateKey,
      { sub: EXT_USER, org_id: EXT_ORG, scope: "read" },
      { exp: Math.floor(Date.now() / 1000) - 60 },
    );
    await expect(
      authenticateBearer(appPool, `Bearer ${expired}`, { oauth }),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("rejects unknown external id with 401", async () => {
    const token = await mintJwt(privateKey, {
      sub: "unknown_user",
      org_id: EXT_ORG,
      scope: "read",
    });
    await expect(
      authenticateBearer(appPool, `Bearer ${token}`, { oauth }),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("rejects non-member workspace with 403", async () => {
    // Link company workspace to an org, but personal user is not a member there
    // wait — personal user IS a member of company. Use a fresh org + user mismatch.
    const lonelyOrg = "org_lonely";
    await adminPool.query(
      `UPDATE workspaces SET external_org_id = $1 WHERE id = $2`,
      [lonelyOrg, seed.wsCompany.id],
    );
    // Ensure personal user is NOT a member of company? They are a member.
    // Remove personal from company membership for this assertion.
    await adminPool.query(
      `DELETE FROM workspace_members
       WHERE workspace_id = $1 AND user_id = $2`,
      [seed.wsCompany.id, seed.userPersonal.id],
    );

    const token = await mintJwt(privateKey, {
      sub: EXT_USER,
      org_id: lonelyOrg,
      scope: "read",
    });

    try {
      await authenticateBearer(appPool, `Bearer ${token}`, { oauth });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EngramError);
      expect((err as EngramError).status).toBe(403);
      expect((err as EngramError).code).toBe("forbidden");
    }

    const { status } = await rpc(appWithOauth, token, "initialize");
    expect(status).toBe(403);

    // Restore company org mapping for isolation of later tests (none expected).
    await adminPool.query(
      `UPDATE workspaces SET external_org_id = NULL WHERE id = $1`,
      [seed.wsCompany.id],
    );
  });
});
