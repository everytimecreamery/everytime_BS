/**
 * Phase 3.2.2 — Task 2.3b
 *
 * Focused coverage for hardening Staff logout and cached-session continuity:
 * 1. `validateCachedSessionContext` — fail-closed cached context validation,
 *    documented 12-hour Staff session TTL, IST business-date continuity.
 * 2. `performStaffLogoutWithCacheClear` — cached context is cleared ONLY after
 *    the atomic server logout explicitly reports success.
 * 3. `/api/auth/staff/logout` — success clears the Staff cookie, failure
 *    preserves it and returns an unsuccessful result.
 * 4. Owner isolation — `revokeStaffSessionByToken` never stops billing and never
 *    calls the atomic Staff logout RPC.
 *
 * Authoritative business rule (2026-12-13, see docs/decisions.md D-17):
 * - There is NO 2-hour midnight grace period. The business date advances at
 *   exactly 00:00 Asia/Kolkata and belongs to each new bill/order record.
 * - An active Staff billing session continues across midnight without logout,
 *   stop, or restart. Only the 12-hour TTL (`STAFF_SESSION_TTL_SECONDS`)
 *   governs session age, so business date is never part of session validity.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockAdminRpc = vi.hoisted(() => vi.fn());
const mockAdminFrom = vi.hoisted(() => vi.fn());
const mockCreateServerAdminClient = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createServerAdminClient: mockCreateServerAdminClient,
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: vi.fn(),
    getAll: vi.fn(() => []),
    set: vi.fn(),
    delete: vi.fn(),
  })),
}));

import {
  CACHED_SESSION_MAX_AGE_MS,
  buildOfflineTransactionRecord,
  offlineRecordToPosOrder,
  validateCachedSessionContext,
  type CachedTerminalSessionContext,
} from '@/lib/offline/indexedDb';
import {
  performStaffLogoutWithCacheClear,
  STAFF_LOGOUT_UNREACHABLE_ERROR,
} from '@/lib/auth/staffLogoutClient';
import type { StaffLogoutClientResult } from '@/lib/auth/staffLogoutClient';
import {
  revokeStaffSessionByToken,
  hashSessionToken,
  STAFF_SESSION_COOKIE_NAME,
} from '@/lib/auth/staff-session';
import {
  addItemToOrder,
  completeOrderPayment,
  createNewPosOrder,
  type PosOrder,
} from '@/lib/pos/order';
import { resolveBusinessDate } from '@/lib/business-day';
import { POST as staffLogoutRoute } from '@/app/api/auth/staff/logout/route';
import { NextRequest } from 'next/server';

const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const STORE_2_ID = '00000000-0000-0000-0000-000000000002';
const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
const TERMINAL_2_ID = '00000000-0000-0000-0000-000000000003';
const BILLING_1_ID = '55555555-5555-4555-8555-555555555551';
const STAFF_1_ID = '44444444-4444-4444-8444-444444444441';
const STAFF_2_ID = '44444444-4444-4444-8444-444444444442';
const SESSION_1_ID = '33333333-3333-4333-8333-333333333333';
const RAW_TOKEN = 'valid-opaque-staff-session-token-1234567890';

const NOW = new Date('2026-12-11T10:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;

function makeCache(
  overrides: Partial<CachedTerminalSessionContext> = {}
): CachedTerminalSessionContext {
  return {
    key: 'active_staff_session_context',
    storeId: STORE_1_ID,
    terminalId: TERMINAL_1_ID,
    terminalNumber: '01',
    deviceName: null,
    billingSessionId: BILLING_1_ID,
    billingStartedAt: '2026-12-11T08:00:00.000Z',
    staffMemberId: STAFF_1_ID,
    staffMemberName: 'Asha',
    cashierCode: 'ASHA-01',
    actorId: STAFF_1_ID,
    authType: 'staff_pin',
    cachedAt: '2026-12-11T09:00:00.000Z',
    ...overrides,
  };
}

function validExpectation(overrides: Record<string, unknown> = {}) {
  return {
    storeId: STORE_1_ID,
    staffMemberId: STAFF_1_ID,
    requireStaffIdentity: true,
    now: NOW,
    ...overrides,
  };
}

describe('validateCachedSessionContext — TTL boundaries', () => {
  it('accepts a snapshot inside the 12-hour TTL', () => {
    const res = validateCachedSessionContext(makeCache(), validExpectation());
    expect(res.valid).toBe(true);
    expect(res.ageMs).toBe(HOUR_MS);
    expect(res.currentBusinessDate).toBe('2026-12-11');
  });

  it('exposes the 12-hour maximum age constant', () => {
    expect(CACHED_SESSION_MAX_AGE_MS).toBe(12 * HOUR_MS);
  });

  it('is still valid 1ms before the 12-hour boundary', () => {
    const cachedAt = new Date(NOW.getTime() - CACHED_SESSION_MAX_AGE_MS + 1).toISOString();
    const res = validateCachedSessionContext(
      makeCache({ cachedAt, billingStartedAt: cachedAt }),
      validExpectation()
    );
    expect(res.valid).toBe(true);
    expect(res.ageMs).toBe(CACHED_SESSION_MAX_AGE_MS - 1);
  });

  it('is expired exactly at the 12-hour boundary', () => {
    const cachedAt = new Date(NOW.getTime() - CACHED_SESSION_MAX_AGE_MS).toISOString();
    const res = validateCachedSessionContext(
      makeCache({ cachedAt, billingStartedAt: cachedAt }),
      validExpectation()
    );
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('EXPIRED');
  });

  it('is expired beyond the TTL', () => {
    const cachedAt = new Date(NOW.getTime() - 13 * HOUR_MS).toISOString();
    const res = validateCachedSessionContext(
      makeCache({ cachedAt, billingStartedAt: cachedAt }),
      validExpectation()
    );
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('EXPIRED');
  });
});

describe('validateCachedSessionContext — timestamps fail closed', () => {
  it('rejects a missing cache entry', () => {
    expect(validateCachedSessionContext(null, validExpectation()).reason).toBe('MISSING');
    expect(validateCachedSessionContext(undefined, validExpectation()).reason).toBe('MISSING');
  });

  it('rejects a malformed cachedAt', () => {
    const res = validateCachedSessionContext(
      makeCache({ cachedAt: 'not-a-date' }),
      validExpectation()
    );
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('INVALID_TIMESTAMP');
  });

  it('rejects an empty cachedAt', () => {
    const res = validateCachedSessionContext(
      makeCache({ cachedAt: '' }),
      validExpectation()
    );
    expect(res.reason).toBe('INVALID_TIMESTAMP');
  });

  it('rejects a future cachedAt (clock skew / corrupt write)', () => {
    const future = new Date(NOW.getTime() + HOUR_MS).toISOString();
    const res = validateCachedSessionContext(
      makeCache({ cachedAt: future }),
      validExpectation()
    );
    expect(res.reason).toBe('INVALID_TIMESTAMP');
  });

  it('rejects an invalid billingStartedAt', () => {
    const res = validateCachedSessionContext(
      makeCache({ billingStartedAt: 'nope' }),
      validExpectation()
    );
    expect(res.reason).toBe('INVALID_TIMESTAMP');
  });

  it('rejects a billingStartedAt in the future', () => {
    const future = new Date(NOW.getTime() + HOUR_MS).toISOString();
    const res = validateCachedSessionContext(
      makeCache({ billingStartedAt: future }),
      validExpectation()
    );
    expect(res.reason).toBe('INVALID_TIMESTAMP');
  });
});

describe('validateCachedSessionContext — identity fails closed', () => {
  it.each([
    ['storeId', { storeId: '' }],
    ['terminalId', { terminalId: '' }],
    ['terminalNumber', { terminalNumber: '' }],
    ['billingSessionId', { billingSessionId: '' }],
    ['authType', { authType: 'unknown' as unknown as 'staff_pin' }],
  ])('rejects missing/unknown %s as MALFORMED', (_label, overrides) => {
    const res = validateCachedSessionContext(
      makeCache(overrides as Partial<CachedTerminalSessionContext>),
      validExpectation()
    );
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('MALFORMED');
  });

  it('rejects when the expected store identity is missing (never invents one)', () => {
    const res = validateCachedSessionContext(
      makeCache(),
      validExpectation({ storeId: null })
    );
    expect(res.reason).toBe('MISSING_IDENTITY');
  });

  it('rejects a store mismatch', () => {
    const res = validateCachedSessionContext(
      makeCache({ storeId: STORE_2_ID }),
      validExpectation()
    );
    expect(res.reason).toBe('STORE_MISMATCH');
  });

  it('rejects a staff member with no cached staff identity when one is required', () => {
    const res = validateCachedSessionContext(
      makeCache({ staffMemberId: null }),
      validExpectation()
    );
    expect(res.reason).toBe('MISSING_IDENTITY');
  });

  it('rejects when a staff identity is required but the expectation has none', () => {
    const res = validateCachedSessionContext(
      makeCache(),
      validExpectation({ staffMemberId: null, requireStaffIdentity: true })
    );
    expect(res.reason).toBe('MISSING_IDENTITY');
  });

  it('rejects another staff member inheriting the cached session', () => {
    const res = validateCachedSessionContext(
      makeCache({ staffMemberId: STAFF_1_ID }),
      validExpectation({ staffMemberId: STAFF_2_ID })
    );
    expect(res.reason).toBe('STAFF_MISMATCH');
  });

  it('accepts a Supabase-auth snapshot without a Staff PIN identity match', () => {
    const res = validateCachedSessionContext(
      makeCache({ authType: 'supabase', staffMemberId: STAFF_2_ID }),
      { storeId: STORE_1_ID, staffMemberId: null, now: NOW }
    );
    expect(res.valid).toBe(true);
  });

  it('accepts a matching terminal and rejects a mismatched terminal', () => {
    const ok = validateCachedSessionContext(
      makeCache(),
      validExpectation({ terminalId: TERMINAL_1_ID })
    );
    expect(ok.valid).toBe(true);

    const bad = validateCachedSessionContext(
      makeCache(),
      validExpectation({ terminalId: TERMINAL_2_ID })
    );
    expect(bad.valid).toBe(false);
    expect(bad.reason).toBe('TERMINAL_MISMATCH');
  });
});

describe('validateCachedSessionContext — Asia/Kolkata business date', () => {
  it('reports the current IST business date alongside a valid snapshot', () => {
    const res = validateCachedSessionContext(makeCache(), validExpectation());
    expect(res.valid).toBe(true);
    expect(res.currentBusinessDate).toBe('2026-12-11');
  });

  it('keeps a pre-midnight billing session valid across IST midnight inside the TTL', () => {
    // cachedAt 23:50 IST Dec 11, now 00:30 IST Dec 12 (inside 12h TTL).
    const cache = makeCache({
      cachedAt: '2026-12-11T18:20:00.000Z',
      billingStartedAt: '2026-12-11T12:00:00.000Z',
    });
    const now = new Date('2026-12-11T19:00:00.000Z'); // 00:30 IST Dec 12

    const res = validateCachedSessionContext(cache, validExpectation({ now }));

    expect(res.currentBusinessDate).toBe('2026-12-12');
    expect(res.valid).toBe(true);
  });

  it('never invalidates a session because the business date advanced (no midnight logout)', () => {
    // Session started 22:00 IST Dec 11, cached 23:59 IST Dec 11.
    const cache = makeCache({
      cachedAt: '2026-12-11T18:29:00.000Z',
      billingStartedAt: '2026-12-11T16:30:00.000Z',
    });

    const boundaryInstants: Array<[string, string]> = [
      ['2026-12-11T23:59:59.999+05:30', '2026-12-11'],
      ['2026-12-12T00:00:00.000+05:30', '2026-12-12'],
      ['2026-12-12T00:00:00.001+05:30', '2026-12-12'],
      ['2026-12-11T18:29:59.999Z', '2026-12-11'],
      ['2026-12-11T18:30:00.000Z', '2026-12-12'],
    ];

    for (const [instant, expectedBusinessDate] of boundaryInstants) {
      const res = validateCachedSessionContext(
        cache,
        validExpectation({ now: new Date(instant) })
      );
      expect(res.valid).toBe(true);
      expect(res.currentBusinessDate).toBe(expectedBusinessDate);
      // The session age stays measured from cachedAt only.
      expect(res.ageMs).toBe(new Date(instant).getTime() - Date.parse(cache.cachedAt));
    }
  });
});

describe('business-date attribution — one active session spanning IST midnight', () => {
  const LATE_BILL_COMPLETED_AT = '2026-12-11T23:59:59.999+05:30';
  const FIRST_AFTER_MIDNIGHT_COMPLETED_AT = '2026-12-12T00:00:00.000+05:30';
  const ONE_MS_AFTER_MIDNIGHT_COMPLETED_AT = '2026-12-12T00:00:00.001+05:30';

  function draftOrder(): PosOrder {
    // 1x Gelato Cup = ₹149.00 (14900 paise) + 5% GST (745 paise) = ₹156.45.
    let order = createNewPosOrder('#001', '2026-12-11T22:00:00+05:30');
    order = addItemToOrder(order, {
      productId: 'gelato-cup',
      productName: 'Gelato Cup',
      unitPricePaise: 14900,
      quantity: 1,
    });
    return order;
  }

  it('assigns the previous business date at 23:59:59.999 IST', () => {
    const completed = completeOrderPayment(
      draftOrder(),
      'CASH',
      15645,
      0,
      LATE_BILL_COMPLETED_AT
    );
    expect(completed.businessDate).toBe('2026-12-11');
  });

  it('assigns the new business date at 00:00:00.000 IST and 00:00:00.001 IST', () => {
    for (const completedAt of [
      FIRST_AFTER_MIDNIGHT_COMPLETED_AT,
      ONE_MS_AFTER_MIDNIGHT_COMPLETED_AT,
    ]) {
      const completed = completeOrderPayment(
        draftOrder(),
        'CASH',
        15645,
        0,
        completedAt
      );
      expect(completed.businessDate).toBe('2026-12-12');
    }
  });

  it('gives two bills in the same shift different dates across midnight', () => {
    const lateBill = completeOrderPayment(
      draftOrder(),
      'CASH',
      15645,
      0,
      LATE_BILL_COMPLETED_AT
    );
    const earlyBill = completeOrderPayment(
      draftOrder(),
      'CASH',
      15645,
      0,
      FIRST_AFTER_MIDNIGHT_COMPLETED_AT
    );

    expect(lateBill.businessDate).toBe('2026-12-11');
    expect(earlyBill.businessDate).toBe('2026-12-12');
  });

  it('keeps the pre-midnight business date when the offline bill syncs after midnight', () => {
    const completed = completeOrderPayment(
      draftOrder(),
      'CASH',
      15645,
      0,
      LATE_BILL_COMPLETED_AT
    );
    const completedAtMs = Date.parse(String(completed.completedAt));

    // Record the completed bill at an instant after midnight (synchronization time).
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:20:00+05:30'));
    try {
      const record = buildOfflineTransactionRecord({
        order: completed,
        state: 'PENDING_SYNC',
      });

      // Business date and completion time come from the transaction, not the sync time.
      expect(record.businessDate).toBe('2026-12-11');
      expect(record.completedAt).toBe(completed.completedAt);
      expect(Date.parse(record.completedAt)).toBe(completedAtMs);

      const roundTrip = offlineRecordToPosOrder(record);
      expect(roundTrip.businessDate).toBe('2026-12-11');
      expect(roundTrip.completedAt).toBe(completed.completedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves the boundary instants with the existing IST resolver', () => {
    expect(resolveBusinessDate('2026-12-11T23:59:59.999+05:30')).toBe('2026-12-11');
    expect(resolveBusinessDate('2026-12-12T00:00:00.000+05:30')).toBe('2026-12-12');
    expect(resolveBusinessDate('2026-12-12T00:00:00.001+05:30')).toBe('2026-12-12');
    expect(resolveBusinessDate('2026-12-11T18:29:59.999Z')).toBe('2026-12-11');
    expect(resolveBusinessDate('2026-12-11T18:30:00.000Z')).toBe('2026-12-12');
  });
});

describe('performStaffLogoutWithCacheClear — clears only on explicit success', () => {
  function jsonResponse(body: unknown, ok = true, status = 200): Response {
    return {
      ok,
      status,
      json: async () => body,
    } as unknown as Response;
  }

  it('clears the cached context exactly once after success', async () => {
    const clearCache = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ success: true, billingStopped: true, idempotent: false })
    ) as unknown as typeof fetch;

    const result = await performStaffLogoutWithCacheClear({ fetchImpl, clearCache });

    expect(result.success).toBe(true);
    expect(result.billingStopped).toBe(true);
    expect(clearCache).toHaveBeenCalledTimes(1);
  });

  it('preserves the cache when the RPC reports an error (HTTP 500)', async () => {
    const clearCache = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ success: false, error: 'Atomic logout RPC returned an error.' }, false, 500)
    ) as unknown as typeof fetch;

    const result = await performStaffLogoutWithCacheClear({ fetchImpl, clearCache });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/atomic logout/i);
    expect(clearCache).not.toHaveBeenCalled();
  });

  it('preserves the cache when a 2xx body is not an explicit success', async () => {
    const clearCache = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ success: false })
    ) as unknown as typeof fetch;

    const result = await performStaffLogoutWithCacheClear({ fetchImpl, clearCache });

    expect(result.success).toBe(false);
    expect(clearCache).not.toHaveBeenCalled();
  });

  it('preserves the cache when the request rejects (network error)', async () => {
    const clearCache = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;

    const result = await performStaffLogoutWithCacheClear({ fetchImpl, clearCache });

    expect(result).toEqual({ success: false, error: STAFF_LOGOUT_UNREACHABLE_ERROR });
    expect(clearCache).not.toHaveBeenCalled();
  });

  it('fails closed with a bounded timeout when the request never settles', async () => {
    const clearCache = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(
      () => new Promise<Response>(() => {})
    ) as unknown as typeof fetch;

    const result = await performStaffLogoutWithCacheClear({
      fetchImpl,
      clearCache,
      timeoutMs: 5,
    });

    expect(result).toEqual({ success: false, error: STAFF_LOGOUT_UNREACHABLE_ERROR });
    expect(clearCache).not.toHaveBeenCalled();
  });

  it('preserves the cache when the response is not valid JSON', async () => {
    const clearCache = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('bad json');
      },
    })) as unknown as typeof fetch;

    const result: StaffLogoutClientResult = await performStaffLogoutWithCacheClear({
      fetchImpl,
      clearCache,
    });

    expect(result.success).toBe(false);
    expect(clearCache).not.toHaveBeenCalled();
  });
});

describe('/api/auth/staff/logout route — authoritative success contract', () => {
  function logoutRequest(): NextRequest {
    return new NextRequest('http://localhost/api/auth/staff/logout', {
      method: 'POST',
      headers: {
        cookie: `${STAFF_SESSION_COOKIE_NAME}=${RAW_TOKEN}`,
      },
    });
  }

  function clearCookieHeader(res: Response): string | null {
    const header = res.headers.get('set-cookie');
    if (!header) return null;
    return header.includes(`${STAFF_SESSION_COOKIE_NAME}=;`) ? header : null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateServerAdminClient.mockReturnValue({
      rpc: mockAdminRpc,
      from: mockAdminFrom,
    });
  });

  it('returns success and clears the Staff cookie after atomic success', async () => {
    mockAdminRpc.mockResolvedValue({
      data: {
        success: true,
        idempotent: false,
        logged_out: true,
        billing_stopped: true,
        staff_session_id: SESSION_1_ID,
        billing_session_id: BILLING_1_ID,
        terminal_id: TERMINAL_1_ID,
      },
      error: null,
    });

    const res = await staffLogoutRoute(logoutRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.billingStopped).toBe(true);
    expect(mockAdminRpc).toHaveBeenCalledWith(
      'logout_staff_session',
      expect.objectContaining({ p_session_token_hash: await hashSessionToken(RAW_TOKEN) })
    );
    expect(clearCookieHeader(res)).not.toBeNull();
  });

  it('returns 500 and preserves the Staff cookie when atomic logout is unsuccessful', async () => {
    mockAdminRpc.mockResolvedValue({ data: { success: false }, error: null });

    const res = await staffLogoutRoute(logoutRequest());

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
    // The established failure feedback surfaces the underlying atomic logout error.
    expect(body.error).toMatch(/atomic logout/i);
    expect(clearCookieHeader(res)).toBeNull();
  });
});

describe('Owner isolation — staff session revocation never stops billing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('revokeStaffSessionByToken revokes only staff_sessions and never calls the atomic logout RPC', async () => {
    const eq = vi.fn(() => ({ is: vi.fn(async () => ({ error: null })) }));
    const from = vi.fn(() => ({
      update: vi.fn(() => ({ eq })),
    }));
    mockCreateServerAdminClient.mockReturnValue({ from });
    mockAdminRpc.mockClear();

    await revokeStaffSessionByToken(RAW_TOKEN, 'OWNER_LOGOUT');

    expect(from).toHaveBeenCalledWith('staff_sessions');
    // No billing-session mutation and no atomic logout RPC for owner flows.
    expect(mockAdminRpc).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalledWith('billing_sessions');
  });
});
