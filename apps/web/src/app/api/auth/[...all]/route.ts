import { toNextJsHandler } from "better-auth/next-js";
import { getAuth } from "@/lib/auth";
import { getAuthPool } from "@/lib/db";
import {
  restoreLoopbackRedirectUri,
  type OauthClientRedirectRecord,
} from "@/lib/oauth-loopback";

export const dynamic = "force-dynamic";

let handlers: ReturnType<typeof toNextJsHandler> | null = null;

function getHandlers(): ReturnType<typeof toNextJsHandler> {
  if (!handlers) {
    handlers = toNextJsHandler(getAuth());
  }
  return handlers;
}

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
  return getHandlers().GET(normalized);
}

export async function POST(request: Request): Promise<Response> {
  return getHandlers().POST(request);
}
