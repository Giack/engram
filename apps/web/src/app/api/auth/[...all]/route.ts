import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth";
import { getAuthPool } from "@/lib/db";
import {
  restoreLoopbackRedirectUri,
  type OauthClientRedirectRecord,
} from "@/lib/oauth-loopback";

const baseHandlers = toNextJsHandler(auth);

async function lookupOauthClient(
  clientId: string,
): Promise<OauthClientRedirectRecord | null> {
  const { rows } = await getAuthPool().query<OauthClientRedirectRecord>(
    `
    SELECT "applicationType", "redirectUris"
    FROM "oauthClient"
    WHERE "clientId" = $1
    LIMIT 1
    `,
    [clientId],
  );
  return rows[0] ?? null;
}

export async function GET(request: Request): Promise<Response> {
  const normalized = await restoreLoopbackRedirectUri(
    request,
    lookupOauthClient,
  );
  return baseHandlers.GET(normalized);
}

export const { POST } = baseHandlers;
