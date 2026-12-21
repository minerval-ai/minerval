// The one thing a build for the public graph does before a page is chosen:
// a signed-in visitor to the front page is sent to their own home, "Your
// graph" (app/home/page.tsx).
//
// This file is the app's proxy only in a build made without READS=members
// (next.config.mjs, pageExtensions); a members-only build has its gate
// instead (proxy.members.ts). It matches the front page alone, so no other
// request of the public site passes through it, and the front page a
// signed-out visitor is served stays the cached one.
//
// It reads the session from its cookie, which Auth.js verifies without a
// call anywhere. /?front=1 is the public front page for someone signed in.
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { auth } from "./auth";

// A redirect and not a rewrite: the home page's forms post to the address
// they are on, and a post to a rewritten address does not come back to the
// form. It is temporary, so nothing remembers it past sign-out. The browser
// follows it, so it is built on the address the request carries here, which
// is the site's public one where that is set (AUTH_URL).
const home = auth((request) => {
  if (!request.auth?.externalId) return NextResponse.next();
  if (request.nextUrl.searchParams.has("front")) return NextResponse.next();
  const to = request.nextUrl.clone();
  to.pathname = "/home";
  to.search = "";
  return NextResponse.redirect(to, 307);
});

export function proxy(request: NextRequest, event: NextFetchEvent) {
  return (home as unknown as (request: NextRequest, event: NextFetchEvent) => Promise<Response>)(request, event);
}

export const config = { matcher: ["/"] };
