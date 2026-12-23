import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JSONWebKeySet,
} from "jose";
import type { Pool } from "pg";
import {
  EngramError,
  authenticateBearer,
  authContextFromExternalIds,
  listApiKeys,
  listMemories,
  memoryOps,
  mintApiKey,
  projectSetArchived,
  removeWorkspaceMembership,
  revokeApiKey,
  syncWorkspaceMembership,
  updateWorkspace,
  type OauthConfig,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
} from "./helpers/db.js";

describe("team workspaces (sharing, RBAC, overlay toggle, membership sync)", () => {
  let adminPool: Pool;
  let appPool: Pool;
  let privateKey: CryptoKey;
  let oauthConfig: OauthConfig;

  const ISSUER = "https://auth.engram.test";
  const RESOURCE = "https://mcp.engram.test/mcp";

  const TEAM_ORG = "org_team_alpha";
  const OTHER_ORG = "org_other_beta";

  const OWNER_EXT = "ba_owner_1";
  const ADMIN_EXT = "ba_admin_1";
  const MEMBER_EXT = "ba_member_1";

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();

    const pair = await generateKeyPair("EdDSA");
    privateKey = pair.privateKey;
    const pub = await exportJWK(pair.publicKey);
    pub.kid = "team-test-key";
    pub.alg = "EdDSA";
    pub.crv = "Ed25519";
    pub.use = "sig";
    const jwks: JSONWebKeySet = { keys: [pub] };
    oauthConfig = {
      issuer: ISSUER,
      audience: RESOURCE,
      resourceUrl: RESOURCE,
      jwks,
    };

    // Provision owner, admin, member in TEAM_ORG
    await syncWorkspaceMembership(adminPool, {
      external_auth_id: OWNER_EXT,
      email: "owner@team.test",
      external_org_id: TEAM_ORG,
      workspace_slug: "team-alpha",
      workspace_name: "Team Alpha",
      role: "owner",
    });
    await syncWorkspaceMembership(adminPool, {
      external_auth_id: ADMIN_EXT,
      email: "admin@team.test",
      external_org_id: TEAM_ORG,
      workspace_slug: "team-alpha",
      workspace_name: "Team Alpha",
      role: "admin",
    });
    await syncWorkspaceMembership(adminPool, {
      external_auth_id: MEMBER_EXT,
      email: "member@team.test",
      external_org_id: TEAM_ORG,
      workspace_slug: "team-alpha",
      workspace_name: "Team Alpha",
      role: "member",
    });

    // Also add member as owner of OTHER_ORG (multi-workspace switching)
    await syncWorkspaceMembership(adminPool, {
      external_auth_id: MEMBER_EXT,
      email: "member@team.test",
      external_org_id: OTHER_ORG,
      workspace_slug: "other-beta",
      workspace_name: "Other Beta",
      role: "owner",
    });

    const ownerAuth = await authContextFromExternalIds(
      appPool,
      OWNER_EXT,
      TEAM_ORG,
    );
    const memberAuth = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      TEAM_ORG,
    );

    await memoryOps.projectUpsert(appPool, ownerAuth, {
      slug: "shared-api",
      name: "Shared API",
    });
    await memoryOps.upsertContext(appPool, ownerAuth, {
      project_slug: "shared-api",
      key: "status/current",
      title: "Shared Status",
      content: "Team Alpha API is healthy on v2.",
      tags: ["core"],
      source_agent: "test",
    });
    await memoryOps.saveLesson(appPool, ownerAuth, {
      scope: "workspace",
      title: "Shared Team Convention",
      content: "Always run migrations before restarting workers.",
      tags: ["ops"],
      source_agent: "test",
    });
    await memoryOps.saveLesson(appPool, ownerAuth, {
      scope: "user",
      title: "Owner Private Note",
      content: "Owner prefers terse review comments.",
      tags: ["private"],
      source_agent: "test",
    });
    await memoryOps.saveLesson(appPool, memberAuth, {
      scope: "user",
      title: "Member Private Note",
      content: "Member prefers dark editor themes.",
      tags: ["private"],
      source_agent: "test",
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  async function mintOauthJwt(sub: string, orgId: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      org_id: orgId,
      scope: "openid read write",
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: "team-test-key" })
      .setIssuer(ISSUER)
      .setAudience(RESOURCE)
      .setSubject(sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);
  }

  it("shares project and workspace memories while keeping user lessons strictly private", async () => {
    const ownerAuth = await authContextFromExternalIds(
      appPool,
      OWNER_EXT,
      TEAM_ORG,
    );
    const memberAuth = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      TEAM_ORG,
    );

    const ownerList = await listMemories(appPool, ownerAuth, {
      scopes: ["project", "workspace", "user"],
    });
    const memberList = await listMemories(appPool, memberAuth, {
      scopes: ["project", "workspace", "user"],
    });

    const ownerTitles = ownerList.memories.map((m) => m.title);
    const memberTitles = memberList.memories.map((m) => m.title);

    expect(ownerTitles).toContain("Shared Status");
    expect(ownerTitles).toContain("Shared Team Convention");
    expect(ownerTitles).toContain("Owner Private Note");
    expect(ownerTitles).not.toContain("Member Private Note");

    expect(memberTitles).toContain("Shared Status");
    expect(memberTitles).toContain("Shared Team Convention");
    expect(memberTitles).toContain("Member Private Note");
    expect(memberTitles).not.toContain("Owner Private Note");

    const memberSearch = await memoryOps.search(appPool, memberAuth, {
      query: "Owner Private terse",
      scopes: ["project", "workspace", "user"],
    });
    expect(
      memberSearch.hits.map((r) => r.title),
    ).not.toContain("Owner Private Note");

    const memberBrief = await memoryOps.getBrief(appPool, memberAuth, {
      project_slug: "shared-api",
      task_hint: "private",
      format: "json",
      detail: "full",
      include_personal_lessons: true,
    });
    const briefText = JSON.stringify(memberBrief);
    expect(briefText).toContain("Shared Status");
    expect(briefText).toContain("Member Private Note");
    expect(briefText).not.toContain("Owner Private Note");
  });

  it("resolves distinct workspaceId and role across multiple workspaces", async () => {
    const asMember = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      TEAM_ORG,
    );
    const asOwner = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      OTHER_ORG,
    );

    expect(asMember.workspaceId).not.toBe(asOwner.workspaceId);
    expect(asMember.role).toBe("member");
    expect(asOwner.role).toBe("owner");
    expect(asMember.workspaceSlug).toBe("team-alpha");
    expect(asOwner.workspaceSlug).toBe("other-beta");
  });

  it("enforces RBAC for projectSetArchived", async () => {
    const ownerAuth = await authContextFromExternalIds(
      appPool,
      OWNER_EXT,
      TEAM_ORG,
    );
    const adminAuth = await authContextFromExternalIds(
      appPool,
      ADMIN_EXT,
      TEAM_ORG,
    );
    const memberAuth = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      TEAM_ORG,
    );

    await expect(
      projectSetArchived(appPool, memberAuth, {
        slug: "shared-api",
        archived: true,
      }),
    ).rejects.toMatchObject({ status: 403 });

    const archived = await projectSetArchived(appPool, adminAuth, {
      slug: "shared-api",
      archived: true,
    });
    expect(archived.project.archived_at).toBeInstanceOf(Date);

    const restored = await projectSetArchived(appPool, ownerAuth, {
      slug: "shared-api",
      archived: false,
    });
    expect(restored.project.archived_at).toBeNull();
  });

  it("enforces RBAC for allow_personal_lessons_overlay and hides user lessons when disabled", async () => {
    const ownerAuth = await authContextFromExternalIds(
      appPool,
      OWNER_EXT,
      TEAM_ORG,
    );
    const adminAuth = await authContextFromExternalIds(
      appPool,
      ADMIN_EXT,
      TEAM_ORG,
    );
    const memberAuth = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      TEAM_ORG,
    );

    const memberKey = await mintApiKey(appPool, memberAuth, {
      name: "member-overlay-check",
      permissions: ["read", "write"],
      allow_user_lessons_read: true,
      allow_user_lessons_write: true,
    });

    await expect(
      updateWorkspace(appPool, memberAuth, {
        allow_personal_lessons_overlay: false,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Admin disables overlay
    const disabled = await updateWorkspace(appPool, adminAuth, {
      allow_personal_lessons_overlay: false,
    });
    expect(disabled.workspace.allow_personal_lessons_overlay).toBe(false);

    // Dashboard auth hides user lessons
    const freshMemberAuth = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      TEAM_ORG,
    );
    expect(freshMemberAuth.allowUserLessonsRead).toBe(false);
    const dashMemories = await listMemories(appPool, freshMemberAuth, {
      scopes: ["project", "workspace", "user"],
    });
    expect(dashMemories.memories.map((m) => m.title)).not.toContain(
      "Member Private Note",
    );

    // API key auth hides user lessons
    const keyAuth = await authenticateBearer(
      appPool,
      `Bearer ${memberKey.secret}`,
    );
    expect(keyAuth.allowUserLessonsRead).toBe(false);
    const keyMemories = await listMemories(appPool, keyAuth, {
      scopes: ["project", "workspace", "user"],
    });
    expect(keyMemories.memories.map((m) => m.title)).not.toContain(
      "Member Private Note",
    );

    // OAuth JWT auth hides user lessons
    const jwt = await mintOauthJwt(MEMBER_EXT, TEAM_ORG);
    const jwtAuth = await authenticateBearer(appPool, `Bearer ${jwt}`, {
      oauth: oauthConfig,
    });
    expect(jwtAuth.allowUserLessonsRead).toBe(false);
    expect(jwtAuth.role).toBe("member");
    const jwtMemories = await listMemories(appPool, jwtAuth, {
      scopes: ["project", "workspace", "user"],
    });
    expect(jwtMemories.memories.map((m) => m.title)).not.toContain(
      "Member Private Note",
    );

    // Owner re-enables overlay
    const enabled = await updateWorkspace(appPool, ownerAuth, {
      allow_personal_lessons_overlay: true,
    });
    expect(enabled.workspace.allow_personal_lessons_overlay).toBe(true);
    const restoredMemberAuth = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      TEAM_ORG,
    );
    expect(restoredMemberAuth.allowUserLessonsRead).toBe(true);
  });

  it("enforces RBAC for listApiKeys and revokeApiKey", async () => {
    const ownerAuth = await authContextFromExternalIds(
      appPool,
      OWNER_EXT,
      TEAM_ORG,
    );
    const adminAuth = await authContextFromExternalIds(
      appPool,
      ADMIN_EXT,
      TEAM_ORG,
    );
    const memberAuth = await authContextFromExternalIds(
      appPool,
      MEMBER_EXT,
      TEAM_ORG,
    );

    const ownerKey = await mintApiKey(appPool, ownerAuth, {
      name: "owner-key",
      permissions: ["read", "write"],
    });
    const memberKey = await mintApiKey(appPool, memberAuth, {
      name: "member-own-key",
      permissions: ["read", "write"],
    });

    expect(ownerKey.api_key.owner_email).toBe("owner@team.test");
    expect(memberKey.api_key.owner_email).toBe("member@team.test");

    // Member sees only own keys
    const memberList = await listApiKeys(appPool, memberAuth);
    expect(memberList.api_keys.every((k) => k.user_id === memberAuth.userId)).toBe(
      true,
    );
    expect(memberList.api_keys.map((k) => k.id)).not.toContain(
      ownerKey.api_key.id,
    );

    // Owner and admin see all workspace keys with owner_email
    const ownerList = await listApiKeys(appPool, ownerAuth);
    expect(ownerList.api_keys.map((k) => k.id)).toEqual(
      expect.arrayContaining([ownerKey.api_key.id, memberKey.api_key.id]),
    );
    const adminList = await listApiKeys(appPool, adminAuth);
    expect(adminList.api_keys.map((k) => k.id)).toEqual(
      expect.arrayContaining([ownerKey.api_key.id, memberKey.api_key.id]),
    );

    // Member cannot revoke owner's key
    await expect(
      revokeApiKey(appPool, memberAuth, { api_key_id: ownerKey.api_key.id }),
    ).rejects.toMatchObject({ status: 403 });

    // Member can revoke own key
    const revokedOwn = await revokeApiKey(appPool, memberAuth, {
      api_key_id: memberKey.api_key.id,
    });
    expect(revokedOwn.api_key.revoked_at).toBeInstanceOf(Date);

    // Admin can revoke owner's key
    const revokedOther = await revokeApiKey(appPool, adminAuth, {
      api_key_id: ownerKey.api_key.id,
    });
    expect(revokedOther.api_key.revoked_at).toBeInstanceOf(Date);
  });

  it("syncWorkspaceMembership updates roles and removeWorkspaceMembership revokes only target workspace keys", async () => {
    const tempExt = "ba_temp_user";
    await syncWorkspaceMembership(adminPool, {
      external_auth_id: tempExt,
      email: "temp@team.test",
      external_org_id: TEAM_ORG,
      workspace_slug: "team-alpha",
      workspace_name: "Team Alpha",
      role: "member",
    });
    await syncWorkspaceMembership(adminPool, {
      external_auth_id: tempExt,
      email: "temp@team.test",
      external_org_id: OTHER_ORG,
      workspace_slug: "other-beta",
      workspace_name: "Other Beta",
      role: "owner",
    });

    // Promote in TEAM_ORG
    await syncWorkspaceMembership(adminPool, {
      external_auth_id: tempExt,
      email: "temp@team.test",
      external_org_id: TEAM_ORG,
      workspace_slug: "team-alpha",
      workspace_name: "Team Alpha",
      role: "admin",
    });
    const promoted = await authContextFromExternalIds(
      appPool,
      tempExt,
      TEAM_ORG,
    );
    expect(promoted.role).toBe("admin");

    const otherAuth = await authContextFromExternalIds(
      appPool,
      tempExt,
      OTHER_ORG,
    );
    const teamKey = await mintApiKey(appPool, promoted, {
      name: "temp-team-key",
      permissions: ["read", "write"],
    });
    const otherKey = await mintApiKey(appPool, otherAuth, {
      name: "temp-other-key",
      permissions: ["read", "write"],
    });

    // Remove from TEAM_ORG
    const res = await removeWorkspaceMembership(adminPool, {
      external_auth_id: tempExt,
      external_org_id: TEAM_ORG,
      revoke_api_keys: true,
    });
    expect(res.removed).toBe(true);
    expect(res.revokedKeysCount).toBe(1);

    // Removed user loses access and TEAM_ORG key is revoked
    await expect(
      authContextFromExternalIds(appPool, tempExt, TEAM_ORG),
    ).rejects.toBeInstanceOf(EngramError);
    await expect(
      authenticateBearer(appPool, `Bearer ${teamKey.secret}`),
    ).rejects.toMatchObject({ status: 401 });

    // OTHER_ORG membership and key remain intact
    const stillInOther = await authContextFromExternalIds(
      appPool,
      tempExt,
      OTHER_ORG,
    );
    expect(stillInOther.role).toBe("owner");
    const otherKeyAuth = await authenticateBearer(
      appPool,
      `Bearer ${otherKey.secret}`,
    );
    expect(otherKeyAuth.workspaceSlug).toBe("other-beta");
  });
});
