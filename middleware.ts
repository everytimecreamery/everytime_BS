import { type NextRequest } from "next/server";
import { updateSession } from "@/utils/supabase/middleware";

export async function middleware(request: NextRequest) {
  return await updateSession(request);
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - sw.js & manifest.webmanifest (PWA shell metadata / service worker)
     * - offline/staff (anonymous non-sensitive offline fallback shell)
     * - images/svgs
     */
    "/((?!_next/static|_next/image|favicon.ico|sw\\.js$|manifest\\.webmanifest$|offline/staff$|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
