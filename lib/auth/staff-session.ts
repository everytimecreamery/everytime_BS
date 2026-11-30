import { cookies } from 'next/headers';
import { createServerAdminClient } from '@/lib/supabase/server';

export const STAFF_SESSION_COOKIE_NAME = 'everytime_staff_session';
export const STAFF_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours

export interface VerifiedStaffSession {
  sessionId: string;
  tokenHash: string;
  staffMemberId: string;
  storeId: string;
  fullName: string;
  employeeCode: string;
  role: 'staff';
  expiresAt: string;
}

export interface ReadableCookieStore {
  get?: (name: string) => { value?: string } | undefined;
  getAll?: () => Array<{ name: string; value: string }>;
}

export interface WritableCookieStore {
  set?: (...args: never[]) => unknown;
  delete?: (...args: never[]) => unknown;
}

/**
 * Safely reads a cookie value from Next.js cookies(), NextRequest.cookies, or minimal
 * test mocks that only implement getAll().
 */
export function readCookieFromStore(
  cookieStore: ReadableCookieStore | null | undefined,
  name: string
): string | null {
  if (!cookieStore) return null;

  try {
    if (typeof cookieStore.get === 'function') {
      const found = cookieStore.get(name);
      if (found && typeof found.value === 'string' && found.value.length > 0) {
        return found.value;
      }
    }
    if (typeof cookieStore.getAll === 'function') {
      const all = cookieStore.getAll() || [];
      const match = all.find((c) => c.name === name);
      if (match && typeof match.value === 'string' && match.value.length > 0) {
        return match.value;
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Generates a 256-bit cryptographically random opaque session token (base64url).
 * Uses Web Crypto API so it works in both Node.js and Edge runtimes.
 */
export function generateOpaqueSessionToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);

  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const base64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');

  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Computes the SHA-256 hex digest of a raw opaque session token using Web Crypto API.
 * Edge-runtime and Node.js compatible.
 */
export async function hashSessionToken(rawToken: string): Promise<string> {
  const encoded = new TextEncoder().encode(rawToken);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  const hashBytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < hashBytes.length; i += 1) {
    hex += hashBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Standard secure cookie attributes for staff PIN sessions.
 */
export function getStaffSessionCookieOptions(
  maxAgeSeconds: number = STAFF_SESSION_TTL_SECONDS
) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge: maxAgeSeconds,
  };
}

/**
 * Clears the staff session cookie on a cookieStore or NextResponse.cookies object.
 */
export function clearStaffSessionCookie(
  cookieStore: WritableCookieStore | null | undefined
): void {
  if (!cookieStore) return;
  try {
    const setter = cookieStore.set as
      | ((name: string, value: string, options?: Record<string, unknown>) => unknown)
      | undefined;
    const deleter = cookieStore.delete as ((name: string) => unknown) | undefined;
    if (typeof setter === 'function') {
      setter.call(cookieStore, STAFF_SESSION_COOKIE_NAME, '', {
        ...getStaffSessionCookieOptions(0),
        expires: new Date(0),
      });
    } else if (typeof deleter === 'function') {
      deleter.call(cookieStore, STAFF_SESSION_COOKIE_NAME);
    }
  } catch {
    // Ignore read-only cookie stores during Server Component render
  }
}

/**
 * Creates a database-backed opaque staff session, storing ONLY the SHA-256 token hash.
 */
export async function createStaffSession(params: {
  staffMemberId: string;
  storeId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<{
  rawToken: string;
  tokenHash: string;
  sessionId: string;
  expiresAt: string;
}> {
  const rawToken = generateOpaqueSessionToken();
  const tokenHash = await hashSessionToken(rawToken);
  const expiresAt = new Date(
    Date.now() + STAFF_SESSION_TTL_SECONDS * 1000
  ).toISOString();

  const admin = createServerAdminClient();
  const { data, error } = await admin
    .from('staff_sessions')
    .insert({
      staff_member_id: params.staffMemberId,
      store_id: params.storeId,
      token_hash: tokenHash,
      expires_at: expiresAt,
      ip_address: params.ipAddress ?? null,
      user_agent: params.userAgent ?? null,
    })
    .select('id, expires_at')
    .single();

  if (error || !data?.id) {
    throw new Error(error?.message || 'Failed to create staff session.');
  }

  return {
    rawToken,
    tokenHash,
    sessionId: data.id,
    expiresAt: data.expires_at || expiresAt,
  };
}

interface StaffSessionRpcResponse {
  valid?: boolean;
  session_id?: string;
  staff_member_id?: string;
  store_id?: string;
  full_name?: string;
  employee_code?: string;
  expires_at?: string;
}

/**
 * Verifies an opaque staff session token against public.staff_sessions + public.staff_members.
 * Returns null if the token is missing, malformed, expired, revoked, or belongs to inactive staff.
 */
export async function validateStaffSessionToken(
  rawToken: string | null | undefined
): Promise<VerifiedStaffSession | null> {
  if (typeof rawToken !== 'string' || rawToken.trim().length < 20) {
    return null;
  }

  try {
    const tokenHash = await hashSessionToken(rawToken.trim());
    const admin = createServerAdminClient();

    if (typeof admin.rpc === 'function') {
      const { data: rpcRaw, error: rpcError } = await admin.rpc(
        'verify_staff_session_token',
        { p_session_token_hash: tokenHash }
      );
      const rpcData = rpcRaw as StaffSessionRpcResponse | null;

      if (!rpcError && rpcData) {
        if (rpcData.valid !== true) {
          return null;
        }
        if (
          !rpcData.session_id ||
          !rpcData.staff_member_id ||
          !rpcData.store_id ||
          !rpcData.employee_code
        ) {
          return null;
        }
        return {
          sessionId: String(rpcData.session_id),
          tokenHash,
          staffMemberId: String(rpcData.staff_member_id),
          storeId: String(rpcData.store_id),
          fullName: String(rpcData.full_name || 'Staff Member'),
          employeeCode: String(rpcData.employee_code),
          role: 'staff',
          expiresAt: String(rpcData.expires_at),
        };
      }
    }

    // Fallback query for mocked admin clients in unit tests
    if (typeof admin.from !== 'function') {
      return null;
    }

    const { data: sessionRow, error: sessionErr } = await admin
      .from('staff_sessions')
      .select(
        'id, staff_member_id, store_id, expires_at, revoked_at, staff_members(id, full_name, cashier_code, store_id, is_active)'
      )
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (sessionErr || !sessionRow) {
      return null;
    }

    if (sessionRow.revoked_at) {
      return null;
    }

    const expiresMs = new Date(sessionRow.expires_at).getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      return null;
    }

    const staffRaw = (
      sessionRow as unknown as {
        staff_members?:
          | {
              id: string;
              full_name: string;
              cashier_code: string;
              store_id: string;
              is_active: boolean;
            }
          | Array<{
              id: string;
              full_name: string;
              cashier_code: string;
              store_id: string;
              is_active: boolean;
            }>
          | null;
      }
    ).staff_members;

    const staff = Array.isArray(staffRaw) ? staffRaw[0] : staffRaw;

    if (
      !staff ||
      staff.is_active !== true ||
      !staff.store_id ||
      staff.store_id !== sessionRow.store_id
    ) {
      return null;
    }

    return {
      sessionId: String(sessionRow.id),
      tokenHash,
      staffMemberId: String(sessionRow.staff_member_id),
      storeId: String(sessionRow.store_id),
      fullName: String(staff.full_name || 'Staff Member'),
      employeeCode: String(staff.cashier_code),
      role: 'staff',
      expiresAt: String(sessionRow.expires_at),
    };
  } catch {
    return null;
  }
}

/**
 * Revokes an active staff session by its raw opaque token.
 */
export async function revokeStaffSessionByToken(
  rawToken: string | null | undefined,
  reason: string = 'USER_LOGOUT'
): Promise<void> {
  if (typeof rawToken !== 'string' || rawToken.trim().length < 20) {
    return;
  }

  try {
    const tokenHash = await hashSessionToken(rawToken.trim());
    const admin = createServerAdminClient();
    await admin
      .from('staff_sessions')
      .update({
        revoked_at: new Date().toISOString(),
        revoked_reason: reason,
      })
      .eq('token_hash', tokenHash)
      .is('revoked_at', null);
  } catch {
    // Best-effort revocation; cookie is still cleared by caller
  }
}

/**
 * Reads and validates the current request's staff PIN session from Next.js cookies().
 */
export async function getCurrentStaffSession(): Promise<VerifiedStaffSession | null> {
  try {
    const cookieStore = await cookies();
    const rawToken = readCookieFromStore(cookieStore, STAFF_SESSION_COOKIE_NAME);
    if (!rawToken) return null;
    return await validateStaffSessionToken(rawToken);
  } catch {
    return null;
  }
}
