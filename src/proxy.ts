import { getSessionCookie } from "better-auth/cookies";
import createMiddleware from "next-intl/middleware";
import { NextResponse, type NextRequest } from "next/server";

import { routing } from "@/i18n/routing";
import { returnPathHeader, signInPath } from "@/lib/auth-return";

const intlMiddleware = createMiddleware(routing);

function localeAndPage(pathname: string): {
  locale: string;
  page: string;
} {
  const segments = pathname.split("/").filter(Boolean);
  const candidate = segments[0];
  const locale = routing.locales.includes(candidate as never)
    ? candidate!
    : routing.defaultLocale;
  return {
    locale,
    page: routing.locales.includes(candidate as never)
      ? (segments[1] ?? "")
      : (segments[0] ?? ""),
  };
}

export default async function proxy(request: NextRequest): Promise<Response> {
  const { pathname, search } = request.nextUrl;
  if (pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")) {
    return NextResponse.next();
  }

  const { locale, page } = localeAndPage(pathname);
  const isAuthPage =
    page === "sign-in" || page === "register" || page === "mcp";
  const hasOptimisticSession = Boolean(
    getSessionCookie(request) || request.headers.get("authorization"),
  );
  if (!isAuthPage) {
    const returnTo = `${pathname}${search}`;
    if (!hasOptimisticSession) {
      return NextResponse.redirect(
        new URL(signInPath(locale, returnTo), request.url),
      );
    }
    // next-intl forwards these request headers to the dashboard layout, which
    // may discover a stale session. Always overwrite any client-supplied value.
    request.headers.set(returnPathHeader, returnTo);
  }
  return intlMiddleware(request);
}

export const config = {
  matcher: [
    "/((?!api|graphql|_next|_vercel|.*\\..*).*)",
    // Repository names and other saved identifiers can contain dots.
    "/:locale(en|es|fr|de)?/:section(dashboard|ai|debugging|github|gitlab|jira|system)/:path*",
  ],
};
