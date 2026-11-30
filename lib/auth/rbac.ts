import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { User } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabase/server';
import {
  getCurrentStaffSession,
  type VerifiedStaffSession,
} from '@/lib/auth/staff-session';
import {
  RBAC_PROFILE_COLUMNS,
  RBAC_PROFILE_LEGACY_COLUMNS,
  fetchUserProfileById,
} from '@/lib/auth/profile-lookup';

export type UserRole = 'owner' | 'staff';
export type AuthType = 'supabase' | 'staff_pin';

export const VALID_ROLES: readonly UserRole[] = ['owner', 'staff'] as const;

export interface UserProfile {
  id: string;
  store_id: string | null;
  role: UserRole;
  full_name: string;
  cashier_code: string | null;
  is_active?: boolean;
  deactivated_at?: string | null;
  deactivated_by?: string | null;
  pin_hash?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface StaffAuthContext {
  user: User;
  profile: UserProfile;
  authType: AuthType;
  staffSession?: VerifiedStaffSession;
}

export class AuthError extends Error {
  constructor(message: string, public readonly statusCode: number = 401) {
    super(message);
    this.name = 'AuthError';
  }
}

export class AuthenticationRequiredError extends AuthError {
  constructor(message = 'Authentication required. Please sign in to continue.') {
    super(message, 401);
    this.name = 'AuthenticationRequiredError';
  }
}

export class ForbiddenRoleError extends AuthError {
  constructor(message = 'Forbidden: your role does not have permission to perform this operation.') {
    super(message, 403);
    this.name = 'ForbiddenRoleError';
  }
}

export class ProfileNotFoundError extends AuthError {
  constructor(message = 'Account profile not found. Please contact administration.') {
    super(message, 403);
    this.name = 'ProfileNotFoundError';
  }
}

export class InvalidRoleError extends AuthError {
  constructor(message = 'Account has an invalid or unrecognized role.') {
    super(message, 403);
    this.name = 'InvalidRoleError';
  }
}

export interface RequireRoleOptions {
  redirectUrl?: string;
  unauthorizedRedirectUrl?: string;
}

/**
 * Retrieves the currently authenticated Supabase user.
 * Returns null if no active session or on error.
 */
export async function getCurrentUser(): Promise<User | null> {
  try {
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser();

    if (error || !user) {
      return null;
    }
    return user;
  } catch {
    return null;
  }
}

/**
 * Retrieves the profile of the currently authenticated user from public.profiles.
 * Falls back to an active staff PIN session if no Supabase Auth user is signed in.
 */
export async function getCurrentProfile(): Promise<UserProfile | null> {
  try {
    const user = await getCurrentUser();
    if (!user) {
      const staffSession = await getCurrentStaffSession();
      if (!staffSession) return null;
      return {
        id: staffSession.staffMemberId,
        store_id: staffSession.storeId,
        role: 'staff',
        full_name: staffSession.fullName,
        cashier_code: staffSession.employeeCode,
        is_active: true,
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data: profile, error } = await fetchUserProfileById<UserProfile>(
      supabase,
      user.id,
      RBAC_PROFILE_COLUMNS,
      RBAC_PROFILE_LEGACY_COLUMNS
    );

    if (error || !profile) {
      return null;
    }

    if (profile.is_active === false) {
      return null;
    }

    if (!VALID_ROLES.includes(profile.role as UserRole)) {
      return null;
    }

    return profile;
  } catch {
    return null;
  }
}

/**
 * Ensures a Supabase Auth user is authenticated.
 * Throws AuthenticationRequiredError or redirects if redirectUrl is supplied.
 */
export async function requireAuthenticatedUser(
  options?: RequireRoleOptions
): Promise<{ user: User }> {
  const user = await getCurrentUser();
  if (!user) {
    if (options?.redirectUrl) {
      redirect(options.redirectUrl);
    }
    throw new AuthenticationRequiredError();
  }
  return { user };
}

async function verifySupabaseUserRole(
  user: User,
  allowedRoles: UserRole | UserRole[],
  options?: RequireRoleOptions
): Promise<{ user: User; profile: UserProfile }> {
  const cookieStore = await cookies();
  const supabase = createClient(cookieStore);

  const { data: profile, error } = await fetchUserProfileById<UserProfile>(
    supabase,
    user.id,
    RBAC_PROFILE_COLUMNS,
    RBAC_PROFILE_LEGACY_COLUMNS
  );

  if (error || !profile) {
    if (options?.unauthorizedRedirectUrl || options?.redirectUrl) {
      redirect(options.unauthorizedRedirectUrl || options.redirectUrl!);
    }
    throw new ProfileNotFoundError();
  }

  if (profile.is_active === false) {
    if (options?.unauthorizedRedirectUrl || options?.redirectUrl) {
      redirect(options.unauthorizedRedirectUrl || options.redirectUrl!);
    }
    throw new ForbiddenRoleError(
      'Forbidden: Your account has been deactivated. Please contact the store owner.'
    );
  }

  if (!VALID_ROLES.includes(profile.role as UserRole)) {
    if (options?.unauthorizedRedirectUrl || options?.redirectUrl) {
      redirect(options.unauthorizedRedirectUrl || options.redirectUrl!);
    }
    throw new InvalidRoleError(`Invalid role: ${profile.role}`);
  }

  const rolesArray = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];
  if (!rolesArray.includes(profile.role as UserRole)) {
    if (options?.unauthorizedRedirectUrl || options?.redirectUrl) {
      redirect(options.unauthorizedRedirectUrl || options.redirectUrl!);
    }
    throw new ForbiddenRoleError(
      `Forbidden: Access denied: required role ${rolesArray.join(' or ')}, but user has ${profile.role}`
    );
  }

  return { user, profile: profile as UserProfile };
}

/**
 * Enforces that the current authenticated Supabase user has one of the allowed roles.
 * Resolves identity and role strictly on the server from public.profiles.
 */
export async function requireRole(
  allowedRoles: UserRole | UserRole[],
  options?: RequireRoleOptions
): Promise<{ user: User; profile: UserProfile }> {
  const user = await getCurrentUser();
  if (!user) {
    if (options?.redirectUrl) {
      redirect(options.redirectUrl);
    }
    throw new AuthenticationRequiredError();
  }

  return verifySupabaseUserRole(user, allowedRoles, options);
}

/**
 * Enforces that the current user has an active Supabase Auth 'owner' profile.
 * Never accepts staff PIN sessions.
 */
export async function requireOwner(
  options?: RequireRoleOptions
): Promise<{ user: User; profile: UserProfile }> {
  const user = await getCurrentUser();
  if (!user) {
    const staffSession = await getCurrentStaffSession();
    if (staffSession) {
      if (options?.unauthorizedRedirectUrl || options?.redirectUrl) {
        redirect(options.unauthorizedRedirectUrl || options.redirectUrl!);
      }
      throw new ForbiddenRoleError(
        'Forbidden: Access denied: required role owner, but user has staff'
      );
    }
    if (options?.redirectUrl) {
      redirect(options.redirectUrl);
    }
    throw new AuthenticationRequiredError();
  }

  return verifySupabaseUserRole(user, 'owner', options);
}

/**
 * Enforces that the current owner is active and assigned to the target store.
 */
export async function requireOwnerStoreAccess(
  targetStoreId: string,
  options?: RequireRoleOptions
): Promise<{ user: User; profile: UserProfile }> {
  const auth = await requireOwner(options);
  if (!auth.profile.store_id || auth.profile.store_id !== targetStoreId) {
    if (options?.unauthorizedRedirectUrl || options?.redirectUrl) {
      redirect(options.unauthorizedRedirectUrl || options.redirectUrl!);
    }
    throw new ForbiddenRoleError(
      'Forbidden: Owner does not have access to the requested store.'
    );
  }
  return auth;
}

/**
 * Enforces that the current actor is either:
 * 1. An active Supabase Auth 'staff' or 'owner' profile, OR
 * 2. A verified database-backed Staff PIN session (employee code + PIN).
 */
export async function requireStaff(
  options?: RequireRoleOptions
): Promise<StaffAuthContext> {
  const user = await getCurrentUser();
  if (user) {
    const res = await verifySupabaseUserRole(user, ['staff', 'owner'], options);
    return {
      user: res.user,
      profile: res.profile,
      authType: 'supabase',
    };
  }

  const staffSession = await getCurrentStaffSession();
  if (staffSession) {
    return {
      authType: 'staff_pin',
      user: { id: staffSession.staffMemberId } as User,
      profile: {
        id: staffSession.staffMemberId,
        store_id: staffSession.storeId,
        role: 'staff',
        full_name: staffSession.fullName,
        cashier_code: staffSession.employeeCode,
        is_active: true,
      },
      staffSession,
    };
  }

  if (options?.redirectUrl) {
    redirect(options.redirectUrl);
  }
  throw new AuthenticationRequiredError();
}

/**
 * Enforces store isolation for staff actors (and owners when store-scoped).
 */
export function assertStoreIsolation(
  actor: { profile: UserProfile },
  targetStoreId: string
): void {
  if (
    actor.profile.role === 'staff' &&
    (!actor.profile.store_id || actor.profile.store_id !== targetStoreId)
  ) {
    throw new ForbiddenRoleError(
      'Forbidden: Staff member is not authorized to access another store.'
    );
  }
}
