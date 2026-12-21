import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import pg, { type Pool } from "pg";
import { contentHash, sha256Hex } from "@engram/core";

export const ADMIN_URL =
  process.env["DATABASE_URL"] ??
  "postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test";

export const APP_URL =
  process.env["DATABASE_APP_URL"] ??
  "postgres://engram_app:engram_app_dev@127.0.0.1:5432/engram_test";

export function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export function mintApiKeyRaw(prefix = "eng"): string {
  return `${prefix}_${randomBytes(24).toString("base64url")}`;
}

export async function resetAndMigrate(): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    // Wipe public schema for deterministic tests
    await admin.query(`
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      GRANT ALL ON SCHEMA public TO public;
      GRANT ALL ON SCHEMA public TO engram_admin;
      GRANT USAGE ON SCHEMA public TO engram_app;
    `);

    const migrationsDir = join(process.cwd(), "supabase/migrations");
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      const sql = readFileSync(join(migrationsDir, file), "utf8");
      await admin.query(sql);
    }

    // Ensure grants after migration
    await admin.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO engram_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO engram_app;
    `);

    // Prove app role is non-superuser / no bypassrls
    const { rows } = await admin.query(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'engram_app'`,
    );
    if (!rows[0] || rows[0].rolsuper || rows[0].rolbypassrls) {
      throw new Error("engram_app must be NOSUPERUSER and NOBYPASSRLS");
    }
  } finally {
    await admin.end();
  }
}

export function createAppPool(): Pool {
  return new pg.Pool({ connectionString: APP_URL, max: 20 });
}

export function createAdminPool(): Pool {
  return new pg.Pool({ connectionString: ADMIN_URL, max: 5 });
}

export interface SeedResult {
  userPersonal: { id: string; email: string };
  userCompany: { id: string; email: string };
  wsPersonal: { id: string; slug: string };
  wsCompany: { id: string; slug: string };
  projectPersonal: { id: string; slug: string };
  projectCompany: { id: string; slug: string };
  /** Raw secrets — only for tests; never logged in app code paths. */
  keys: {
    personalReadWrite: string;
    companyReadWriteNoUserWrite: string;
    companyRevoked: string;
    personalWithUserWrite: string;
  };
}

/** Seed two workspaces, projects, and API keys via admin (bypasses RLS). */
export async function seedFixtures(admin: Pool): Promise<SeedResult> {
  const personalKey = mintApiKeyRaw("eng_pers");
  const companyKey = mintApiKeyRaw("eng_co");
  const revokedKey = mintApiKeyRaw("eng_rev");
  const personalUserWriteKey = mintApiKeyRaw("eng_puw");

  const u1 = await admin.query(
    `INSERT INTO users (email) VALUES ('personal@example.com') RETURNING id, email`,
  );
  const u2 = await admin.query(
    `INSERT INTO users (email) VALUES ('company@example.com') RETURNING id, email`,
  );

  const ws1 = await admin.query(
    `INSERT INTO workspaces (slug, name, plan, allow_personal_lessons_overlay)
     VALUES ('ws_personal', 'Personal', 'pro', true)
     RETURNING id, slug`,
  );
  const ws2 = await admin.query(
    `INSERT INTO workspaces (slug, name, plan, allow_personal_lessons_overlay)
     VALUES ('ws_company', 'Company', 'team', true)
     RETURNING id, slug`,
  );

  // Second company workspace variant used mid-test for overlay=false — start true
  await admin.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES
      ($1, $2, 'owner'),
      ($3, $4, 'owner'),
      ($3, $2, 'member')`,
    [ws1.rows[0].id, u1.rows[0].id, ws2.rows[0].id, u2.rows[0].id],
  );

  const p1 = await admin.query(
    `INSERT INTO projects (workspace_id, slug, name, repo_url)
     VALUES ($1, 'ws_personal', 'Personal Project', 'https://github.com/example/personal')
     RETURNING id, slug`,
    [ws1.rows[0].id],
  );
  const p2 = await admin.query(
    `INSERT INTO projects (workspace_id, slug, name, repo_url)
     VALUES ($1, 'acme-app', 'Acme App', 'https://github.com/acme/app')
     RETURNING id, slug`,
    [ws2.rows[0].id],
  );

  await admin.query(
    `INSERT INTO api_keys (
      workspace_id, user_id, name, key_prefix, key_hash, permissions,
      allow_user_lessons_read, allow_user_lessons_write
    ) VALUES
      ($1, $2, 'personal-rw', 'eng_pers', $3, '{read,write}', true, true),
      ($4, $5, 'company-rw-no-user-write', 'eng_co', $6, '{read,write}', true, false),
      ($4, $5, 'company-revoked', 'eng_rev', $7, '{read,write}', true, false),
      ($1, $2, 'personal-user-write', 'eng_puw', $8, '{read,write}', true, true)`,
    [
      ws1.rows[0].id,
      u1.rows[0].id,
      sha256Hex(personalKey),
      ws2.rows[0].id,
      u2.rows[0].id,
      sha256Hex(companyKey),
      sha256Hex(revokedKey),
      sha256Hex(personalUserWriteKey),
    ],
  );

  await admin.query(`UPDATE api_keys SET revoked_at = now() WHERE key_prefix = 'eng_rev'`);

  // Seed a personal-workspace memory the company key must not see
  await admin.query(
    `INSERT INTO memories (
      scope, workspace_id, project_id, owner_user_id, logical_key,
      title, content, tags, source_agent, content_hash
    ) VALUES (
      'project', $1, $2, $3, 'status/current',
      'Personal Status', 'secret personal context alpha', '{core}',
      'seed', $4
    )`,
    [
      ws1.rows[0].id,
      p1.rows[0].id,
      u1.rows[0].id,
      contentHash("Personal Status", "secret personal context alpha"),
    ],
  );

  // Company project context
  await admin.query(
    `INSERT INTO memories (
      scope, workspace_id, project_id, owner_user_id, logical_key,
      title, content, tags, source_agent, content_hash
    ) VALUES (
      'project', $1, $2, $3, 'status/current',
      'Company Status', 'company context beta', '{core}',
      'seed', $4
    )`,
    [
      ws2.rows[0].id,
      p2.rows[0].id,
      u2.rows[0].id,
      contentHash("Company Status", "company context beta"),
    ],
  );

  // User lesson owned by company user (for overlay tests)
  await admin.query(
    `INSERT INTO memories (
      scope, workspace_id, project_id, owner_user_id,
      title, content, tags, source_agent, content_hash
    ) VALUES (
      'user', NULL, NULL, $1,
      'Company User Prefer', 'I prefer concise diffs', '{style}',
      'seed', $2
    )`,
    [
      u2.rows[0].id,
      contentHash("Company User Prefer", "I prefer concise diffs"),
    ],
  );

  return {
    userPersonal: { id: u1.rows[0].id, email: u1.rows[0].email },
    userCompany: { id: u2.rows[0].id, email: u2.rows[0].email },
    wsPersonal: { id: ws1.rows[0].id, slug: ws1.rows[0].slug },
    wsCompany: { id: ws2.rows[0].id, slug: ws2.rows[0].slug },
    projectPersonal: { id: p1.rows[0].id, slug: p1.rows[0].slug },
    projectCompany: { id: p2.rows[0].id, slug: p2.rows[0].slug },
    keys: {
      personalReadWrite: personalKey,
      companyReadWriteNoUserWrite: companyKey,
      companyRevoked: revokedKey,
      personalWithUserWrite: personalUserWriteKey,
    },
  };
}
