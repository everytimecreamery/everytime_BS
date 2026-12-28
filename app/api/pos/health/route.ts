import { NextResponse } from 'next/server';
import { createServerAdminClient } from '@/lib/supabase/server';
import { AuthError, requireStaff } from '@/lib/auth/rbac';

/**
 * Lightweight, strictly read-only connectivity & authentication probe for the Staff POS.
 *
 * Security invariants:
 * - Never activates or modifies any billing session.
 * - Never exposes tokens, PINs, or store records to unauthenticated callers.
 * - Distinguishes Supabase/database unreachability (503) from expired auth (401).
 */
export async function GET() {
  try {
    const admin = createServerAdminClient();
    const { error: dbPingError } = await admin
      .from('stores')
      .select('id')
      .limit(1);

    if (dbPingError) {
      return NextResponse.json(
        {
          ok: false,
          backendReachable: false,
          authenticated: false,
          authExpired: false,
          serverNow: new Date().toISOString(),
          error: 'Backend database is currently unreachable.',
        },
        {
          status: 503,
          headers: { 'Cache-Control': 'no-store, max-age=0' },
        }
      );
    }

    try {
      const auth = await requireStaff();
      return NextResponse.json(
        {
          ok: true,
          backendReachable: true,
          authenticated: true,
          authExpired: false,
          authType: auth.authType,
          role: auth.profile.role,
          serverNow: new Date().toISOString(),
        },
        {
          status: 200,
          headers: { 'Cache-Control': 'no-store, max-age=0' },
        }
      );
    } catch (authErr) {
      const status = authErr instanceof AuthError ? authErr.statusCode : 401;
      return NextResponse.json(
        {
          ok: false,
          backendReachable: true,
          authenticated: false,
          authExpired: status === 401,
          serverNow: new Date().toISOString(),
          error:
            authErr instanceof Error
              ? authErr.message
              : 'Authentication required.',
        },
        {
          status,
          headers: { 'Cache-Control': 'no-store, max-age=0' },
        }
      );
    }
  } catch {
    return NextResponse.json(
      {
        ok: false,
        backendReachable: false,
        authenticated: false,
        authExpired: false,
        serverNow: new Date().toISOString(),
        error: 'Backend connectivity check failed.',
      },
      {
        status: 503,
        headers: { 'Cache-Control': 'no-store, max-age=0' },
      }
    );
  }
}
