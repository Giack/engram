/**
 * End-to-end claim shape: JWTs minted like Better Auth OAuth access tokens
 * (JWKS-signed, iss=OAUTH_ISSUER, aud=MCP_RESOURCE_URL, org_id, scope)
 * must verify via packages/core verifyOauthAccessToken.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JSONWebKeySet,
} from "jose";
import {
  EngramError,
  verifyOauthAccessToken,
  type OauthConfig,
} from "@engram/core";

const ISSUER = "http://localhost:3000";
const RESOURCE = "http://localhost:8787/mcp";
const ORG = "org_active_1";
const SUB = "user_ba_1";

describe("web OAuth JWT ↔ core oauth verification bridge", () => {
  let privateKey: CryptoKey;
  let oauth: OauthConfig;

  beforeAll(async () => {
    const pair = await generateKeyPair("EdDSA");
    privateKey = pair.privateKey;
    const pub = await exportJWK(pair.publicKey);
    pub.kid = "engram-test-ed25519";
    pub.alg = "EdDSA";
    pub.crv = "Ed25519";
    pub.use = "sig";
    const jwks: JSONWebKeySet = { keys: [pub] };
    oauth = {
      issuer: ISSUER,
      audience: RESOURCE,
      resourceUrl: RESOURCE,
      jwks,
    };
  });

  afterAll(() => {
    // no-op; keeps suite symmetric with dual-auth tests
  });

  async function mint(claims: {
    aud?: string | string[];
    iss?: string;
    org_id?: string;
    scope?: string;
  } = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      client_id: "mcp-client",
      azp: "mcp-client",
      scope: claims.scope ?? "openid offline_access read write",
      org_id: claims.org_id ?? ORG,
      // Better Auth also emits reference_id for consent org; Engram reads org_id.
      reference_id: claims.org_id ?? ORG,
    })
      .setProtectedHeader({
        alg: "EdDSA",
        typ: "at+jwt",
        kid: "engram-test-ed25519",
      })
      .setIssuer(claims.iss ?? ISSUER)
      .setAudience(claims.aud ?? RESOURCE)
      .setSubject(SUB)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);
  }

  it("accepts a Better Auth–shaped access token", async () => {
    const token = await mint();
    const payload = await verifyOauthAccessToken(token, oauth);
    expect(payload.sub).toBe(SUB);
    expect(payload.iss).toBe(ISSUER);
    expect(payload.aud).toBe(RESOURCE);
    expect(payload["org_id"]).toBe(ORG);
    expect(payload.scope).toContain("read");
    expect(payload.scope).toContain("write");
  });

  it("accepts aud arrays that include MCP_RESOURCE_URL (openid + resource)", async () => {
    const token = await mint({
      aud: [RESOURCE, `${ISSUER}/api/auth/oauth2/userinfo`],
    });
    const payload = await verifyOauthAccessToken(token, oauth);
    expect(payload.aud).toEqual(
      expect.arrayContaining([RESOURCE]),
    );
  });

  it("rejects wrong audience", async () => {
    const token = await mint({ aud: "http://localhost:3000" });
    await expect(verifyOauthAccessToken(token, oauth)).rejects.toBeInstanceOf(
      EngramError,
    );
  });

  it("rejects wrong issuer", async () => {
    const token = await mint({ iss: "http://evil.example" });
    await expect(verifyOauthAccessToken(token, oauth)).rejects.toBeInstanceOf(
      EngramError,
    );
  });
});
