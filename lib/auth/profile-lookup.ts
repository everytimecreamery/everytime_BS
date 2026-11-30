/**
 * RLS-enforced profile lookup helper with narrow schema-compatibility fallback.
 *
 * Security invariants:
 * - Always executes against the caller's session-bound Supabase client (full RLS).
 * - Never uses SUPABASE_SERVICE_ROLE_KEY or bypasses RLS.
 * - Only retries without `is_active` when Postgres/PostgREST explicitly reports
 *   that `profiles.is_active` does not yet exist in the database schema
 *   (SQLSTATE 42703 / PostgREST PGRST204 mentioning `is_active`).
 * - Any other database, RLS, or permission error fails closed immediately.
 */

export interface ProfileLookupError {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}

export interface ProfileQueryResponse<T = Record<string, unknown>> {
  data: T | null;
  error?: ProfileLookupError | null;
}

export interface ProfileLookupClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: any) => any;
}

interface ProfileQueryBuilder {
  select: (columns: string) => {
    eq: (column: 'id', value: string) => {
      maybeSingle: () => PromiseLike<ProfileQueryResponse<unknown>>;
    };
  };
}

export interface ProfileLookupResult<T> {
  data: T | null;
  error: ProfileLookupError | null;
  usedLegacySchemaFallback: boolean;
}

export const LOGIN_PROFILE_COLUMNS = 'id, role, full_name, store_id, is_active';
export const LOGIN_PROFILE_LEGACY_COLUMNS = 'id, role, full_name, store_id';

export const RBAC_PROFILE_COLUMNS =
  'id, store_id, role, full_name, cashier_code, is_active, created_at, updated_at';
export const RBAC_PROFILE_LEGACY_COLUMNS =
  'id, store_id, role, full_name, cashier_code, created_at, updated_at';

export const MIDDLEWARE_PROFILE_COLUMNS = 'role, is_active';
export const MIDDLEWARE_PROFILE_LEGACY_COLUMNS = 'role';

/**
 * Returns true ONLY when Postgres or PostgREST explicitly reports that the
 * `is_active` column does not exist on `public.profiles` (i.e., before
 * migration 20261122000007_staff_onboarding_and_discount_bounds.sql is applied).
 */
export function isMissingIsActiveColumnError(
  error: ProfileLookupError | null | undefined
): boolean {
  if (!error) return false;
  const code = typeof error.code === 'string' ? error.code : '';
  const message = typeof error.message === 'string' ? error.message : '';
  if (code !== '42703' && code !== 'PGRST204') {
    return false;
  }
  return /\bis_active\b/i.test(message);
}

/**
 * Fetches a user's profile row by authoritative Auth UID (`auth.users.id`)
 * using the caller's RLS-enforced Supabase client.
 */
export async function fetchUserProfileById<T extends object>(
  supabase: ProfileLookupClient,
  userId: string,
  columns: string,
  legacyColumns: string
): Promise<ProfileLookupResult<T>> {
  const primary = await (supabase.from('profiles') as ProfileQueryBuilder)
    .select(columns)
    .eq('id', userId)
    .maybeSingle();

  const primaryError = primary.error ?? null;

  if (!primaryError) {
    return {
      data: (primary.data as T | null) ?? null,
      error: null,
      usedLegacySchemaFallback: false,
    };
  }

  if (!isMissingIsActiveColumnError(primaryError)) {
    return {
      data: null,
      error: primaryError,
      usedLegacySchemaFallback: false,
    };
  }

  const fallback = await (supabase.from('profiles') as ProfileQueryBuilder)
    .select(legacyColumns)
    .eq('id', userId)
    .maybeSingle();

  const fallbackError = fallback.error ?? null;

  if (fallbackError || !fallback.data) {
    return {
      data: null,
      error: fallbackError,
      usedLegacySchemaFallback: true,
    };
  }

  return {
    data: {
      ...(fallback.data as Record<string, unknown>),
      is_active: true,
    } as unknown as T,
    error: null,
    usedLegacySchemaFallback: true,
  };
}
