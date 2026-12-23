import { betterAuth, APIError } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import {
  normalizeMemberRole,
  provisionEngramTenant,
  removeWorkspaceMembership,
  syncWorkspaceMembership,
} from "@engram/core";
import { getAuthPool } from "./db";
import { isSignupsAllowed } from "./signup-config";

function baseURL(): string {
  return (
    process.env["BETTER_AUTH_URL"]?.trim() ||
    process.env["NEXT_PUBLIC_APP_URL"]?.trim() ||
    "http://localhost:3000"
  );
}

/** Canonical MCP resource identifier (JWT `aud` / RFC 8707 `resource`). */
export function mcpResourceUrl(): string {
  return (
    process.env["MCP_RESOURCE_URL"]?.trim() ||
    "http://localhost:8787/mcp"
  );
}

/**
 * Authorization-server issuer (`iss`). Prefer an origin without `/api/auth`
 * so RFC 8414 discovery lives at `/.well-known/oauth-authorization-server`.
 */
export function oauthIssuer(): string {
  return (
    process.env["OAUTH_ISSUER"]?.trim() ||
    baseURL().replace(/\/$/, "")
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
    role: string;
    org_slug: string;
    org_name: string;
  }>(
    `
    SELECT
      m."organizationId" AS organization_id,
      m.role AS role,
      o.slug AS org_slug,
      o.name AS org_name
    FROM member m
    JOIN organization o ON o.id = m."organizationId"
    WHERE m."userId" = $1
    ORDER BY m."createdAt" ASC
    LIMIT 1
    `,
    [user.id],
  );
  if (existing.rows[0]?.organization_id) {
    const row = existing.rows[0];
    await syncWorkspaceMembership(pool, {
      external_auth_id: user.id,
      email: user.email,
      external_org_id: row.organization_id,
      workspace_slug: slugify(row.org_slug || row.org_name),
      workspace_name: row.org_name || user.name || user.email,
      role: normalizeMemberRole(row.role),
    });
    return { orgId: row.organization_id };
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

const OAUTH_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "read",
  "write",
] as const;

function createAuth() {
  const allowSignups = isSignupsAllowed();

  return betterAuth({
    baseURL: baseURL(),
    secret: authSecret(),
    database: getAuthPool(),
    emailAndPassword: {
      enabled: true,
      disableSignUp: !allowSignups,
    },
    // Session JWTs share the OAuth access-token signing key; clients must use
    // /oauth2/token instead of the JWT plugin's /token route.
    disabledPaths: ["/token"],
    plugins: [
      organization({
        allowUserToCreateOrganization: true,
        organizationHooks: {
          afterCreateOrganization: async ({ organization: org, member, user }) => {
            await syncWorkspaceMembership(getAuthPool(), {
              external_auth_id: user.id,
              email: user.email,
              external_org_id: org.id,
              workspace_slug: slugify(org.slug || org.name),
              workspace_name: org.name,
              role: normalizeMemberRole(member.role),
            });
          },
          afterAcceptInvitation: async ({ organization: org, member, user }) => {
            await syncWorkspaceMembership(getAuthPool(), {
              external_auth_id: user.id,
              email: user.email,
              external_org_id: org.id,
              workspace_slug: slugify(org.slug || org.name),
              workspace_name: org.name,
              role: normalizeMemberRole(member.role),
            });
          },
          afterAddMember: async ({ organization: org, member, user }) => {
            await syncWorkspaceMembership(getAuthPool(), {
              external_auth_id: user.id,
              email: user.email,
              external_org_id: org.id,
              workspace_slug: slugify(org.slug || org.name),
              workspace_name: org.name,
              role: normalizeMemberRole(member.role),
            });
          },
          afterUpdateMemberRole: async ({ organization: org, member, user }) => {
            await syncWorkspaceMembership(getAuthPool(), {
              external_auth_id: user.id,
              email: user.email,
              external_org_id: org.id,
              workspace_slug: slugify(org.slug || org.name),
              workspace_name: org.name,
              role: normalizeMemberRole(member.role),
            });
          },
          afterRemoveMember: async ({ organization: org, user }) => {
            await removeWorkspaceMembership(getAuthPool(), {
              external_auth_id: user.id,
              external_org_id: org.id,
              revoke_api_keys: true,
            });
          },
        },
      }),
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          // Origin issuer so AS metadata is at /.well-known/oauth-authorization-server.
          issuer: oauthIssuer(),
          // Keep session-JWT aud off the MCP resource so stray session tokens
          // cannot satisfy packages/core oauth audience checks.
          audience: oauthIssuer(),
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
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: mcpResourceUrl(),
        scopes: [...OAUTH_SCOPES],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        clientRegistrationDefaultScopes: ["openid", "offline_access", "read", "write"],
        // Consent (and JWT org_id) is keyed to the active Better Auth organization.
        postLogin: {
          page: "/sign-in",
          shouldRedirect: () => false,
          consentReferenceId: ({ session }) => {
            const orgId = (
              session as { activeOrganizationId?: string | null }
            ).activeOrganizationId;
            if (!orgId) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_request",
                error_description:
                  "Active organization is required before authorizing MCP clients",
              });
            }
            return orgId;
          },
        },
        customAccessTokenClaims: ({ referenceId }) => {
          if (!referenceId) return {};
          return { org_id: referenceId };
        },
        // Serverless-friendly: seed MCP resource once per process, not per request.
        resourceSeedScope: "process",
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (!isSignupsAllowed()) {
              throw new APIError("FORBIDDEN", {
                message: "Sign-ups are disabled on this instance",
              });
            }
            return { data: user };
          },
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
}

export type EngramAuth = ReturnType<typeof createAuth>;

let authInstance: EngramAuth | null = null;

/** Lazily create the Better Auth instance so `next build` needs no DB/secret env. */
export function getAuth(): EngramAuth {
  if (!authInstance) {
    authInstance = createAuth();
  }
  return authInstance;
}

/** Test helper to clear the cached Better Auth instance. */
export function resetAuthForTests(): void {
  authInstance = null;
}

/** Backwards-compatible lazy proxy forwarding to `getAuth()`. */
export const auth: EngramAuth = new Proxy({} as EngramAuth, {
  get(_target, prop) {
    const instance = getAuth();
    const value = Reflect.get(instance, prop, instance);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});
