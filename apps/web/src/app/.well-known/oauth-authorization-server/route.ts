import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { auth } from "@/lib/auth";

/**
 * RFC 8414 authorization-server metadata at the domain root.
 * Required when `jwt.issuer` is the web origin (no `/api/auth` path).
 */
export const GET = oauthProviderAuthServerMetadata(auth, {
  headers: {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=60",
  },
});
