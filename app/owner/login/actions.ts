'use server';

import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { createClient } from '@/utils/supabase/server';
import { authenticateStaffWithPin } from '@/lib/auth/staff-auth';
import {
  STAFF_SESSION_COOKIE_NAME,
  clearStaffSessionCookie,
  getStaffSessionCookieOptions,
  readCookieFromStore,
  revokeStaffSessionByToken,
} from '@/lib/auth/staff-session';
import {
  LOGIN_PROFILE_COLUMNS,
  LOGIN_PROFILE_LEGACY_COLUMNS,
  fetchUserProfileById,
} from '@/lib/auth/profile-lookup';

export interface AuthActionResult {
  success: boolean;
  error?: string;
  staff?: {
    id: string;
    fullName: string;
    employeeCode: string;
    storeId: string;
    role: 'staff';
  };
}

async function getClientMetadata(): Promise<{
  ipAddress: string | null;
  userAgent: string | null;
}> {
  try {
    const reqHeaders = await headers();
    const forwardedFor = reqHeaders.get('x-forwarded-for');
    const realIp = reqHeaders.get('x-real-ip');
    const ipAddress =
      (forwardedFor ? forwardedFor.split(',')[0]?.trim() : null) ||
      (realIp ? realIp.trim() : null) ||
      null;
    const userAgent = reqHeaders.get('user-agent') || null;
    return { ipAddress, userAgent };
  } catch {
    return { ipAddress: null, userAgent: null };
  }
}

async function revokeAndClearExistingStaffCookie(
  cookieStore: Awaited<ReturnType<typeof cookies>>,
  reason: string
): Promise<void> {
  const existingToken = readCookieFromStore(
    cookieStore,
    STAFF_SESSION_COOKIE_NAME
  );
  if (existingToken) {
    await revokeStaffSessionByToken(existingToken, reason);
    clearStaffSessionCookie(cookieStore);
  }
}

/**
 * Server-side Owner authentication handler.
 * Validates credentials via Supabase Auth and strictly enforces an active 'owner' role
 * with store assignment in public.profiles.
 */
export async function loginOwnerAction(
  prevState: AuthActionResult | null,
  formData: FormData
): Promise<AuthActionResult> {
  const email = (formData.get('email') as string)?.trim() || '';
  const password = (formData.get('password') as string) || '';

  if (!email || !password) {
    return {
      success: false,
      error: 'Please enter both your email address and password.',
    };
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    return {
      success: false,
      error: 'Please enter a valid email address.',
    };
  }

  try {
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data: authData, error: authError } =
      await supabase.auth.signInWithPassword({
        email,
        password,
      });

    if (authError || !authData.user) {
      return {
        success: false,
        error:
          authError?.message === 'Invalid login credentials'
            ? 'Invalid email or password. Please verify and try again.'
            : authError?.message || 'Invalid email or password. Please try again.',
      };
    }

    const userId = authData.user.id;

    const { data: profile, error: profileError } = await fetchUserProfileById<{
      id: string;
      role: string;
      full_name: string;
      store_id: string | null;
      is_active?: boolean;
    }>(supabase, userId, LOGIN_PROFILE_COLUMNS, LOGIN_PROFILE_LEGACY_COLUMNS);

    if (profileError) {
      console.error('[loginOwnerAction] Profile lookup failed:', {
        code: profileError.code,
        message: profileError.message,
      });
      await supabase.auth.signOut();
      return {
        success: false,
        error: 'Unable to verify account profile. Please try again or contact administration.',
      };
    }

    if (!profile) {
      await supabase.auth.signOut();
      return {
        success: false,
        error: 'Account profile not found. Please contact administration.',
      };
    }

    if (profile.is_active === false) {
      await supabase.auth.signOut();
      return {
        success: false,
        error: 'This account has been deactivated by the store owner.',
      };
    }

    if (profile.role !== 'owner') {
      await supabase.auth.signOut();
      return {
        success: false,
        error:
          'Access denied: This login is reserved for Owners only. Staff members please use the Staff Terminal.',
      };
    }

    if (!profile.store_id) {
      await supabase.auth.signOut();
      return {
        success: false,
        error:
          'Owner account is not assigned to a store. Please contact administration.',
      };
    }

    // Clear any stale staff PIN cookie so browser holds a single clean owner identity
    await revokeAndClearExistingStaffCookie(cookieStore, 'SUPERSEDED_BY_OWNER_LOGIN');

    return { success: true };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'An unexpected server error occurred during authentication. Please try again.',
    };
  }
}

/**
 * Server-side Staff Employee Code + PIN authentication handler.
 * Verifies employee code + PIN server-side via scrypt + database-backed opaque session.
 */
export async function loginStaffPinAction(
  prevState: AuthActionResult | null,
  formData: FormData
): Promise<AuthActionResult> {
  const employeeCode =
    ((formData.get('employeeCode') ?? formData.get('cashierCode')) as string) || '';
  const pin = (formData.get('pin') as string) || '';

  const meta = await getClientMetadata();
  const result = await authenticateStaffWithPin({
    employeeCode,
    pin,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  if (!result.success) {
    return {
      success: false,
      error: result.error,
    };
  }

  try {
    const cookieStore = await cookies();
    // Sign out any prior Supabase session to prevent ambiguous dual-session state
    try {
      const supabase = createClient(cookieStore);
      await supabase.auth.signOut();
    } catch {
      // Ignore if no Supabase session existed
    }

    cookieStore.set(
      STAFF_SESSION_COOKIE_NAME,
      result.rawToken,
      getStaffSessionCookieOptions()
    );

    return {
      success: true,
      staff: {
        id: result.session.staffMemberId,
        fullName: result.session.fullName,
        employeeCode: result.session.employeeCode,
        storeId: result.session.storeId,
        role: 'staff',
      },
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to establish staff session. Please try again.',
    };
  }
}

/**
 * Legacy Supabase email/password staff login handler (kept for compatibility with
 * existing Supabase-backed staff accounts and automated tests).
 */
export async function loginStaffAction(
  prevState: AuthActionResult | null,
  formData: FormData
): Promise<AuthActionResult> {
  const email = (formData.get('email') as string)?.trim() || '';
  const password = (formData.get('password') as string) || '';

  if (!email || !password) {
    return {
      success: false,
      error: 'Please enter both your email address and password.',
    };
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    return {
      success: false,
      error: 'Please enter a valid email address.',
    };
  }

  try {
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data: authData, error: authError } =
      await supabase.auth.signInWithPassword({
        email,
        password,
      });

    if (authError || !authData.user) {
      return {
        success: false,
        error:
          authError?.message === 'Invalid login credentials'
            ? 'Invalid email or password. Please verify and try again.'
            : authError?.message || 'Invalid email or password. Please try again.',
      };
    }

    const { data: profile, error: profileError } = await fetchUserProfileById<{
      id: string;
      role: string;
      full_name: string;
      store_id: string | null;
      is_active?: boolean;
    }>(
      supabase,
      authData.user.id,
      LOGIN_PROFILE_COLUMNS,
      LOGIN_PROFILE_LEGACY_COLUMNS
    );

    if (profileError) {
      console.error('[loginStaffAction] Profile lookup failed:', {
        code: profileError.code,
        message: profileError.message,
      });
      await supabase.auth.signOut();
      return {
        success: false,
        error: 'Unable to verify account profile. Please try again or contact administration.',
      };
    }

    if (!profile) {
      await supabase.auth.signOut();
      return {
        success: false,
        error: 'Account profile not found. Please contact administration.',
      };
    }

    if (profile.is_active === false) {
      await supabase.auth.signOut();
      return {
        success: false,
        error: 'This staff account has been deactivated. Please contact the store owner.',
      };
    }

    if (profile.role !== 'staff' && profile.role !== 'owner') {
      await supabase.auth.signOut();
      return {
        success: false,
        error: 'Access denied: Account role is not authorized for Staff POS access.',
      };
    }

    return { success: true };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'An unexpected server error occurred during authentication. Please try again.',
    };
  }
}

/**
 * Server-side logout handler for owner sessions.
 */
export async function logoutOwnerAction(): Promise<void> {
  try {
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);
    await supabase.auth.signOut();
    await revokeAndClearExistingStaffCookie(cookieStore, 'OWNER_LOGOUT');
  } catch (err) {
    console.error('Logout error:', err);
  }
  redirect('/owner/login');
}

/**
 * Server-side logout handler for Staff POS sessions (PIN or owner-on-POS).
 */
export async function logoutStaffAction(): Promise<void> {
  try {
    const cookieStore = await cookies();
    await revokeAndClearExistingStaffCookie(cookieStore, 'USER_LOGOUT');
    try {
      const supabase = createClient(cookieStore);
      await supabase.auth.signOut();
    } catch {
      // Ignore if no Supabase session existed
    }
  } catch (err) {
    console.error('Staff logout error:', err);
  }
  redirect('/owner/login?mode=staff');
}
