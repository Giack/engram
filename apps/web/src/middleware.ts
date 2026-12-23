import { NextRequest, NextResponse } from "next/server";

const PUBLIC_PREFIXES = [
  "/sign-in",
  "/sign-up",
  "/api/auth",
  "/api/healthz",
  "/api/billing/webhook",
  "/.well-known",
];

/** Better Auth signed authorize query must stay on the login URL, not nested in `next`. */
function hasOauthAuthorizeQuery(url: URL): boolean {
  return (
    url.searchParams.has("sig") ||
    url.searchParams.has("oauth_query") ||
    url.searchParams.getAll("ba_param").length > 0
  );
}

function hasSessionCookie(request: NextRequest): boolean {
  // Cookie-name only check (no Better Auth / jose on the Edge bundle).
  return Boolean(
    request.cookies.get("better-auth.session_token")?.value ||
      request.cookies.get("__Secure-better-auth.session_token")?.value,
  );
}

export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  if (
    PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))
  ) {
    return NextResponse.next();
  }

  if (!hasSessionCookie(request)) {
    const url = request.nextUrl.clone();
    url.pathname = "/sign-in";

    if (hasOauthAuthorizeQuery(request.nextUrl)) {
      // Keep signed OAuth params on /sign-in so oauthProviderClient can resume.
      return NextResponse.redirect(url);
    }

    url.search = "";
    const next =
      request.nextUrl.search && request.nextUrl.search.length > 1
        ? `${pathname}${request.nextUrl.search}`
        : pathname;
    url.searchParams.set("next", next);
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
