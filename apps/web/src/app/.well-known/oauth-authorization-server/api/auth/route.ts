import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { auth } from "@/lib/auth";

/**
 * Path-aware RFC 8414 discovery when issuer includes `/api/auth`
 * (Better Auth default `ctx.context.baseURL`).
 */
export const GET = oauthProviderAuthServerMetadata(auth, {
  headers: {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=60",
  },
});
