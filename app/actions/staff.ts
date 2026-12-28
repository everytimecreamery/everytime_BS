'use server';

import { cookies } from 'next/headers';
import { createClient } from '@/utils/supabase/server';
import type { Database } from '@/lib/supabase/database.types';
import { AuthError, requireOwner } from '@/lib/auth/rbac';
import { hashPin, validatePinFormat } from '@/lib/auth/pin';

export interface StaffMemberRecord {
  id: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  store_id: string;
  cashier_code: string;
  is_active: boolean;
  pin_updated_at?: string | null;
  last_login_at?: string | null;
  has_pin?: boolean;
  created_at: string;
  updated_at: string;
}

export interface StaffStoreOption {
  id: string;
  name: string;
}

export interface StaffActionResult<T = any> {
  success: boolean;
  error?: string;
  data?: T;
}

export interface CreateStaffMemberInput {
  fullName: string;
  email?: string | null;
  phone?: string | null;
  cashierCode: string;
  pin?: string | null;
}

export interface SaveStaffMemberInput extends CreateStaffMemberInput {
  storeId?: string | null;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CASHIER_CODE_REGEX = /^[A-Za-z0-9_-]{1,20}$/;
const PHONE_ALLOWED_REGEX = /^[0-9+\-()\s]{7,30}$/;

const STAFF_MEMBER_COLUMNS =
  'id, full_name, email, phone, store_id, cashier_code, is_active, pin_updated_at, last_login_at, created_at, updated_at';

interface SupabaseDiagnosticError {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}

function sanitizeDiagnosticField(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Redact any accidental hash or JWT/token material before dev logging
  return value
    .replace(/scrypt\$[^\s'"`]+/gi, '[REDACTED_HASH]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_TOKEN]')
    .replace(/sb_(?:secret|publishable)_[A-Za-z0-9_-]+/g, '[REDACTED_KEY]');
}

function getConfiguredSupabaseOrigin(): string | null {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

/**
 * Temporary development-only diagnostic logger for Supabase errors.
 * Records only error code, message, details, hint, and Supabase origin.
 * Never logs passwords, PINs, tokens, hashes, or secrets.
 */
function logStaffSupabaseErrorDev(
  operation: string,
  error: SupabaseDiagnosticError | null | undefined
): void {
  if (process.env.NODE_ENV !== 'development' || !error) {
    return;
  }
  console.error(`[staff-actions:${operation}] Supabase error`, {
    code: typeof error.code === 'string' ? error.code : null,
    message: sanitizeDiagnosticField(error.message),
    details: sanitizeDiagnosticField(error.details),
    hint: sanitizeDiagnosticField(error.hint),
    supabaseOrigin: getConfiguredSupabaseOrigin(),
  });
}

function sanitizeStaffRecord(
  row: Record<string, any>,
  pinUpdatedOverride?: string | null
): StaffMemberRecord {
  const pinUpdatedAt =
    pinUpdatedOverride !== undefined
      ? pinUpdatedOverride
      : (row.pin_updated_at ?? null);
  return {
    id: row.id,
    full_name: row.full_name,
    email: row.email ?? null,
    phone: row.phone ?? null,
    store_id: row.store_id,
    cashier_code: row.cashier_code,
    is_active: Boolean(row.is_active),
    pin_updated_at: pinUpdatedAt,
    last_login_at: row.last_login_at ?? null,
    has_pin: Boolean(pinUpdatedAt),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function validateAndNormalizeStaffInput(input: CreateStaffMemberInput):
  | {
    ok: true;
    value: {
      full_name: string;
      email: string | null;
      phone: string | null;
      cashier_code: string;
    };
  }
  | { ok: false; error: string } {
  const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  if (!fullName) {
    return { ok: false, error: 'Employee full name is required.' };
  }
  if (fullName.length > 120) {
    return { ok: false, error: 'Employee full name must be 120 characters or fewer.' };
  }

  const rawEmail = typeof input.email === 'string' ? input.email.trim() : '';
  let normalizedEmail: string | null = null;
  if (rawEmail) {
    if (rawEmail.length > 254 || !EMAIL_REGEX.test(rawEmail)) {
      return { ok: false, error: 'Please enter a valid email address.' };
    }
    normalizedEmail = rawEmail.toLowerCase();
  }

  const rawPhone = typeof input.phone === 'string' ? input.phone.trim() : '';
  let normalizedPhone: string | null = null;
  if (rawPhone) {
    const digitCount = rawPhone.replace(/\D/g, '').length;
    if (!PHONE_ALLOWED_REGEX.test(rawPhone) || digitCount < 7 || digitCount > 15) {
      return {
        ok: false,
        error: 'Contact number must contain 7 to 15 digits (spaces, +, -, parentheses allowed).',
      };
    }
    normalizedPhone = rawPhone;
  }

  const rawCode = typeof input.cashierCode === 'string' ? input.cashierCode.trim() : '';
  if (!rawCode) {
    return { ok: false, error: 'Cashier code is required.' };
  }
  if (!CASHIER_CODE_REGEX.test(rawCode)) {
    return {
      ok: false,
      error:
        'Cashier code must be 1–20 characters using only letters, numbers, hyphens, or underscores.',
    };
  }
  const normalizedCode = rawCode.toUpperCase();

  return {
    ok: true,
    value: {
      full_name: fullName,
      email: normalizedEmail,
      phone: normalizedPhone,
      cashier_code: normalizedCode,
    },
  };
}

/**
 * Resolves the single eligible shop store strictly on the server.
 * Validates that exactly one store exists and aligns with the authenticated
 * owner's store association when present.
 */
async function resolveSingleStoreId(
  supabase: any,
  ownerStoreId?: string | null
): Promise<{ ok: true; storeId: string } | { ok: false; error: string }> {
  const { data: stores, error } = await supabase
    .from('stores')
    .select('id')
    .limit(2);

  if (error) {
    logStaffSupabaseErrorDev('resolveSingleStoreId', error);
    return {
      ok: false,
      error: 'Unable to verify store configuration. Please try again.',
    };
  }

  const eligibleStores = Array.isArray(stores)
    ? stores.filter(
        (store: { id?: unknown }) =>
          typeof store?.id === 'string' && UUID_REGEX.test(store.id.trim())
      )
    : [];

  if (eligibleStores.length === 0) {
    return {
      ok: false,
      error:
        'No eligible store is configured. Please configure the shop store before adding employees.',
    };
  }

  if (eligibleStores.length > 1) {
    return {
      ok: false,
      error:
        'Multiple eligible stores are configured. Unable to automatically assign a store in single-store mode.',
    };
  }

  const resolvedStoreId = eligibleStores[0].id.trim();

  if (ownerStoreId) {
    const normalizedOwnerStoreId = ownerStoreId.trim();
    if (
      !UUID_REGEX.test(normalizedOwnerStoreId) ||
      normalizedOwnerStoreId !== resolvedStoreId
    ) {
      return {
        ok: false,
        error:
          'Your owner account is not associated with the configured store. Please contact administration.',
      };
    }
    return { ok: true, storeId: normalizedOwnerStoreId };
  }

  return { ok: true, storeId: resolvedStoreId };
}

async function verifyStoreExists(supabase: any, storeId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('stores')
    .select('id')
    .eq('id', storeId)
    .maybeSingle();

  if (error) {
    return 'Unable to verify store configuration. Please try again.';
  }
  if (!data) {
    return 'Assigned store does not exist.';
  }
  return null;
}

async function checkDuplicateCashierCode(
  supabase: any,
  cashierCode: string,
  excludeEmployeeId?: string
): Promise<string | null> {
  let query = supabase
    .from('staff_members')
    .select('id, cashier_code')
    .eq('cashier_code', cashierCode);

  if (excludeEmployeeId && typeof query.neq === 'function') {
    query = query.neq('id', excludeEmployeeId);
  }

  const { data, error } = await query;
  if (error) {
    logStaffSupabaseErrorDev('checkDuplicateCashierCode', error);
    return 'Unable to verify cashier code uniqueness. Please try again.';
  }
  const conflict = (data || []).find(
    (row: { id: string; cashier_code: string }) =>
      row.id !== excludeEmployeeId &&
      row.cashier_code?.trim().toUpperCase() === cashierCode
  );
  if (conflict) {
    return `Cashier code "${cashierCode}" is already assigned to another employee.`;
  }
  return null;
}

function mapStaffDbError(error: any, fallback: string): string {
  if (
    error?.code === '23505' ||
    /unique constraint|duplicate key|idx_staff_members_unique_cashier_code/i.test(
      error?.message || ''
    )
  ) {
    return 'This cashier code is already assigned to another employee.';
  }
  if (error?.code === '23503' || /foreign key constraint/i.test(error?.message || '')) {
    return 'The configured store could not be found. Please contact administration.';
  }
  if (error?.code === '23514' || /check constraint/i.test(error?.message || '')) {
    return 'Invalid employee information provided. Please check your inputs and try again.';
  }
  return fallback;
}

function mapUnexpectedActionError(err: unknown, fallback: string): string {
  if (err instanceof AuthError) {
    return err.message;
  }
  return fallback;
}

/**
 * Owner-only Server Action to load stores and employee records.
 */
export async function listStaffManagementDataAction(): Promise<
  StaffActionResult<{
    stores: StaffStoreOption[];
    staffMembers: StaffMemberRecord[];
  }>
> {
  try {
    await requireOwner();
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const [storesRes, staffRes] = await Promise.all([
      supabase
        .from('stores')
        .select('id, name')
        .order('created_at', { ascending: true }),
      supabase
        .from('staff_members')
        .select(STAFF_MEMBER_COLUMNS)
        .order('is_active', { ascending: false })
        .order('full_name', { ascending: true }),
    ]);

    if (storesRes.error) {
      logStaffSupabaseErrorDev('listStaffManagementData.stores', storesRes.error);
      return { success: false, error: 'Failed to load store configuration.' };
    }
    if (staffRes.error) {
      logStaffSupabaseErrorDev('listStaffManagementData.staffMembers', staffRes.error);
      return { success: false, error: 'Failed to load employee records.' };
    }

    return {
      success: true,
      data: {
        stores: storesRes.data || [],
        staffMembers: (staffRes.data || []).map((row: Record<string, any>) =>
          sanitizeStaffRecord(row)
        ),
      },
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: mapUnexpectedActionError(err, 'Failed to load employee records.'),
    };
  }
}

/**
 * Owner-only Server Action to create a new employee record (with optional initial PIN).
 * Automatically resolves and validates the single configured shop store on the server;
 * any client-supplied store ID is ignored.
 */
export async function createStaffMemberAction(
  input: CreateStaffMemberInput
): Promise<StaffActionResult<StaffMemberRecord>> {
  try {
    const { profile: ownerProfile } = await requireOwner();

    const parsed = validateAndNormalizeStaffInput(input);
    if (!parsed.ok) {
      return { success: false, error: parsed.error };
    }

    const rawPin = typeof input.pin === 'string' ? input.pin : '';
    let initialPinHash: string | null = null;
    if (rawPin.length > 0) {
      const pinCheck = validatePinFormat(rawPin);
      if (!pinCheck.valid) {
        return { success: false, error: pinCheck.error };
      }
      initialPinHash = hashPin(pinCheck.pin);
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const storeResolution = await resolveSingleStoreId(
      supabase,
      ownerProfile.store_id
    );
    if (!storeResolution.ok) {
      return { success: false, error: storeResolution.error };
    }

    const dupError = await checkDuplicateCashierCode(supabase, parsed.value.cashier_code);
    if (dupError) {
      return { success: false, error: dupError };
    }

    const { data, error } = await supabase
      .from('staff_members')
      .insert({
        ...parsed.value,
        store_id: storeResolution.storeId,
        is_active: true,
      })
      .select(STAFF_MEMBER_COLUMNS)
      .single();

    if (error || !data) {
      logStaffSupabaseErrorDev('createStaffMember.insert', error);
      return {
        success: false,
        error: mapStaffDbError(error, 'Failed to add employee record.'),
      };
    }

    let pinUpdatedAt: string | null = data.pin_updated_at ?? null;
    if (initialPinHash) {
      const { data: pinData, error: pinErr } = await supabase.rpc(
        'set_staff_member_pin',
        {
          p_staff_member_id: data.id,
          p_pin_hash: initialPinHash,
        }
      );

      if (pinErr) {
        logStaffSupabaseErrorDev('createStaffMember.setPin', pinErr);
        return {
          success: false,
          error:
            'Employee created, but failed to initialize POS PIN. Please set the PIN from the employee list.',
        };
      }
      pinUpdatedAt =
        pinData &&
        typeof pinData === 'object' &&
        !Array.isArray(pinData) &&
        typeof pinData.pin_updated_at === 'string'
          ? pinData.pin_updated_at
          : new Date().toISOString();
    }

    return {
      success: true,
      data: sanitizeStaffRecord(data, pinUpdatedAt),
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: mapUnexpectedActionError(err, 'Failed to add employee record.'),
    };
  }
}

/**
 * Owner-only Server Action to update an existing employee record.
 * Preserves the employee's existing store_id unless an explicit storeId is supplied.
 */
export async function updateStaffMemberAction(
  employeeId: string,
  input: SaveStaffMemberInput
): Promise<StaffActionResult<StaffMemberRecord>> {
  try {
    await requireOwner();

    const targetId = typeof employeeId === 'string' ? employeeId.trim() : '';
    if (!targetId || !UUID_REGEX.test(targetId)) {
      return { success: false, error: 'A valid employee ID is required.' };
    }

    const parsed = validateAndNormalizeStaffInput(input);
    if (!parsed.ok) {
      return { success: false, error: parsed.error };
    }

    const explicitStoreId =
      typeof input.storeId === 'string' ? input.storeId.trim() : '';
    if (explicitStoreId && !UUID_REGEX.test(explicitStoreId)) {
      return { success: false, error: 'Assigned store selection is invalid.' };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data: existing, error: lookupError } = await supabase
      .from('staff_members')
      .select('id')
      .eq('id', targetId)
      .maybeSingle();

    if (lookupError) {
      return { success: false, error: 'Failed to load employee record.' };
    }
    if (!existing) {
      return { success: false, error: 'Employee record not found.' };
    }

    if (explicitStoreId) {
      const storeError = await verifyStoreExists(supabase, explicitStoreId);
      if (storeError) {
        return { success: false, error: storeError };
      }
    }

    const dupError = await checkDuplicateCashierCode(
      supabase,
      parsed.value.cashier_code,
      targetId
    );
    if (dupError) {
      return { success: false, error: dupError };
    }

    const updatePayload: Database['public']['Tables']['staff_members']['Update'] = {
      ...parsed.value,
      ...(explicitStoreId ? { store_id: explicitStoreId } : {}),
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await supabase
      .from('staff_members')
      .update(updatePayload)
      .eq('id', targetId)
      .select(STAFF_MEMBER_COLUMNS)
      .single();

    if (error || !data) {
      return {
        success: false,
        error: mapStaffDbError(error, 'Failed to update employee record.'),
      };
    }

    return { success: true, data: sanitizeStaffRecord(data) };
  } catch (err: unknown) {
    return {
      success: false,
      error: mapUnexpectedActionError(err, 'Failed to update employee record.'),
    };
  }
}

/**
 * Owner-only Server Action to activate or deactivate an employee record.
 */
export async function setStaffMemberActiveAction(
  employeeId: string,
  isActive: boolean
): Promise<StaffActionResult<StaffMemberRecord>> {
  try {
    await requireOwner();

    const targetId = typeof employeeId === 'string' ? employeeId.trim() : '';
    if (!targetId || !UUID_REGEX.test(targetId)) {
      return { success: false, error: 'A valid employee ID is required.' };
    }
    if (typeof isActive !== 'boolean') {
      return { success: false, error: 'Active status must be a boolean.' };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data: existing, error: lookupError } = await supabase
      .from('staff_members')
      .select(STAFF_MEMBER_COLUMNS)
      .eq('id', targetId)
      .maybeSingle();

    if (lookupError) {
      return { success: false, error: 'Failed to load employee record.' };
    }
    if (!existing) {
      return { success: false, error: 'Employee record not found.' };
    }

    const { data, error } = await supabase
      .from('staff_members')
      .update({
        is_active: isActive,
        updated_at: new Date().toISOString(),
      })
      .eq('id', targetId)
      .select(STAFF_MEMBER_COLUMNS)
      .single();

    if (error || !data) {
      return {
        success: false,
        error: 'Failed to update employee status.',
      };
    }

    return { success: true, data: sanitizeStaffRecord(data) };
  } catch (err: unknown) {
    return {
      success: false,
      error: mapUnexpectedActionError(err, 'Failed to update employee status.'),
    };
  }
}

/**
 * Owner-only Server Action to securely set or rotate a staff member's POS PIN.
 * Plaintext PIN is hashed via scrypt and sent to the owner-only set_staff_member_pin RPC.
 * Never returns or exposes pin_hash.
 */
export async function setStaffMemberPinAction(
  employeeId: string,
  pin: string
): Promise<StaffActionResult<{ staff_member_id: string; pin_updated_at: string }>> {
  try {
    await requireOwner();

    const targetId = typeof employeeId === 'string' ? employeeId.trim() : '';
    if (!targetId || !UUID_REGEX.test(targetId)) {
      return { success: false, error: 'A valid employee ID is required.' };
    }

    const pinCheck = validatePinFormat(pin);
    if (!pinCheck.valid) {
      return { success: false, error: pinCheck.error };
    }

    const pinHash = hashPin(pinCheck.pin);

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc('set_staff_member_pin', {
      p_staff_member_id: targetId,
      p_pin_hash: pinHash,
    });

    if (error) {
      return {
        success: false,
        error: 'Failed to update employee PIN.',
      };
    }

    return {
      success: true,
      data: {
        staff_member_id: targetId,
        pin_updated_at:
          data &&
          typeof data === 'object' &&
          !Array.isArray(data) &&
          typeof data.pin_updated_at === 'string'
            ? data.pin_updated_at
            : new Date().toISOString(),
      },
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: mapUnexpectedActionError(err, 'Failed to update employee PIN.'),
    };
  }
}
