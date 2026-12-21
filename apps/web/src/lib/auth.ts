import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { provisionEngramTenant } from "@engram/core";
import { getAuthPool } from "./db";

function baseURL(): string {
  return (
    process.env["BETTER_AUTH_URL"]?.trim() ||
    process.env["NEXT_PUBLIC_APP_URL"]?.trim() ||
    "http://localhost:3000"
  );
}

function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s.length > 0 ? s : "workspace";
}

async function ensureTenantForUser(user: {
  id: string;
  email: string;
  name: string;
}): Promise<{ orgId: string }> {
  const pool = getAuthPool();
  const existing = await pool.query<{
    organization_id: string;
  }>(
    `
    SELECT m."organizationId" AS organization_id
    FROM member m
    WHERE m."userId" = $1
    ORDER BY m."createdAt" ASC
    LIMIT 1
    `,
    [user.id],
  );
  if (existing.rows[0]?.organization_id) {
    const orgId = existing.rows[0].organization_id;
    await provisionEngramTenant(pool, {
      external_auth_id: user.id,
      email: user.email,
      external_org_id: orgId,
      workspace_slug: slugify(`${slugify(user.name)}-${orgId.slice(0, 8)}`),
      workspace_name: user.name || user.email,
    });
    return { orgId };
  }

  const orgId = crypto.randomUUID();
  const orgSlug = slugify(`${slugify(user.email.split("@")[0] ?? "ws")}-${orgId.slice(0, 8)}`);
  const orgName = `${user.name || user.email}'s workspace`;
  const now = new Date();

  await pool.query(
    `
    INSERT INTO organization (id, name, slug, "createdAt")
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (id) DO NOTHING
    `,
    [orgId, orgName, orgSlug, now],
  );
  await pool.query(
    `
    INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
    VALUES ($1, $2, $3, 'owner', $4)
    ON CONFLICT (id) DO NOTHING
    `,
    [crypto.randomUUID(), orgId, user.id, now],
  );

  await provisionEngramTenant(pool, {
    external_auth_id: user.id,
    email: user.email,
    external_org_id: orgId,
    workspace_slug: orgSlug,
    workspace_name: orgName,
  });

  return { orgId };
}

function authSecret(): string {
  const secret = process.env["BETTER_AUTH_SECRET"]?.trim();
  if (secret) return secret;
  if (process.env["NODE_ENV"] === "production") {
    throw new Error("BETTER_AUTH_SECRET is required in production");
  }
  return "dev-only-better-auth-secret-change-me";
}

export const auth = betterAuth({
  baseURL: baseURL(),
  secret: authSecret(),
  database: getAuthPool(),
  emailAndPassword: {
    enabled: true,
  },
  plugins: [
    organization({
      allowUserToCreateOrganization: true,
    }),
    jwt({
      jwt: {
        definePayload: async ({ user, session }) => {
          const orgId =
            (session as { activeOrganizationId?: string | null })
              .activeOrganizationId ?? null;
          return {
            sub: user.id,
            email: user.email,
            org_id: orgId,
            scope: "read write",
          };
        },
      },
    }),
  ],
  databaseHooks: {
    user: {
      create: {
        after: async (user) => {
          const { orgId } = await ensureTenantForUser({
            id: user.id,
            email: user.email,
            name: user.name,
          });
          // Best-effort: activate org on any existing sessions.
          await getAuthPool().query(
            `
            UPDATE session
            SET "activeOrganizationId" = $2
            WHERE "userId" = $1
              AND ("activeOrganizationId" IS NULL OR "activeOrganizationId" = '')
            `,
            [user.id, orgId],
          );
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          const pool = getAuthPool();
          const member = await pool.query<{ organization_id: string }>(
            `
            SELECT "organizationId" AS organization_id
            FROM member
            WHERE "userId" = $1
            ORDER BY "createdAt" ASC
            LIMIT 1
            `,
            [session.userId],
          );
          const orgId = member.rows[0]?.organization_id;
          if (!orgId) return { data: session };
          return {
            data: {
              ...session,
              activeOrganizationId: session.activeOrganizationId ?? orgId,
            },
          };
        },
      },
    },
  },
});
