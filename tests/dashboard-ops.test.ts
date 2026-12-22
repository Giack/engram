import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  EngramError,
  authenticateBearer,
  authContextFromExternalIds,
  listApiKeys,
  listMemories,
  mintApiKey,
  projectSetArchived,
  provisionEngramTenant,
  revokeApiKey,
  updateWorkspace,
  getWorkspace,
  memoryOps,
  sha256Hex,
} from "@engram/core";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

describe("dashboard ops (RLS, keys, archive, validation)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);

    await adminPool.query(
      `UPDATE users SET external_auth_id = $2 WHERE id = $1`,
      [seed.userPersonal.id, "ba_user_personal"],
    );
    await adminPool.query(
      `UPDATE workspaces SET external_org_id = $2 WHERE id = $1`,
      [seed.wsPersonal.id, "ba_org_personal"],
    );
    await adminPool.query(
      `UPDATE users SET external_auth_id = $2 WHERE id = $1`,
      [seed.userCompany.id, "ba_user_company"],
    );
    await adminPool.query(
      `UPDATE workspaces SET external_org_id = $2 WHERE id = $1`,
      [seed.wsCompany.id, "ba_org_company"],
    );
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("authContextFromExternalIds maps Better Auth ids to Engram AuthContext", async () => {
    const auth = await authContextFromExternalIds(
      appPool,
      "ba_user_personal",
      "ba_org_personal",
    );
    expect(auth.userId).toBe(seed.userPersonal.id);
    expect(auth.workspaceId).toBe(seed.wsPersonal.id);
    expect(auth.keyPrefix).toBe("session");
  });

  it("listMemories is tenant-isolated via withTenantTx / RLS", async () => {
    const personal = await authContextFromExternalIds(
      appPool,
      "ba_user_personal",
      "ba_org_personal",
    );
    const company = await authContextFromExternalIds(
      appPool,
      "ba_user_company",
      "ba_org_company",
    );

    const personalList = await listMemories(appPool, personal, {
      scopes: ["project", "workspace", "user"],
    });
    const companyList = await listMemories(appPool, company, {
      scopes: ["project", "workspace", "user"],
    });

    const personalTitles = personalList.memories.map((m) => m.title);
    const companyTitles = companyList.memories.map((m) => m.title);

    expect(personalTitles).toContain("Personal Status");
    expect(personalTitles).not.toContain("Company Status");
    expect(companyTitles).toContain("Company Status");
    expect(companyTitles).not.toContain("Personal Status");
  });

  it("listMemories supports single-scope and dual-scope filters without unused SQL params", async () => {
    const company = await authContextFromExternalIds(
      appPool,
      "ba_user_company",
      "ba_org_company",
    );
    const personal = await authContextFromExternalIds(
      appPool,
      "ba_user_personal",
      "ba_org_personal",
    );

    await memoryOps.saveLesson(appPool, company, {
      scope: "workspace",
      title: "Company Team Lesson",
      content: "Use strict TypeScript across packages.",
      tags: ["ts"],
      source_agent: "test",
    });

    const projectOnly = await listMemories(appPool, company, {
      scopes: ["project"],
    });
    expect(projectOnly.memories.map((m) => m.title)).toEqual([
      "Company Status",
    ]);
    expect(projectOnly.memories.every((m) => m.scope === "project")).toBe(true);

    const workspaceOnly = await listMemories(appPool, company, {
      scopes: ["workspace"],
    });
    expect(workspaceOnly.memories.map((m) => m.title)).toEqual([
      "Company Team Lesson",
    ]);
    expect(workspaceOnly.memories.every((m) => m.scope === "workspace")).toBe(
      true,
    );

    const userOnly = await listMemories(appPool, company, {
      scopes: ["user"],
    });
    expect(userOnly.memories.map((m) => m.title)).toEqual([
      "Company User Prefer",
    ]);
    expect(userOnly.memories.every((m) => m.scope === "user")).toBe(true);

    const projectAndWorkspace = await listMemories(appPool, company, {
      scopes: ["project", "workspace"],
    });
    expect(projectAndWorkspace.memories.map((m) => m.title).sort()).toEqual([
      "Company Status",
      "Company Team Lesson",
    ]);

    const workspaceAndUser = await listMemories(appPool, company, {
      scopes: ["workspace", "user"],
    });
    expect(workspaceAndUser.memories.map((m) => m.title).sort()).toEqual([
      "Company Team Lesson",
      "Company User Prefer",
    ]);

    // Personal workspace must not see company workspace or user lessons.
    const personalWorkspaceOnly = await listMemories(appPool, personal, {
      scopes: ["workspace"],
    });
    expect(personalWorkspaceOnly.memories).toEqual([]);
    const personalUserOnly = await listMemories(appPool, personal, {
      scopes: ["user"],
    });
    expect(personalUserOnly.memories).toEqual([]);
  });

  it("mintApiKey + revokeApiKey hash secrets and never re-expose raw key", async () => {
    const auth = await authContextFromExternalIds(
      appPool,
      "ba_user_personal",
      "ba_org_personal",
    );

    const minted = await mintApiKey(appPool, auth, {
      name: "dashboard-test",
      permissions: ["read", "write"],
    });
    expect(minted.secret.startsWith("sk_")).toBe(true);
    expect(minted.api_key.key_prefix).toBe(minted.secret.slice(0, 10));

    const listed = await listApiKeys(appPool, auth);
    const row = listed.api_keys.find((k) => k.id === minted.api_key.id);
    expect(row).toBeTruthy();
    expect(row).not.toHaveProperty("secret");
    expect(row).not.toHaveProperty("key_hash");

    const hash = sha256Hex(minted.secret);
    const db = await adminPool.query<{ key_hash: string }>(
      `SELECT key_hash FROM api_keys WHERE id = $1`,
      [minted.api_key.id],
    );
    expect(db.rows[0]?.key_hash).toBe(hash);

    // Freshly minted key authenticates.
    const viaKey = await authenticateBearer(appPool, `Bearer ${minted.secret}`);
    expect(viaKey.workspaceId).toBe(seed.wsPersonal.id);

    const revoked = await revokeApiKey(appPool, auth, {
      api_key_id: minted.api_key.id,
    });
    expect(revoked.api_key.revoked_at).toBeInstanceOf(Date);

    await expect(
      authenticateBearer(appPool, `Bearer ${minted.secret}`),
    ).rejects.toBeInstanceOf(EngramError);
  });

  it("projectSetArchived soft-archives and restores", async () => {
    const auth = await authContextFromExternalIds(
      appPool,
      "ba_user_personal",
      "ba_org_personal",
    );

    await memoryOps.projectUpsert(appPool, auth, {
      slug: "archive-me",
      name: "Archive Me",
    });

    const archived = await projectSetArchived(appPool, auth, {
      slug: "archive-me",
      archived: true,
    });
    expect(archived.project.archived_at).toBeInstanceOf(Date);

    const activeOnly = await memoryOps.projectList(appPool, auth);
    expect(activeOnly.projects.map((p) => p.slug)).not.toContain("archive-me");

    const withArchived = await memoryOps.projectList(appPool, auth, {
      include_archived: true,
    });
    expect(withArchived.projects.map((p) => p.slug)).toContain("archive-me");

    const restored = await projectSetArchived(appPool, auth, {
      slug: "archive-me",
      archived: false,
    });
    expect(restored.project.archived_at).toBeNull();
  });

  it("updateWorkspace validates embeddings_mode", async () => {
    const auth = await authContextFromExternalIds(
      appPool,
      "ba_user_personal",
      "ba_org_personal",
    );

    await expect(
      updateWorkspace(appPool, auth, { embeddings_mode: "nope" }),
    ).rejects.toThrow();

    const updated = await updateWorkspace(appPool, auth, {
      embeddings_mode: "zero_retention",
    });
    expect(updated.workspace.embeddings_mode).toBe("zero_retention");

    const got = await getWorkspace(appPool, auth);
    expect(got.workspace.embeddings_mode).toBe("zero_retention");
  });

  it("provisionEngramTenant is idempotent on external ids", async () => {
    const first = await provisionEngramTenant(adminPool, {
      external_auth_id: "ba_new_user",
      email: "new@example.com",
      external_org_id: "ba_new_org",
      workspace_slug: "new-ws",
      workspace_name: "New Workspace",
    });
    const second = await provisionEngramTenant(adminPool, {
      external_auth_id: "ba_new_user",
      email: "new@example.com",
      external_org_id: "ba_new_org",
      workspace_slug: "new-ws-other-slug",
      workspace_name: "Ignored",
    });
    expect(second.userId).toBe(first.userId);
    expect(second.workspaceId).toBe(first.workspaceId);
  });

  it("rejects invalid mint / archive payloads at Zod boundary", async () => {
    const auth = await authContextFromExternalIds(
      appPool,
      "ba_user_personal",
      "ba_org_personal",
    );

    await expect(mintApiKey(appPool, auth, { name: "" })).rejects.toThrow();
    await expect(
      projectSetArchived(appPool, auth, {
        slug: "NOT VALID",
        archived: true,
      }),
    ).rejects.toThrow();
  });
});
