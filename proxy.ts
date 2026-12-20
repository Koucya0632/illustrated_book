import { NextRequest, NextResponse } from "next/server";
import { ADMIN_COOKIE, verifyAdminToken } from "@/lib/auth";
import { updateSupabaseSession } from "@/lib/supabase/middleware";
import { isHiddenRoute } from "@/lib/features";
import { isCrossOriginWrite } from "@/lib/http/cross-origin-write";

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // The liveness probe needs no session, and must not depend on Supabase Auth.
  if (pathname === "/api/health") return NextResponse.next();

  // Admin tree: keep our existing single-password gate (admin auth is
  // separate from Supabase user auth, per project decision). A write must also
  // come from this origin: the cookie rides along from any same-site page.
  if (pathname.startsWith("/admin") || pathname.startsWith("/api/admin")) {
    const token = req.cookies.get(ADMIN_COOKIE)?.value;
    const ok = await verifyAdminToken(token);
    if (ok && isCrossOriginWrite(req)) {
      return NextResponse.json({ error: "forbidden" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
    }
    if (ok) return NextResponse.next();
    if (pathname.startsWith("/api/")) {
      if (pathname === "/api/admin/database-target-diagnostic") {
        return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "private, no-store", "Vercel-CDN-Cache-Control": "no-store" } });
      }
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }

  // Learning/account features are switched off site-wide (lib/features.ts).
  if (isHiddenRoute(pathname)) {
    return NextResponse.redirect(new URL("/cards", req.url));
  }

  // Everything else: refresh the Supabase session cookie so server components
  // see a fresh access token. We don't gate any other routes here — pages
  // themselves redirect to /signin when they need a user (e.g. /me, /study).
  const { response } = await updateSupabaseSession(req);
  return response;
}

export const config = {
  // Match everything except static files / Next internals; the Supabase docs
  // recommend running on most requests so token refresh is reliable. The admin
  // gate runs on every admin path, one that ends like an image included.
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
    "/admin/:path*",
    "/api/admin/:path*",
  ],
};
