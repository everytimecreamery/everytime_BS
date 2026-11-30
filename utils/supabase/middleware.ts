import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";
import {
  STAFF_SESSION_COOKIE_NAME,
  clearStaffSessionCookie,
  readCookieFromStore,
  validateStaffSessionToken,
  type VerifiedStaffSession,
} from "@/lib/auth/staff-session";
import {
  MIDDLEWARE_PROFILE_COLUMNS,
  MIDDLEWARE_PROFILE_LEGACY_COLUMNS,
  fetchUserProfileById,
} from "@/lib/auth/profile-lookup";

const supabaseUrl =
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  "https://guvdawwjgxwvdqqedvfy.supabase.co";
const supabaseKey =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  "";

function buildRedirectResponse(
  targetUrl: URL,
  supabaseResponse: NextResponse,
  clearStaffCookie: boolean
): NextResponse {
  const redirectResponse = NextResponse.redirect(targetUrl);
  supabaseResponse.cookies.getAll().forEach((cookie) => {
    redirectResponse.cookies.set(cookie.name, cookie.value, cookie);
  });
  if (clearStaffCookie) {
    clearStaffSessionCookie(redirectResponse.cookies);
  }
  return redirectResponse;
}

export const updateSession = async (request: NextRequest) => {
  let supabaseResponse = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const supabase = createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) =>
          request.cookies.set(name, value)
        );
        supabaseResponse = NextResponse.next({
          request,
        });
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options)
        );
      },
    },
  });

  // IMPORTANT: Call getUser() to refresh auth session tokens and validate user
  let user = null;
  try {
    const { data } = await supabase.auth.getUser();
    user = data.user;
  } catch {
    user = null;
  }

  // Only inspect staff PIN session cookie when the cookie is actually present
  const rawStaffToken = readCookieFromStore(
    request.cookies,
    STAFF_SESSION_COOKIE_NAME
  );
  let staffSession: VerifiedStaffSession | null = null;
  let hadInvalidStaffCookie = false;
  if (rawStaffToken) {
    staffSession = await validateStaffSessionToken(rawStaffToken);
    if (!staffSession) {
      hadInvalidStaffCookie = true;
      clearStaffSessionCookie(supabaseResponse.cookies);
    }
  }

  const { pathname, searchParams } = request.nextUrl;
  const requestedMode = searchParams.get("mode");
  const requestedRedirect = searchParams.get("redirect");
  const hasErrorParam = searchParams.has("error");

  // Helper to resolve Supabase profile role when needed
  const fetchSupabaseProfile = async (userId: string) => {
    let role: string | null = null;
    let isActive = true;
    try {
      const { data: profile, error } = await fetchUserProfileById<{
        role?: string | null;
        is_active?: boolean;
      }>(
        supabase,
        userId,
        MIDDLEWARE_PROFILE_COLUMNS,
        MIDDLEWARE_PROFILE_LEGACY_COLUMNS
      );
      if (!error && profile) {
        role = profile.role ?? null;
        isActive = profile.is_active !== false;
      }
    } catch {
      role = null;
      isActive = false;
    }
    return { role, isActive };
  };

  // 0. Unified /login route
  if (pathname === "/login") {
    if (!hasErrorParam) {
      if (user && requestedMode !== "staff") {
        const { role, isActive } = await fetchSupabaseProfile(user.id);
        if (role === "owner" && isActive) {
          return buildRedirectResponse(
            new URL("/owner", request.url),
            supabaseResponse,
            false
          );
        }
        if (role === "staff" && isActive) {
          return buildRedirectResponse(
            new URL("/staff", request.url),
            supabaseResponse,
            false
          );
        }
      }

      if (staffSession && requestedMode !== "owner") {
        return buildRedirectResponse(
          new URL("/staff", request.url),
          supabaseResponse,
          false
        );
      }
    }
    return supabaseResponse;
  }

  // 1. Protect /api/owner/* routes
  if (pathname.startsWith("/api/owner")) {
    if (!user) {
      const status = staffSession ? 403 : 401;
      return NextResponse.json(
        {
          success: false,
          error: staffSession
            ? "Forbidden: Owner access required."
            : "Authentication required.",
        },
        { status }
      );
    }

    const { role, isActive } = await fetchSupabaseProfile(user.id);
    if (role !== "owner" || !isActive) {
      return NextResponse.json(
        {
          success: false,
          error: !isActive
            ? "Account deactivated."
            : "Forbidden: Owner access required.",
        },
        { status: 403 }
      );
    }
    return supabaseResponse;
  }

  // 2. Protect /owner routes
  if (pathname.startsWith("/owner")) {
    const isLoginPage = pathname === "/owner/login";

    if (!user) {
      if (isLoginPage) {
        if (
          staffSession &&
          !hasErrorParam &&
          (requestedMode === "staff" ||
            requestedRedirect === "/staff" ||
            Boolean(requestedRedirect?.startsWith("/staff/")))
        ) {
          return buildRedirectResponse(
            new URL("/staff", request.url),
            supabaseResponse,
            false
          );
        }
      } else {
        const loginUrl = new URL("/owner/login", request.url);
        if (staffSession) {
          loginUrl.searchParams.set("error", "unauthorized");
        }
        return buildRedirectResponse(
          loginUrl,
          supabaseResponse,
          hadInvalidStaffCookie
        );
      }
    } else {
      const { role, isActive } = await fetchSupabaseProfile(user.id);

      if (isLoginPage) {
        // Authenticated owner visiting login page is redirected to portal
        if (
          role === "owner" &&
          isActive &&
          requestedMode !== "staff" &&
          requestedRedirect !== "/staff" &&
          !requestedRedirect?.startsWith("/staff/")
        ) {
          return buildRedirectResponse(
            new URL("/owner", request.url),
            supabaseResponse,
            false
          );
        }
      } else {
        // Protected /owner page requires active 'owner' role
        if (role !== "owner" || !isActive) {
          const redirectUrl = new URL("/owner/login", request.url);
          redirectUrl.searchParams.set(
            "error",
            !isActive ? "deactivated" : "unauthorized"
          );
          return buildRedirectResponse(
            redirectUrl,
            supabaseResponse,
            hadInvalidStaffCookie
          );
        }
      }
    }
  }

  // 3. Protect /staff routes
  if (pathname.startsWith("/staff")) {
    if (!user && !staffSession) {
      const loginUrl = new URL("/owner/login", request.url);
      loginUrl.searchParams.set("redirect", pathname);
      if (hadInvalidStaffCookie) {
        loginUrl.searchParams.set("error", "session_expired");
      }
      return buildRedirectResponse(
        loginUrl,
        supabaseResponse,
        hadInvalidStaffCookie
      );
    }

    if (user) {
      const { role, isActive } = await fetchSupabaseProfile(user.id);
      if ((role !== "staff" && role !== "owner") || !isActive) {
        // If user also holds a valid staff PIN session, allow; otherwise reject
        if (!staffSession) {
          const redirectUrl = new URL("/owner/login", request.url);
          redirectUrl.searchParams.set(
            "error",
            !isActive ? "deactivated" : "unauthorized"
          );
          return buildRedirectResponse(
            redirectUrl,
            supabaseResponse,
            hadInvalidStaffCookie
          );
        }
      }
    }
  }

  return supabaseResponse;
};

export const createClient = updateSession;
