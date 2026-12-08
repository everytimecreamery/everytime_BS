import { cookies } from 'next/headers';
import { createServerAdminClient } from '@/lib/supabase/server';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STAFF_SESSION_COOKIE_NAME = 'everytime_staff_session';
const STAFF_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const LOGOUT_RPC_MAX_ATTEMPTS = 3;
const LOGOUT_RPC_RETRY_DELAY_MS = 40;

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
function generateOpaqueSessionToken(): string {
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
 * Creates a database-backed opaque staff session, storing ONLY the SHA-256 token hash,
 * and atomically records the STAFF_LOGIN audit event via create_staff_auth_session().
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

  if (typeof admin.rpc === 'function') {
    const rpcRes = await admin.rpc('create_staff_auth_session', {
      p_staff_member_id: params.staffMemberId,
      p_store_id: params.storeId,
      p_token_hash: tokenHash,
      p_expires_at: expiresAt,
      p_ip_address: params.ipAddress ?? null,
      p_user_agent: params.userAgent ?? null,
    });

    if (rpcRes && typeof rpcRes === 'object') {
      const rpcData = rpcRes.data as { id?: string; expires_at?: string } | null;
      if (rpcRes.error) {
        throw new Error(rpcRes.error.message || 'Failed to create staff session.');
      }
      if (rpcData?.id) {
        return {
          rawToken,
          tokenHash,
          sessionId: String(rpcData.id),
          expiresAt: String(rpcData.expires_at || expiresAt),
        };
      }
    }

    throw new Error('Failed to create staff session via atomic RPC.');
  }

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

export interface StaffLogoutResult {
  success: boolean;
  idempotent: boolean;
  loggedOut: boolean;
  billingStopped: boolean;
  staffSessionId: string | null;
  billingSessionId: string | null;
  terminalId: string | null;
  error?: string;
}

interface LogoutStaffSessionRpcPayload {
  success?: boolean;
  idempotent?: boolean;
  logged_out?: boolean;
  billing_stopped?: boolean;
  staff_session_id?: string | null;
  billing_session_id?: string | null;
  terminal_id?: string | null;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomically logs out a Staff PIN session:
 * - Stops the active billing session on the store's terminal (if active)
 * - Revokes the staff_sessions row
 * - Records SESSION_STOPPED, BILLING_SESSION_STOPPED, and STAFF_LOGOUT
 * - Strictly idempotent on repeated calls (no duplicate audit events)
 *
 * Failure policy:
 * - Retries the atomic logout_staff_session RPC on transient failure.
 * - NEVER falls back to non-atomic session-only revocation so staff_sessions
 *   and billing_sessions can never become inconsistent.
 */
export async function logoutStaffSessionByToken(
  rawToken: string | null | undefined,
  revokedReason: string = 'USER_LOGOUT',
  stopReason: string = 'Staff logout',
  validatedTerminalId?: string | null
): Promise<StaffLogoutResult> {
  const noop: StaffLogoutResult = {
    success: true,
    idempotent: true,
    loggedOut: false,
    billingStopped: false,
    staffSessionId: null,
    billingSessionId: null,
    terminalId: null,
  };

  if (typeof rawToken !== 'string' || rawToken.trim().length < 20) {
    return noop;
  }

  const rawTerminal =
    typeof validatedTerminalId === 'string' ? validatedTerminalId.trim() : '';
  if (rawTerminal && !UUID_REGEX.test(rawTerminal)) {
    return {
      success: false,
      idempotent: false,
      loggedOut: false,
      billingStopped: false,
      staffSessionId: null,
      billingSessionId: null,
      terminalId: null,
      error: 'Invalid terminal ID format.',
    };
  }
  const safeTerminalId = rawTerminal || null;

  let lastError = 'Failed to complete atomic staff logout.';

  try {
    const tokenHash = await hashSessionToken(rawToken.trim());
    const admin = createServerAdminClient();

    if (!admin || typeof admin.rpc !== 'function') {
      return {
        success: false,
        idempotent: false,
        loggedOut: false,
        billingStopped: false,
        staffSessionId: null,
        billingSessionId: null,
        terminalId: null,
        error: 'Atomic logout RPC client unavailable.',
      };
    }

    for (let attempt = 1; attempt <= LOGOUT_RPC_MAX_ATTEMPTS; attempt += 1) {
      try {
        const rpcRes = await admin.rpc('logout_staff_session', {
          p_session_token_hash: tokenHash,
          p_revoked_reason: revokedReason,
          p_stop_reason: stopReason,
          p_terminal_id: safeTerminalId,
        });

        if (rpcRes && typeof rpcRes === 'object') {
          if (!rpcRes.error && rpcRes.data) {
            const payload = rpcRes.data as LogoutStaffSessionRpcPayload;
            if (payload.success === true) {
              return {
                success: true,
                idempotent: payload.idempotent === true,
                loggedOut: payload.logged_out === true,
                billingStopped: payload.billing_stopped === true,
                staffSessionId:
                  typeof payload.staff_session_id === 'string'
                    ? payload.staff_session_id
                    : null,
                billingSessionId:
                  typeof payload.billing_session_id === 'string'
                    ? payload.billing_session_id
                    : null,
                terminalId:
                  typeof payload.terminal_id === 'string'
                    ? payload.terminal_id
                    : null,
              };
            }
            lastError = 'Atomic logout RPC returned unsuccessful status.';
          } else if (rpcRes.error) {
            lastError =
              rpcRes.error.message || 'Atomic logout RPC returned an error.';
            console.warn(
              `[staff-logout] RPC attempt ${attempt}/${LOGOUT_RPC_MAX_ATTEMPTS} failed:`,
              lastError
            );
          } else {
            lastError = 'Atomic logout RPC returned an empty response.';
          }
        } else {
          lastError = 'Atomic logout RPC returned an unexpected response.';
        }
      } catch (err: unknown) {
        lastError =
          err instanceof Error
            ? err.message
            : 'Unexpected error during atomic staff logout.';
        console.warn(
          `[staff-logout] RPC attempt ${attempt}/${LOGOUT_RPC_MAX_ATTEMPTS} threw:`,
          lastError
        );
      }

      if (attempt < LOGOUT_RPC_MAX_ATTEMPTS) {
        await sleepMs(LOGOUT_RPC_RETRY_DELAY_MS * attempt);
      }
    }

    return {
      success: false,
      idempotent: false,
      loggedOut: false,
      billingStopped: false,
      staffSessionId: null,
      billingSessionId: null,
      terminalId: null,
      error: lastError,
    };
  } catch (err: unknown) {
    return {
      success: false,
      idempotent: false,
      loggedOut: false,
      billingStopped: false,
      staffSessionId: null,
      billingSessionId: null,
      terminalId: null,
      error:
        err instanceof Error
          ? err.message
          : 'Unexpected error preparing atomic staff logout.',
    };
  }
}

/**
 * Revokes an active staff session by its raw opaque token without stopping billing.
 * Reserved strictly for Owner login/logout cookie cleanup where Owner billing
 * behavior must remain untouched; NEVER use as a fallback for Staff logout.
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
