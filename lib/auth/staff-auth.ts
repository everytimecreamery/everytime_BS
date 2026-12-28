import { createServerAdminClient } from '@/lib/supabase/server';
import {
  normalizeEmployeeCode,
  validatePinFormat,
  verifyPinConstantTime,
} from '@/lib/auth/pin';
import {
  MAX_CODE_FAILURES,
  MAX_IP_FAILURES,
  LOCKOUT_MS,
  checkMemoryRateLimit,
  recordMemoryAuthAttempt,
  checkPersistentRateLimit,
  recordPersistentAuthAttempt,
} from '@/lib/auth/rate-limit';
import {
  createStaffSession,
  type VerifiedStaffSession,
} from '@/lib/auth/staff-session';
import {
  activateBillingForStaffPin,
  type AutoBillingActivationResult,
} from '@/lib/billing/auto-activate';

const GENERIC_STAFF_AUTH_ERROR = 'Invalid employee code or PIN.';
const RATE_LIMIT_STAFF_AUTH_ERROR =
  'Too many failed login attempts. Please wait 15 minutes before trying again.';

export type StaffAuthResult =
  | {
      success: true;
      rawToken: string;
      session: VerifiedStaffSession;
      billingActivation: AutoBillingActivationResult;
    }
  | {
      success: false;
      code: 'VALIDATION_ERROR' | 'INVALID_CREDENTIALS' | 'RATE_LIMITED' | 'SERVER_ERROR';
      error: string;
    };

/**
 * Authenticates a staff member using Employee Code + PIN completely server-side.
 * - Never reveals whether an employee code exists or is deactivated.
 * - Performs constant-time scrypt verification even on unknown/inactive accounts.
 * - Enforces sliding-window rate limiting and persistent account lockout.
 */
export async function authenticateStaffWithPin(input: {
  employeeCode: string;
  pin: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  validatedTerminalId?: string | null;
}): Promise<StaffAuthResult> {
  const codeCheck = normalizeEmployeeCode(input.employeeCode);
  if (!codeCheck.valid) {
    return {
      success: false,
      code: 'VALIDATION_ERROR',
      error: codeCheck.error,
    };
  }

  const pinCheck = validatePinFormat(input.pin);
  if (!pinCheck.valid) {
    return {
      success: false,
      code: 'VALIDATION_ERROR',
      error: pinCheck.error,
    };
  }

  const normalizedCode = codeCheck.code;
  const pin = pinCheck.pin;
  const ipKey = input.ipAddress ? `ip:${input.ipAddress}` : null;

  const memoryLimitChecks = [
    { key: `code:${normalizedCode}`, maxFailures: MAX_CODE_FAILURES },
    ...(ipKey ? [{ key: ipKey, maxFailures: MAX_IP_FAILURES }] : []),
  ];

  const memLimit = checkMemoryRateLimit(memoryLimitChecks);
  if (!memLimit.allowed) {
    verifyPinConstantTime(pin, null, false);
    return {
      success: false,
      code: 'RATE_LIMITED',
      error: RATE_LIMIT_STAFF_AUTH_ERROR,
    };
  }

  const persistentChecks = [
    { identifier: `code:${normalizedCode}`, maxFailures: MAX_CODE_FAILURES },
    ...(ipKey ? [{ identifier: ipKey, maxFailures: MAX_IP_FAILURES }] : []),
  ];

  const dbLimit = await checkPersistentRateLimit(persistentChecks);
  if (!dbLimit.allowed) {
    verifyPinConstantTime(pin, null, false);
    return {
      success: false,
      code: 'RATE_LIMITED',
      error: RATE_LIMIT_STAFF_AUTH_ERROR,
    };
  }

  try {
    const admin = createServerAdminClient();

    const { data: staffRow, error: lookupError } = await admin
      .from('staff_members')
      .select(
        'id, full_name, cashier_code, store_id, is_active, pin_hash, failed_pin_attempts, locked_until'
      )
      .eq('cashier_code', normalizedCode)
      .maybeSingle();

    if (lookupError) {
      return {
        success: false,
        code: 'SERVER_ERROR',
        error: 'Authentication service temporarily unavailable. Please try again.',
      };
    }

    const nowMs = Date.now();
    const lockedUntilMs = staffRow?.locked_until
      ? new Date(staffRow.locked_until).getTime()
      : 0;
    const isAccountLocked = Number.isFinite(lockedUntilMs) && lockedUntilMs > nowMs;

    if (isAccountLocked) {
      verifyPinConstantTime(pin, staffRow?.pin_hash ?? null, false);
      return {
        success: false,
        code: 'RATE_LIMITED',
        error: RATE_LIMIT_STAFF_AUTH_ERROR,
      };
    }

    const isEligible = Boolean(
      staffRow &&
        staffRow.is_active === true &&
        staffRow.store_id &&
        staffRow.pin_hash
    );

    const verified = verifyPinConstantTime(
      pin,
      staffRow?.pin_hash ?? null,
      isEligible
    );

    const attemptIdentifiers = persistentChecks.map((c) => c.identifier);

    if (!verified || !staffRow) {
      recordMemoryAuthAttempt(memoryLimitChecks, false, nowMs);
      await recordPersistentAuthAttempt(attemptIdentifiers, false);

      if (staffRow?.id) {
        const nextFailures = Number(staffRow.failed_pin_attempts || 0) + 1;
        const shouldLock = nextFailures >= MAX_CODE_FAILURES;
        await admin
          .from('staff_members')
          .update({
            failed_pin_attempts: nextFailures,
            locked_until: shouldLock
              ? new Date(nowMs + LOCKOUT_MS).toISOString()
              : null,
          })
          .eq('id', staffRow.id);
      }

      return {
        success: false,
        code: 'INVALID_CREDENTIALS',
        error: GENERIC_STAFF_AUTH_ERROR,
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    await admin
      .from('staff_members')
      .update({
        failed_pin_attempts: 0,
        locked_until: null,
        last_login_at: nowIso,
      })
      .eq('id', staffRow.id);

    const created = await createStaffSession({
      staffMemberId: staffRow.id,
      storeId: staffRow.store_id,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });

    recordMemoryAuthAttempt(memoryLimitChecks, true, nowMs);
    await recordPersistentAuthAttempt(attemptIdentifiers, true);

    const billingActivation = await activateBillingForStaffPin({
      sessionTokenHash: created.tokenHash,
      storeId: staffRow.store_id,
      validatedTerminalId: input.validatedTerminalId ?? null,
    });

    return {
      success: true,
      rawToken: created.rawToken,
      session: {
        sessionId: created.sessionId,
        tokenHash: created.tokenHash,
        staffMemberId: staffRow.id,
        storeId: staffRow.store_id,
        fullName: staffRow.full_name,
        employeeCode: staffRow.cashier_code,
        role: 'staff',
        expiresAt: created.expiresAt,
      },
      billingActivation,
    };
  } catch {
    return {
      success: false,
      code: 'SERVER_ERROR',
      error: 'An unexpected server error occurred during authentication. Please try again.',
    };
  }
}
