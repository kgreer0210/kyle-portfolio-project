import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { DISABLED_PROFILE_MESSAGE, isProfileDisabled } from "./src/lib/profileStatus";
import type { CrmProfile } from "./src/types/crm";
import { handleSmsPageRequest } from "./src/lib/smsFormNotice";

const protectedPortalPrefixes = ["/portal"];
const protectedAdminPrefixes = ["/admin"];

function isMatchingRoute(pathname: string, prefixes: string[]) {
  return prefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function getSupabaseCredentials() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY;

  if (!url || !key) {
    throw new Error(
      "Missing NEXT_PUBLIC_SUPABASE_URL or a supported Supabase publishable client key for middleware auth.",
    );
  }

  return { url, key };
}

export async function middleware(request: NextRequest) {
  // /sms needs no auth: only the no-JavaScript form's one-time notice cookie
  // is read and cleared here (src/lib/smsFormNotice.ts).
  if (request.nextUrl.pathname === "/sms") {
    return handleSmsPageRequest(request);
  }

  const response = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const { url, key } = getSupabaseCredentials();
  const supabase = createServerClient(url, key, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value, options }) => {
          request.cookies.set(name, value);
          response.cookies.set(name, value, options);
        });
      },
    },
  });

  const pathname = request.nextUrl.pathname;
  const requiresPortalAuth = isMatchingRoute(pathname, protectedPortalPrefixes);
  const requiresAdminAuth = isMatchingRoute(pathname, protectedAdminPrefixes);
  const isLoginRoute = pathname === "/login";

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user && (requiresPortalAuth || requiresAdminAuth)) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/login";
    // Keep the query string: a share to the quick-add screen carries its
    // opaque `share` reference there (never the text itself).
    loginUrl.search = "";
    loginUrl.searchParams.set("next", `${pathname}${request.nextUrl.search}`);
    return NextResponse.redirect(loginUrl);
  }

  if (!user) {
    return response;
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, status")
    .eq("id", user.id)
    .maybeSingle();

  const signedIn = profile as Partial<Pick<CrmProfile, "role" | "status">> | null;

  // The page auth helpers send a disabled user to /login, so /login must
  // not send them back.
  if (isProfileDisabled(signedIn)) {
    if (!requiresPortalAuth && !requiresAdminAuth) {
      return response;
    }
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/login";
    loginUrl.search = "";
    loginUrl.searchParams.set("error", DISABLED_PROFILE_MESSAGE);
    return NextResponse.redirect(loginUrl);
  }

  const role = signedIn?.role;

  if (isLoginRoute && role) {
    const destination = request.nextUrl.clone();
    destination.pathname = role === "admin" ? "/admin" : "/portal";
    destination.search = "";
    return NextResponse.redirect(destination);
  }

  if (requiresAdminAuth && role !== "admin") {
    const destination = request.nextUrl.clone();
    destination.pathname = "/portal";
    destination.search = "";
    return NextResponse.redirect(destination);
  }

  if (requiresPortalAuth && role === "admin") {
    const destination = request.nextUrl.clone();
    destination.pathname = "/admin";
    destination.search = "";
    return NextResponse.redirect(destination);
  }

  return response;
}

export const config = {
  matcher: ["/login", "/portal/:path*", "/admin/:path*", "/sms"],
};
