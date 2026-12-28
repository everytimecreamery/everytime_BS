/**
 * Phase 3.2.2 — Task 2.3a
 *
 * Focused coverage for:
 * 1. The existing session-continuity validator `validateStaffSessionToken`
 *    (`lib/auth/staff-session.ts`).
 * 2. The existing `Asia/Kolkata` business-date resolver `resolveBusinessDate`
 *    (`lib/business-day.ts`).
 *
 * Assertions are derived from the current source contract:
 * - Missing/malformed/short tokens return null without touching storage.
 * - The RPC path requires `valid === true` and a complete identity payload
 *   (session, staff member, store, employee code). Missing identity is never
 *   invented.
 * - The fallback query returns null for revoked, expired, inactive, or
 *   store-mismatched sessions.
 * - Business dates roll over at 00:00 IST (UTC+05:30), independent of the
 *   browser-local timezone.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const adminState = vi.hoisted(() => ({ rpcEnabled: true }));
const mockAdminRpc = vi.hoisted(() => vi.fn());
const mockAdminFrom = vi.hoisted(() => vi.fn());

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: vi.fn(),
    getAll: vi.fn(() => []),
    set: vi.fn(),
    delete: vi.fn(),
  })),
}));

vi.mock('@/lib/supabase/server', () => ({
  createServerAdminClient: vi.fn(() => ({
    ...(adminState.rpcEnabled ? { rpc: mockAdminRpc } : {}),
    from: mockAdminFrom,
  })),
}));

import {
  hashSessionToken,
  validateStaffSessionToken,
} from '@/lib/auth/staff-session';
import { resolveBusinessDate } from '@/lib/business-day';

const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const STORE_2_ID = '00000000-0000-0000-0000-000000000002';
const STAFF_1_ID = '11111111-1111-1111-1111-111111111111';
const SESSION_1_ID = '33333333-3333-4333-8333-333333333333';
const RAW_TOKEN = 'valid-opaque-staff-session-token-1234567890';
const NOW_ISO = '2026-12-11T10:00:00.000Z';
const FUTURE_ISO = '2026-12-11T22:00:00.000Z';

function buildFallbackChain(result: {
  data?: unknown;
  error?: unknown;
}) {
  const maybeSingle = vi.fn(async () => result);
  const eq = vi.fn(() => ({ maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  mockAdminFrom.mockReturnValue({ select });
  return { select, eq, maybeSingle };
}

function rpcPayload(overrides: Record<string, unknown> = {}) {
  return {
    valid: true,
    session_id: SESSION_1_ID,
    staff_member_id: STAFF_1_ID,
    store_id: STORE_1_ID,
    full_name: 'Counter Staff',
    employee_code: 'C01',
    expires_at: FUTURE_ISO,
    ...overrides,
  };
}

function fallbackRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION_1_ID,
    staff_member_id: STAFF_1_ID,
    store_id: STORE_1_ID,
    expires_at: FUTURE_ISO,
    revoked_at: null,
    staff_members: {
      id: STAFF_1_ID,
      full_name: 'Counter Staff',
      cashier_code: 'C01',
      store_id: STORE_1_ID,
      is_active: true,
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  adminState.rpcEnabled = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW_ISO));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('session-continuity validator — token shape (fail closed before storage)', () => {
  const invalidTokens: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['number instead of string', 12345],
    ['shorter than 20 characters', 'short-token'],
    ['19 characters after trim', '  1234567890123456789  '],
  ];

  it.each(invalidTokens)(
    'returns null for %s without calling the database',
    async (_label, token) => {
      const result = await validateStaffSessionToken(
        token as string | null | undefined
      );

      expect(result).toBeNull();
      expect(mockAdminRpc).not.toHaveBeenCalled();
      expect(mockAdminFrom).not.toHaveBeenCalled();
    }
  );
});

describe('session-continuity validator — RPC success path', () => {
  it('returns the verified identity exactly as supplied by the server', async () => {
    mockAdminRpc.mockResolvedValue({ data: rpcPayload(), error: null });

    const result = await validateStaffSessionToken(RAW_TOKEN);

    expect(result).toEqual({
      sessionId: SESSION_1_ID,
      tokenHash: await hashSessionToken(RAW_TOKEN),
      staffMemberId: STAFF_1_ID,
      storeId: STORE_1_ID,
      fullName: 'Counter Staff',
      employeeCode: 'C01',
      role: 'staff',
      expiresAt: FUTURE_ISO,
    });
    expect(mockAdminRpc).toHaveBeenCalledWith('verify_staff_session_token', {
      p_session_token_hash: await hashSessionToken(RAW_TOKEN),
    });
    expect(mockAdminFrom).not.toHaveBeenCalled();
  });

  it('hashes the trimmed token and never the raw untrimmed value', async () => {
    mockAdminRpc.mockResolvedValue({ data: rpcPayload(), error: null });

    const result = await validateStaffSessionToken(`  ${RAW_TOKEN}  `);

    expect(result?.tokenHash).toBe(await hashSessionToken(RAW_TOKEN));
    expect(result?.tokenHash).not.toBe(await hashSessionToken(`  ${RAW_TOKEN}  `));
  });

  it('falls back to the default staff label when full_name is absent', async () => {
    mockAdminRpc.mockResolvedValue({
      data: rpcPayload({ full_name: undefined }),
      error: null,
    });

    const result = await validateStaffSessionToken(RAW_TOKEN);

    expect(result?.fullName).toBe('Staff Member');
  });

  const rejectionPayloads: Array<[string, Record<string, unknown>]> = [
    ['valid is false', { valid: false }],
    ['valid is missing', { valid: undefined }],
    ['valid is the string "true"', { valid: 'true' }],
    ['session_id missing', { session_id: null }],
    ['session_id empty', { session_id: '' }],
    ['staff_member_id missing', { staff_member_id: null }],
    ['staff_member_id empty', { staff_member_id: '' }],
    ['store_id missing', { store_id: null }],
    ['store_id empty', { store_id: '' }],
    ['employee_code missing', { employee_code: null }],
    ['employee_code empty', { employee_code: '' }],
  ];

  it.each(rejectionPayloads)(
    'returns null when the RPC payload rejects the session (%s)',
    async (_label, overrides) => {
      mockAdminRpc.mockResolvedValue({
        data: rpcPayload(overrides),
        error: null,
      });

      const result = await validateStaffSessionToken(RAW_TOKEN);

      expect(result).toBeNull();
    }
  );

  it('returns null when the RPC returns no data', async () => {
    mockAdminRpc.mockResolvedValue({ data: null, error: null });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('uses the fallback query when the RPC reports an error', async () => {
    mockAdminRpc.mockResolvedValue({
      data: null,
      error: { message: 'rpc unavailable' },
    });
    buildFallbackChain({ data: fallbackRow() });

    const result = await validateStaffSessionToken(RAW_TOKEN);

    expect(result?.staffMemberId).toBe(STAFF_1_ID);
    expect(mockAdminFrom).toHaveBeenCalledWith('staff_sessions');
  });
});

describe('session-continuity validator — fallback query path', () => {
  beforeEach(() => {
    adminState.rpcEnabled = false;
  });

  it('returns the verified identity for a valid active session', async () => {
    buildFallbackChain({ data: fallbackRow() });

    const result = await validateStaffSessionToken(RAW_TOKEN);

    expect(result).toEqual({
      sessionId: SESSION_1_ID,
      tokenHash: await hashSessionToken(RAW_TOKEN),
      staffMemberId: STAFF_1_ID,
      storeId: STORE_1_ID,
      fullName: 'Counter Staff',
      employeeCode: 'C01',
      role: 'staff',
      expiresAt: FUTURE_ISO,
    });
  });

  it('returns null when no session row exists', async () => {
    buildFallbackChain({ data: null });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null when the session lookup errors', async () => {
    buildFallbackChain({ data: null, error: { message: 'db error' } });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null for a revoked session', async () => {
    buildFallbackChain({
      data: fallbackRow({ revoked_at: '2026-12-11T09:30:00.000Z' }),
    });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null exactly at the expiry instant', async () => {
    buildFallbackChain({ data: fallbackRow({ expires_at: NOW_ISO }) });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null for a session that expired one second ago', async () => {
    buildFallbackChain({
      data: fallbackRow({ expires_at: '2026-12-11T09:59:59.000Z' }),
    });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('accepts a session that expires one second from now', async () => {
    buildFallbackChain({
      data: fallbackRow({ expires_at: '2026-12-11T10:00:01.000Z' }),
    });

    const result = await validateStaffSessionToken(RAW_TOKEN);

    expect(result?.sessionId).toBe(SESSION_1_ID);
  });

  it('returns null for an invalid expiry timestamp', async () => {
    buildFallbackChain({ data: fallbackRow({ expires_at: 'not-a-date' }) });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null when the staff member is inactive', async () => {
    buildFallbackChain({
      data: fallbackRow({
        staff_members: {
          id: STAFF_1_ID,
          full_name: 'Counter Staff',
          cashier_code: 'C01',
          store_id: STORE_1_ID,
          is_active: false,
        },
      }),
    });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null when the staff member is missing', async () => {
    buildFallbackChain({ data: fallbackRow({ staff_members: null }) });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null when the staff member store differs from the session store', async () => {
    buildFallbackChain({
      data: fallbackRow({
        staff_members: {
          id: STAFF_1_ID,
          full_name: 'Counter Staff',
          cashier_code: 'C01',
          store_id: STORE_2_ID,
          is_active: true,
        },
      }),
    });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null when the staff member has no store identity', async () => {
    buildFallbackChain({
      data: fallbackRow({
        staff_members: {
          id: STAFF_1_ID,
          full_name: 'Counter Staff',
          cashier_code: 'C01',
          store_id: null,
          is_active: true,
        },
      }),
    });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null when both store identities are empty (no truthy shortcut)', async () => {
    buildFallbackChain({
      data: fallbackRow({
        store_id: '',
        staff_members: {
          id: STAFF_1_ID,
          full_name: 'Counter Staff',
          cashier_code: 'C01',
          store_id: '',
          is_active: true,
        },
      }),
    });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('returns null when the session has no store identity', async () => {
    buildFallbackChain({
      data: fallbackRow({
        store_id: null,
        staff_members: {
          id: STAFF_1_ID,
          full_name: 'Counter Staff',
          cashier_code: 'C01',
          store_id: null,
          is_active: true,
        },
      }),
    });

    expect(await validateStaffSessionToken(RAW_TOKEN)).toBeNull();
  });

  it('accepts a single-element staff_members array (PostgREST join shape)', async () => {
    buildFallbackChain({
      data: fallbackRow({
        staff_members: [
          {
            id: STAFF_1_ID,
            full_name: 'Counter Staff',
            cashier_code: 'C01',
            store_id: STORE_1_ID,
            is_active: true,
          },
        ],
      }),
    });

    const result = await validateStaffSessionToken(RAW_TOKEN);

    expect(result?.staffMemberId).toBe(STAFF_1_ID);
  });
});

describe('resolveBusinessDate — normal date', () => {
  it('resolves a mid-afternoon IST timestamp to its IST calendar date', () => {
    expect(resolveBusinessDate('2026-12-11T14:30:00+05:30')).toBe('2026-12-11');
  });

  it('accepts a Date object', () => {
    expect(resolveBusinessDate(new Date('2026-12-11T14:30:00+05:30'))).toBe(
      '2026-12-11'
    );
  });

  it('is not affected by the browser-local timezone for the same instant', () => {
    // 09:00 UTC = 14:30 IST on the same date.
    expect(resolveBusinessDate('2026-12-11T09:00:00Z')).toBe('2026-12-11');
  });
});

describe('resolveBusinessDate — IST midnight boundary', () => {
  it('stays on the old business day immediately before midnight IST', () => {
    expect(resolveBusinessDate('2026-12-11T23:59:59.999+05:30')).toBe(
      '2026-12-11'
    );
  });

  it('stays on the old business day at 23:59:59.000 IST', () => {
    expect(resolveBusinessDate('2026-12-11T23:59:59.000+05:30')).toBe(
      '2026-12-11'
    );
  });

  it('rolls over exactly at 00:00:00.000 IST', () => {
    expect(resolveBusinessDate('2026-12-12T00:00:00.000+05:30')).toBe(
      '2026-12-12'
    );
  });

  it('rolls over one millisecond after midnight IST', () => {
    expect(resolveBusinessDate('2026-12-12T00:00:00.001+05:30')).toBe(
      '2026-12-12'
    );
  });

  it('rolls over at the UTC instant of IST midnight', () => {
    // 18:30 UTC = 00:00 IST on the next date.
    expect(resolveBusinessDate('2026-12-11T18:30:00.000Z')).toBe('2026-12-12');
  });

  it('stays on the previous IST date just before the UTC instant of midnight', () => {
    // 18:29:59.999 UTC = 23:59:59.999 IST on the same date.
    expect(resolveBusinessDate('2026-12-11T18:29:59.999Z')).toBe('2026-12-11');
  });

  it('maps a late-UTC timestamp to the next IST business date', () => {
    // 20:00 UTC on Dec 11 = 01:30 IST on Dec 12.
    expect(resolveBusinessDate('2026-12-11T20:00:00.000Z')).toBe('2026-12-12');
  });
});

describe('resolveBusinessDate — cutoff hour handling', () => {
  it('uses midnight IST by default', () => {
    expect(resolveBusinessDate('2026-12-12T00:00:00+05:30')).toBe(
      '2026-12-12'
    );
    expect(resolveBusinessDate('2026-12-11T23:59:59+05:30')).toBe(
      '2026-12-11'
    );
  });

  it('applies an explicit cutoff hour in IST', () => {
    // With a 04:00 cutoff, 03:59:59 IST still belongs to the previous business day.
    expect(resolveBusinessDate('2026-12-11T03:59:59+05:30', 4)).toBe(
      '2026-12-10'
    );
    expect(resolveBusinessDate('2026-12-11T04:00:00+05:30', 4)).toBe(
      '2026-12-11'
    );
  });

  it('falls back to the default cutoff for invalid cutoff values', () => {
    const invalidCutoffs = [-1, 24, 4.5, Number.NaN];

    for (const cutoff of invalidCutoffs) {
      expect(resolveBusinessDate('2026-12-11T23:59:59+05:30', cutoff)).toBe(
        '2026-12-11'
      );
    }
  });
});

describe('resolveBusinessDate — invalid input fails deterministically to the current instant', () => {
  it('uses the injected clock time when the input string is not a valid date', () => {
    expect(resolveBusinessDate('not-a-date')).toBe('2026-12-11');
  });

  it('uses the injected clock time when the Date is invalid', () => {
    expect(resolveBusinessDate(new Date('invalid'))).toBe('2026-12-11');
  });

  it('uses the injected clock time when no input is supplied', () => {
    expect(resolveBusinessDate()).toBe('2026-12-11');
  });

  it('returns a zero-padded YYYY-MM-DD string', () => {
    expect(resolveBusinessDate('2026-01-05T12:00:00+05:30')).toBe('2026-01-05');
  });
});
