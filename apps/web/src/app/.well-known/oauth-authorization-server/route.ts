import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { getAuth } from "@/lib/auth";

export const dynamic = "force-dynamic";

let metadataHandler: ReturnType<typeof oauthProviderAuthServerMetadata> | null =
  null;

function getMetadataHandler(): ReturnType<
  typeof oauthProviderAuthServerMetadata
> {
  if (!metadataHandler) {
    metadataHandler = oauthProviderAuthServerMetadata(getAuth(), {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=60",
      },
    });
  }
  return metadataHandler;
}

/**
 * RFC 8414 authorization-server metadata at the domain root.
 * Required when `jwt.issuer` is the web origin (no `/api/auth` path).
 */
export async function GET(request: Request): Promise<Response> {
  return getMetadataHandler()(request);
}
