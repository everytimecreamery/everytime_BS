import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockCookieStore = {
  getAll: vi.fn().mockReturnValue([]),
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
};

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => mockCookieStore),
  headers: vi.fn(async () => new Headers({ 'user-agent': 'vitest-agent', 'x-forwarded-for': '203.0.113.10' })),
}));

const mockRedirect = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

vi.mock('next/navigation', () => ({
  redirect: (url: string) => mockRedirect(url),
}));

// Mock SSR server client
const mockGetUser = vi.fn();
const mockSignInWithPassword = vi.fn();
const mockSignOut = vi.fn();
const mockSsrRpc = vi.fn();
const mockSsrFrom = vi.fn();

vi.mock('@/utils/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: mockGetUser,
      signInWithPassword: mockSignInWithPassword,
      signOut: mockSignOut,
    },
    from: mockSsrFrom,
    rpc: mockSsrRpc,
  })),
}));

// Mock Admin client
const mockAdminFrom = vi.fn();
const mockAdminRpc = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createServerAdminClient: vi.fn(() => ({
    from: mockAdminFrom,
    rpc: mockAdminRpc,
  })),
}));

// Mock Middleware @supabase/ssr
const mockMiddlewareGetUser = vi.fn();
const mockMiddlewareProfileMaybeSingle = vi.fn();

vi.mock('@supabase/ssr', () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      getUser: mockMiddlewareGetUser,
    },
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: mockMiddlewareProfileMaybeSingle,
        })),
      })),
    })),
  })),
}));

import {
  hashPin,
  verifyPin,
  validatePinFormat,
  normalizeEmployeeCode,
} from '@/lib/auth/pin';
import { resetMemoryRateLimit } from '@/lib/auth/rate-limit';
import {
  STAFF_SESSION_COOKIE_NAME,
  hashSessionToken,
  getStaffSessionCookieOptions,
} from '@/lib/auth/staff-session';
import {
  loginOwnerAction,
  loginStaffAction,
  loginStaffPinAction,
  logoutOwnerAction,
  logoutStaffAction,
} from '@/app/owner/login/actions';
import {
  requireOwner,
  requireStaff,
  ForbiddenRoleError,
  AuthenticationRequiredError,
} from '@/lib/auth/rbac';
import { updateSession } from '@/utils/supabase/middleware';
import { saveMenuItemAction } from '@/app/actions/menu';
import {
  createStaffMemberAction,
  setStaffMemberPinAction,
} from '@/app/actions/staff';
import {
  getOwnerBillingMonitoringAction,
  startBillingSessionAction,
} from '@/app/actions/billing-sessions';
import { submitOrderAction, updateOrderAction } from '@/app/actions/orders';
import { POST as staffLoginApiPost } from '@/app/api/auth/staff/login/route';
import { POST as staffLogoutApiPost } from '@/app/api/auth/staff/logout/route';
import { GET as staffSessionApiGet } from '@/app/api/auth/staff/session/route';
import { GET as ownerBillingStreamGet } from '@/app/api/owner/billing-stream/route';

const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const STORE_2_ID = '00000000-0000-0000-0000-000000000002';
const STAFF_1_ID = '11111111-1111-1111-1111-111111111111';
const STAFF_2_ID = '22222222-2222-2222-2222-222222222222';
const OWNER_1_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

describe('Owner & Staff Code/PIN Authentication & Security Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMemoryRateLimit();
    mockCookieStore.get.mockReturnValue(undefined);
    mockCookieStore.getAll.mockReturnValue([]);
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    mockMiddlewareGetUser.mockResolvedValue({ data: { user: null } });
  });

  function setupValidStaffPinCookie(rawToken = 'valid-opaque-staff-session-token-1234567890') {
    mockCookieStore.get.mockImplementation((name: string) =>
      name === STAFF_SESSION_COOKIE_NAME ? { value: rawToken } : undefined
    );
    mockCookieStore.getAll.mockReturnValue([
      { name: STAFF_SESSION_COOKIE_NAME, value: rawToken },
    ]);
    mockAdminRpc.mockImplementation(async (fn: string, args: any) => {
      if (fn === 'verify_staff_session_token') {
        const expectedHash = await hashSessionToken(rawToken);
        if (args.p_session_token_hash === expectedHash) {
          return {
            data: {
              valid: true,
              session_id: 'sess-1',
              staff_member_id: STAFF_1_ID,
              store_id: STORE_1_ID,
              full_name: 'Priya Sharma',
              employee_code: 'C01',
              role: 'staff',
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
            error: null,
          };
        }
        return { data: { valid: false }, error: null };
      }
      return { data: { success: true }, error: null };
    });
    return rawToken;
  }

  describe('1. PIN Format Validation & Scrypt Hashing', () => {
    it('validates PIN format (4-8 numeric digits only) and normalizes employee codes', () => {
      expect(validatePinFormat('1234')).toEqual({ valid: true, pin: '1234' });
      expect(validatePinFormat('12345678')).toEqual({ valid: true, pin: '12345678' });
      expect(validatePinFormat('123').valid).toBe(false);
      expect(validatePinFormat('123456789').valid).toBe(false);
      expect(validatePinFormat('12ab').valid).toBe(false);
      expect(validatePinFormat('12 34').valid).toBe(false);

      expect(normalizeEmployeeCode(' c01 ')).toEqual({ valid: true, code: 'C01' });
      expect(normalizeEmployeeCode('bad code!').valid).toBe(false);
    });

    it('hashes PINs with unique per-record salts and verifies in constant time', () => {
      const h1 = hashPin('2468');
      const h2 = hashPin('2468');
      expect(h1).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
      expect(h1).not.toBe(h2);
      expect(h1).not.toContain('2468');

      expect(verifyPin('2468', h1)).toBe(true);
      expect(verifyPin('2468', h2)).toBe(true);
      expect(verifyPin('1357', h1)).toBe(false);
      expect(verifyPin('2468', null)).toBe(false);
      expect(verifyPin('2468', 'malformed')).toBe(false);
    });
  });

  describe('2. Staff Login (Employee Code + PIN)', () => {
    function setupStaffMemberLookup(staffRow: any) {
      const updateEq = vi.fn().mockResolvedValue({ error: null });
      const insertSessionSingle = vi.fn().mockResolvedValue({
        data: { id: 'sess-new', expires_at: new Date(Date.now() + 3600_000).toISOString() },
        error: null,
      });

      mockAdminFrom.mockImplementation((table: string) => {
        if (table === 'staff_members') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: staffRow, error: null }),
              }),
            }),
            update: vi.fn().mockReturnValue({ eq: updateEq }),
          };
        }
        if (table === 'staff_sessions') {
          return {
            insert: vi.fn().mockReturnValue({
              select: vi.fn().mockReturnValue({ single: insertSessionSingle }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockResolvedValue({ error: null }),
              }),
            }),
          };
        }
        if (table === 'staff_auth_attempts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  gte: vi.fn().mockResolvedValue({ count: 0, error: null }),
                }),
              }),
            }),
            insert: vi.fn().mockResolvedValue({ error: null }),
          };
        }
        return {};
      });
    }

    it('authenticates active staff with valid code + PIN, activates billing, sets HttpOnly cookie, and never exposes pin_hash', async () => {
      const pinHash = hashPin('4829');
      setupStaffMemberLookup({
        id: STAFF_1_ID,
        full_name: 'Priya Sharma',
        cashier_code: 'C01',
        store_id: STORE_1_ID,
        is_active: true,
        pin_hash: pinHash,
        failed_pin_attempts: 0,
        locked_until: null,
      });
      mockAdminRpc
        .mockResolvedValueOnce({
          data: {
            id: 'sess-new',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            success: true,
            created: true,
            reused: false,
            session_id: '55555555-5555-5555-5555-555555555511',
            terminal_id: '00000000-0000-0000-0000-000000000002',
            store_id: STORE_1_ID,
            status: 'ACTIVE',
          },
          error: null,
        });

      const formData = new FormData();
      formData.append('employeeCode', 'c01');
      formData.append('pin', '4829');

      const res = await loginStaffPinAction(null, formData);
      expect(res.success).toBe(true);
      expect(res.billingActivation).toMatchObject({
        activated: true,
        created: true,
        reused: false,
        sessionId: '55555555-5555-5555-5555-555555555511',
      });
      expect(res.billingWarning).toBeUndefined();
      expect(mockAdminRpc).toHaveBeenCalledWith(
        'create_staff_auth_session',
        expect.objectContaining({
          p_staff_member_id: STAFF_1_ID,
          p_store_id: STORE_1_ID,
          p_token_hash: expect.any(String),
        })
      );
      expect(mockAdminRpc).toHaveBeenCalledWith(
        'ensure_active_billing_session_as_staff',
        expect.objectContaining({
          p_session_token_hash: expect.any(String),
          p_terminal_id: null,
        })
      );
      expect(res.staff).toEqual({
        id: STAFF_1_ID,
        fullName: 'Priya Sharma',
        employeeCode: 'C01',
        storeId: STORE_1_ID,
        role: 'staff',
      });
      expect(JSON.stringify(res)).not.toContain('pin_hash');
      expect(JSON.stringify(res)).not.toContain(pinHash);

      expect(mockCookieStore.set).toHaveBeenCalledWith(
        STAFF_SESSION_COOKIE_NAME,
        expect.any(String),
        expect.objectContaining({
          httpOnly: true,
          sameSite: 'lax',
          path: '/',
        })
      );
      expect(mockSignOut).toHaveBeenCalled();
    });

    it('allows valid Staff PIN login to succeed with warning when billing activation RPC fails, and never activates on legacy email/password login', async () => {
      const pinHash = hashPin('9182');
      setupStaffMemberLookup({
        id: STAFF_1_ID,
        full_name: 'Priya Sharma',
        cashier_code: 'C01',
        store_id: STORE_1_ID,
        is_active: true,
        pin_hash: pinHash,
        failed_pin_attempts: 0,
        locked_until: null,
      });
      mockAdminRpc
        .mockResolvedValueOnce({
          data: {
            id: 'sess-new',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: null,
          error: { message: 'Transient database error' },
        });

      const formData = new FormData();
      formData.append('employeeCode', 'C01');
      formData.append('pin', '9182');

      const res = await loginStaffPinAction(null, formData);
      expect(res.success).toBe(true);
      expect(res.billingActivation?.activated).toBe(false);
      expect(res.billingWarning).toMatch(/automatic billing activation failed/i);
      expect(mockCookieStore.set).toHaveBeenCalledWith(
        'everytime_billing_warning',
        expect.any(String),
        expect.objectContaining({ httpOnly: true })
      );

      // Legacy Staff email/password login remains unchanged (does not invoke auto-activation RPC)
      mockSsrRpc.mockClear();
      mockAdminRpc.mockClear();
      mockSignInWithPassword.mockResolvedValueOnce({
        data: { user: { id: 'legacy-staff-id', email: 'staff@everytimecreamery.com' } },
        error: null,
      });
      mockSsrFrom.mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: 'legacy-staff-id',
                role: 'staff',
                full_name: 'Legacy Staff',
                store_id: STORE_1_ID,
                is_active: true,
              },
              error: null,
            }),
          }),
        }),
      });
      const legacyForm = new FormData();
      legacyForm.append('email', 'staff@everytimecreamery.com');
      legacyForm.append('password', 'StaffPassword123!');
      const legacyRes = await loginStaffAction(null, legacyForm);
      expect(legacyRes.success).toBe(true);
      expect(mockSsrRpc).not.toHaveBeenCalled();
      expect(mockAdminRpc).not.toHaveBeenCalled();
    });

    it('returns identical generic error for wrong PIN, unknown employee code, and inactive staff', async () => {
      const pinHash = hashPin('4829');

      // Wrong PIN
      setupStaffMemberLookup({
        id: STAFF_1_ID,
        full_name: 'Priya Sharma',
        cashier_code: 'C01',
        store_id: STORE_1_ID,
        is_active: true,
        pin_hash: pinHash,
        failed_pin_attempts: 0,
        locked_until: null,
      });
      const wrongPinForm = new FormData();
      wrongPinForm.append('employeeCode', 'C01');
      wrongPinForm.append('pin', '9999');
      const wrongPinRes = await loginStaffPinAction(null, wrongPinForm);

      // Unknown employee code
      setupStaffMemberLookup(null);
      const unknownForm = new FormData();
      unknownForm.append('employeeCode', 'UNKNOWN99');
      unknownForm.append('pin', '9999');
      const unknownRes = await loginStaffPinAction(null, unknownForm);

      // Inactive staff
      setupStaffMemberLookup({
        id: STAFF_2_ID,
        full_name: 'Former Staff',
        cashier_code: 'C02',
        store_id: STORE_1_ID,
        is_active: false,
        pin_hash: pinHash,
        failed_pin_attempts: 0,
        locked_until: null,
      });
      const inactiveForm = new FormData();
      inactiveForm.append('employeeCode', 'C02');
      inactiveForm.append('pin', '4829');
      const inactiveRes = await loginStaffPinAction(null, inactiveForm);

      expect(wrongPinRes.success).toBe(false);
      expect(unknownRes.success).toBe(false);
      expect(inactiveRes.success).toBe(false);
      expect(wrongPinRes.error).toBe('Invalid employee code or PIN.');
      expect(unknownRes.error).toBe(wrongPinRes.error);
      expect(inactiveRes.error).toBe(wrongPinRes.error);
      expect(mockCookieStore.set).not.toHaveBeenCalled();
    });

    it('enforces brute-force lockout after 5 failed PIN attempts', async () => {
      const pinHash = hashPin('4829');
      setupStaffMemberLookup({
        id: STAFF_1_ID,
        full_name: 'Priya Sharma',
        cashier_code: 'C01',
        store_id: STORE_1_ID,
        is_active: true,
        pin_hash: pinHash,
        failed_pin_attempts: 0,
        locked_until: null,
      });

      for (let i = 0; i < 5; i += 1) {
        const fd = new FormData();
        fd.append('employeeCode', 'C01');
        fd.append('pin', '0000');
        const attempt = await loginStaffPinAction(null, fd);
        expect(attempt.success).toBe(false);
        expect(attempt.error).toBe('Invalid employee code or PIN.');
      }

      // 6th attempt even with valid PIN is blocked by rate limit
      const validFd = new FormData();
      validFd.append('employeeCode', 'C01');
      validFd.append('pin', '4829');
      const blocked = await loginStaffPinAction(null, validFd);
      expect(blocked.success).toBe(false);
      expect(blocked.error).toMatch(/too many failed login attempts/i);
    });

    it('sets secure cookie attribute in production and supports API login/session/logout', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      expect(getStaffSessionCookieOptions().secure).toBe(true);
      expect(getStaffSessionCookieOptions().httpOnly).toBe(true);
      expect(getStaffSessionCookieOptions().sameSite).toBe('lax');
      vi.unstubAllEnvs();

      const pinHash = hashPin('7777');
      setupStaffMemberLookup({
        id: STAFF_1_ID,
        full_name: 'Priya Sharma',
        cashier_code: 'C01',
        store_id: STORE_1_ID,
        is_active: true,
        pin_hash: pinHash,
        failed_pin_attempts: 0,
        locked_until: null,
      });

      mockAdminRpc
        .mockResolvedValueOnce({
          data: {
            id: 'sess-api-1',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            success: true,
            created: false,
            reused: true,
            session_id: '55555555-5555-5555-5555-555555555522',
            terminal_id: '00000000-0000-0000-0000-000000000002',
            store_id: STORE_1_ID,
            status: 'ACTIVE',
          },
          error: null,
        });

      const loginReq = new NextRequest('http://localhost:3000/api/auth/staff/login', {
        method: 'POST',
        body: JSON.stringify({ employeeCode: 'C01', pin: '7777' }),
        headers: { 'Content-Type': 'application/json' },
      });
      const loginRes = await staffLoginApiPost(loginReq);
      expect(loginRes.status).toBe(200);
      const loginJson = await loginRes.json();
      expect(loginJson.success).toBe(true);
      expect(loginJson.billingActivation).toMatchObject({
        activated: true,
        reused: true,
        sessionId: '55555555-5555-5555-5555-555555555522',
      });
      expect(JSON.stringify(loginJson)).not.toContain('pin_hash');
      const setCookieHeader = loginRes.headers.get('set-cookie') || '';
      expect(setCookieHeader).toContain(STAFF_SESSION_COOKIE_NAME);
      expect(setCookieHeader.toLowerCase()).toContain('httponly');

      // Unauthenticated session API returns 401
      const unauthSessRes = await staffSessionApiGet(
        new NextRequest('http://localhost:3000/api/auth/staff/session')
      );
      expect(unauthSessRes.status).toBe(401);

      // Expired / revoked token returns 401 and clears cookie
      mockAdminRpc.mockResolvedValueOnce({ data: { valid: false }, error: null });
      const expiredReq = new NextRequest('http://localhost:3000/api/auth/staff/session', {
        headers: { cookie: `${STAFF_SESSION_COOKIE_NAME}=expired-token-value-1234567890` },
      });
      const expiredSessRes = await staffSessionApiGet(expiredReq);
      expect(expiredSessRes.status).toBe(401);

      // Logout atomically stops terminal billing, revokes staff session, and clears auth + warning cookies
      mockAdminRpc.mockClear();
      mockSsrRpc.mockClear();
      mockAdminRpc
        .mockResolvedValueOnce({
          data: {
            success: true,
            idempotent: false,
            logged_out: true,
            billing_stopped: true,
            staff_session_id: 'sess-api-1',
            billing_session_id: '55555555-5555-5555-5555-555555555522',
            terminal_id: '00000000-0000-0000-0000-000000000002',
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            success: true,
            idempotent: true,
            logged_out: false,
            already_revoked: true,
            billing_stopped: false,
            staff_session_id: 'sess-api-1',
            billing_session_id: null,
            terminal_id: null,
          },
          error: null,
        });

      const logoutReq = new NextRequest('http://localhost:3000/api/auth/staff/logout', {
        method: 'POST',
        headers: {
          cookie: `${STAFF_SESSION_COOKIE_NAME}=valid-opaque-staff-session-token-1234567890; everytime_billing_warning=stale-warning`,
        },
      });
      const logoutRes = await staffLogoutApiPost(logoutReq);
      expect(logoutRes.status).toBe(200);
      const logoutJson = await logoutRes.json();
      expect(logoutJson).toEqual({
        success: true,
        billingStopped: true,
        idempotent: false,
      });
      expect(mockAdminRpc).toHaveBeenCalledWith(
        'logout_staff_session',
        expect.objectContaining({
          p_session_token_hash: expect.any(String),
          p_revoked_reason: 'USER_LOGOUT',
          p_stop_reason: 'Staff logout',
          p_terminal_id: null,
        })
      );
      const logoutSetCookie = logoutRes.headers.get('set-cookie') || '';
      expect(logoutSetCookie).toContain(STAFF_SESSION_COOKIE_NAME);
      expect(logoutSetCookie).toContain('everytime_billing_warning');

      // Repeated API logout with same token is idempotent and does not stop again
      const repeatLogoutRes = await staffLogoutApiPost(logoutReq);
      expect(repeatLogoutRes.status).toBe(200);
      const repeatLogoutJson = await repeatLogoutRes.json();
      expect(repeatLogoutJson).toEqual({
        success: true,
        billingStopped: false,
        idempotent: true,
      });

      // Server action logoutStaffAction calls logout_staff_session, clears cookies, and redirects
      mockAdminRpc.mockClear();
      mockCookieStore.set.mockClear();
      mockAdminRpc.mockResolvedValueOnce({
        data: {
          success: true,
          idempotent: false,
          logged_out: true,
          billing_stopped: true,
          staff_session_id: 'sess-action-1',
          billing_session_id: '55555555-5555-5555-5555-555555555522',
          terminal_id: '00000000-0000-0000-0000-000000000002',
        },
        error: null,
      });
      mockCookieStore.get.mockReturnValue(undefined);
      mockCookieStore.getAll.mockReturnValue([
        { name: STAFF_SESSION_COOKIE_NAME, value: 'valid-opaque-staff-session-token-1234567890' },
        { name: 'everytime_billing_warning', value: 'old-warning' },
      ]);
      await expect(logoutStaffAction()).rejects.toThrow('NEXT_REDIRECT:/owner/login?mode=staff');
      expect(mockAdminRpc).toHaveBeenCalledWith(
        'logout_staff_session',
        expect.objectContaining({
          p_session_token_hash: expect.any(String),
          p_revoked_reason: 'USER_LOGOUT',
          p_stop_reason: 'Staff logout',
        })
      );
      expect(mockCookieStore.set).toHaveBeenCalledWith(
        STAFF_SESSION_COOKIE_NAME,
        '',
        expect.objectContaining({ maxAge: 0 })
      );
      expect(mockCookieStore.set).toHaveBeenCalledWith(
        'everytime_billing_warning',
        '',
        expect.objectContaining({ maxAge: 0 })
      );
      expect(mockSsrRpc).not.toHaveBeenCalled();

      // Owner-on-POS logoutStaffAction (no staff PIN cookie) signs out Supabase without stopping billing
      mockAdminRpc.mockClear();
      mockSignOut.mockClear();
      mockCookieStore.get.mockReturnValue(undefined);
      mockCookieStore.getAll.mockReturnValue([]);
      await expect(logoutStaffAction()).rejects.toThrow('NEXT_REDIRECT:/owner/login?mode=staff');
      expect(mockAdminRpc).not.toHaveBeenCalled();
      expect(mockSignOut).toHaveBeenCalledTimes(1);
    });

    it('retries transient atomic logout RPC failure and never falls back to session-only revocation on permanent failure', async () => {
      // 1. Transient failure on first attempt succeeds on retry without calling from('staff_sessions').update
      mockAdminRpc.mockClear();
      mockAdminFrom.mockClear();
      mockAdminRpc
        .mockResolvedValueOnce({
          data: null,
          error: { message: 'Temporary connection reset' },
        })
        .mockResolvedValueOnce({
          data: {
            success: true,
            idempotent: false,
            logged_out: true,
            billing_stopped: true,
            staff_session_id: 'sess-retry-1',
            billing_session_id: '55555555-5555-5555-5555-555555555533',
            terminal_id: '00000000-0000-0000-0000-000000000002',
          },
          error: null,
        });

      const retryReq = new NextRequest('http://localhost:3000/api/auth/staff/logout', {
        method: 'POST',
        headers: {
          cookie: `${STAFF_SESSION_COOKIE_NAME}=valid-opaque-staff-session-token-1234567890`,
        },
      });
      const retryRes = await staffLogoutApiPost(retryReq);
      expect(retryRes.status).toBe(200);
      expect(await retryRes.json()).toEqual({
        success: true,
        billingStopped: true,
        idempotent: false,
      });
      expect(mockAdminRpc).toHaveBeenCalledTimes(2);
      expect(mockAdminFrom).not.toHaveBeenCalled();

      // 2. Permanent atomic logout RPC failure: API returns 500, preserves cookie for safe retry, and NEVER revokes session alone
      mockAdminRpc.mockClear();
      mockAdminFrom.mockClear();
      mockAdminRpc.mockResolvedValue({
        data: null,
        error: { message: 'Database unavailable' },
      });

      const failReq = new NextRequest('http://localhost:3000/api/auth/staff/logout', {
        method: 'POST',
        headers: {
          cookie: `${STAFF_SESSION_COOKIE_NAME}=valid-opaque-staff-session-token-1234567890`,
        },
      });
      const failRes = await staffLogoutApiPost(failReq);
      expect(failRes.status).toBe(500);
      const failJson = await failRes.json();
      expect(failJson.success).toBe(false);
      expect(failJson.billingStopped).toBe(false);
      expect(failJson.error).toMatch(/Database unavailable/i);
      expect(failRes.headers.get('set-cookie')).toBeNull();
      expect(mockAdminFrom).not.toHaveBeenCalled();

      // 3. Server action logoutStaffAction throws on atomic failure, keeps cookies intact, and does NOT redirect
      mockCookieStore.set.mockClear();
      mockCookieStore.delete.mockClear();
      mockSignOut.mockClear();
      mockRedirect.mockClear();
      mockCookieStore.get.mockImplementation((name: string) =>
        name === STAFF_SESSION_COOKIE_NAME
          ? { value: 'valid-opaque-staff-session-token-1234567890' }
          : undefined
      );
      mockCookieStore.getAll.mockReturnValue([
        { name: STAFF_SESSION_COOKIE_NAME, value: 'valid-opaque-staff-session-token-1234567890' },
      ]);

      await expect(logoutStaffAction()).rejects.toThrow(/Database unavailable/i);
      expect(mockCookieStore.set).not.toHaveBeenCalled();
      expect(mockCookieStore.delete).not.toHaveBeenCalled();
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(mockRedirect).not.toHaveBeenCalled();
      expect(mockAdminFrom).not.toHaveBeenCalled();
    });
  });

  describe('3. Owner Auth Hardening (Store Check & Logout Cleanup)', () => {
    it('rejects owner account without store assignment and signs out', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: { user: { id: OWNER_1_ID, email: 'owner@everytimecreamery.com' } },
        error: null,
      });
      mockSsrFrom.mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: OWNER_1_ID,
                role: 'owner',
                full_name: 'Unassigned Owner',
                store_id: null,
                is_active: true,
              },
              error: null,
            }),
          }),
        }),
      });

      const fd = new FormData();
      fd.append('email', 'owner@everytimecreamery.com');
      fd.append('password', 'OwnerPass123!');
      const res = await loginOwnerAction(null, fd);
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/not assigned to a store/i);
      expect(mockSignOut).toHaveBeenCalled();
    });

    it('owner logout signs out Supabase and revokes any leftover staff cookie', async () => {
      mockCookieStore.getAll.mockReturnValue([
        { name: STAFF_SESSION_COOKIE_NAME, value: 'leftover-staff-token-1234567890' },
      ]);
      const updateFn = vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          is: vi.fn().mockResolvedValue({ error: null }),
        }),
      });
      mockAdminFrom.mockImplementation(() => ({ update: updateFn }));

      await expect(logoutOwnerAction()).rejects.toThrow('NEXT_REDIRECT:/owner/login');
      expect(mockSignOut).toHaveBeenCalled();
      expect(updateFn).toHaveBeenCalledWith(
        expect.objectContaining({ revoked_reason: 'OWNER_LOGOUT' })
      );
    });
  });

  describe('4. Authorization Boundaries, Store Isolation & Spoofing Defense', () => {
    it('blocks PIN-authenticated staff from /owner routes, /api/owner/*, and owner server actions', async () => {
      const rawToken = setupValidStaffPinCookie();

      // requireOwner throws ForbiddenRoleError (not treated as owner)
      await expect(requireOwner()).rejects.toThrow(ForbiddenRoleError);

      // requireStaff succeeds with staff_pin identity
      const staffAuth = await requireStaff();
      expect(staffAuth.authType).toBe('staff_pin');
      expect(staffAuth.profile.id).toBe(STAFF_1_ID);
      expect(staffAuth.profile.store_id).toBe(STORE_1_ID);

      // Middleware allows staff on /staff, blocks staff on /owner and /api/owner/*
      const staffPageRes = await updateSession(
        new NextRequest('http://localhost:3000/staff', {
          headers: { cookie: `${STAFF_SESSION_COOKIE_NAME}=${rawToken}` },
        })
      );
      expect(staffPageRes.status).not.toBe(307);

      const ownerPageRes = await updateSession(
        new NextRequest('http://localhost:3000/owner', {
          headers: { cookie: `${STAFF_SESSION_COOKIE_NAME}=${rawToken}` },
        })
      );
      expect(ownerPageRes.status).toBe(307);
      expect(ownerPageRes.headers.get('location')).toBe(
        'http://localhost:3000/owner/login?error=unauthorized'
      );

      const ownerApiRes = await updateSession(
        new NextRequest('http://localhost:3000/api/owner/billing-stream', {
          headers: { cookie: `${STAFF_SESSION_COOKIE_NAME}=${rawToken}` },
        })
      );
      expect(ownerApiRes.status).toBe(403);

      // Protected owner server actions reject PIN-authenticated staff
      const menuRes = await saveMenuItemAction({
        name: 'Forbidden Item',
        category_id: 'gelato',
        base_price_paise: 9900,
      });
      expect(menuRes.success).toBe(false);
      expect(menuRes.error).toMatch(/forbidden/i);

      const createStaffRes = await createStaffMemberAction({
        fullName: 'Rogue Staff',
        cashierCode: 'C99',
      });
      expect(createStaffRes.success).toBe(false);
      expect(createStaffRes.error).toMatch(/forbidden/i);

      const setPinRes = await setStaffMemberPinAction(STAFF_1_ID, '9999');
      expect(setPinRes.success).toBe(false);
      expect(setPinRes.error).toMatch(/forbidden/i);

      const updateOrderRes = await updateOrderAction('ord-1', {
        status: 'VOID',
        cancelled_reason: 'Hacked',
      });
      expect(updateOrderRes.success).toBe(false);
      expect(updateOrderRes.error).toMatch(/forbidden/i);

      const monitorRes = await getOwnerBillingMonitoringAction();
      expect(monitorRes.success).toBe(false);
      expect(monitorRes.error).toMatch(/forbidden/i);

      // Owner SSE endpoint rejects PIN-authenticated staff with 403 and unauthenticated with 401
      const sseForbidden = await ownerBillingStreamGet(
        new NextRequest('http://localhost:3000/api/owner/billing-stream?mode=snapshot')
      );
      expect(sseForbidden.status).toBe(403);

      mockCookieStore.get.mockReturnValue(undefined);
      mockCookieStore.getAll.mockReturnValue([]);
      const sseUnauth = await ownerBillingStreamGet(
        new NextRequest('http://localhost:3000/api/owner/billing-stream?mode=snapshot')
      );
      expect(sseUnauth.status).toBe(401);
    });

    it('enforces store isolation and blocks staff identity spoofing on billing/checkout actions', async () => {
      setupValidStaffPinCookie();

      // Wrong store on startBillingSessionAction is rejected
      const wrongStoreRes = await startBillingSessionAction({
        storeId: STORE_2_ID,
      });
      expect(wrongStoreRes.success).toBe(false);
      expect(wrongStoreRes.error).toMatch(/another store/i);

      // Spoofing another staffMemberId on startBillingSessionAction is rejected
      const spoofStaffRes = await startBillingSessionAction({
        storeId: STORE_1_ID,
        staffMemberId: STAFF_2_ID,
      });
      expect(spoofStaffRes.success).toBe(false);
      expect(spoofStaffRes.error).toMatch(/another employee identity/i);

      // Spoofing cashierId on submitOrderAction is rejected
      const spoofCheckoutRes = await submitOrderAction({
        order: {
          id: '44444444-4444-4444-8444-444444444001',
          token: 'T1-001',
          status: 'COMPLETED',
          items: [
            {
              lineId: 'l1',
              productId: 'gelato-madagascar-vanilla',
              productName: 'Madagascar Vanilla',
              unitPricePaise: 9900,
              quantity: 1,
              lineTotalPaise: 9900,
            },
          ],
          subtotalPaise: 9900,
          discountPaise: 0,
          taxPreviewPaise: 495,
          cgstPaise: 248,
          sgstPaise: 247,
          totalPaise: 10395,
          totalPayablePaise: 10395,
          totalQuantity: 1,
          discount: { type: 'none', percent: 0 },
          taxConfig: { ratePercent: 5, isProvisional: false },
          paymentStatus: 'PAID',
          paymentMethod: 'CASH',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        },
        method: 'CASH',
        cashierId: STAFF_2_ID,
      });
      expect(spoofCheckoutRes.success).toBe(false);
      expect(spoofCheckoutRes.error).toMatch(/impersonation/i);

      // Spoofing another staffMemberId on offline sync via submitOrderAction is also rejected
      const spoofOfflineStaffRes = await submitOrderAction({
        order: {
          id: '44444444-4444-4444-8444-444444444002',
          token: 'T1-002',
          status: 'COMPLETED',
          items: [
            {
              lineId: 'l1',
              productId: 'gelato-madagascar-vanilla',
              productName: 'Madagascar Vanilla',
              unitPricePaise: 9900,
              quantity: 1,
              lineTotalPaise: 9900,
            },
          ],
          subtotalPaise: 9900,
          discountPaise: 0,
          taxPreviewPaise: 495,
          cgstPaise: 248,
          sgstPaise: 247,
          totalPaise: 10395,
          totalPayablePaise: 10395,
          totalQuantity: 1,
          discount: { type: 'none', percent: 0 },
          taxConfig: { ratePercent: 5, isProvisional: false },
          paymentStatus: 'PAID',
          paymentMethod: 'CASH',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        },
        method: 'CASH',
        staffMemberId: STAFF_2_ID,
        submissionMode: 'OFFLINE_SYNC',
      });
      expect(spoofOfflineStaffRes.success).toBe(false);
      expect(spoofOfflineStaffRes.error).toMatch(/impersonation/i);

      // Expired/revoked cookie on /staff redirects to login with session_expired
      mockAdminRpc.mockResolvedValueOnce({ data: { valid: false }, error: null });
      const expiredStaffPage = await updateSession(
        new NextRequest('http://localhost:3000/staff', {
          headers: { cookie: `${STAFF_SESSION_COOKIE_NAME}=revoked-staff-token-1234567890` },
        })
      );
      expect(expiredStaffPage.status).toBe(307);
      expect(expiredStaffPage.headers.get('location')).toBe(
        'http://localhost:3000/owner/login?redirect=%2Fstaff&error=session_expired'
      );

      // Unauthenticated requireStaff throws AuthenticationRequiredError
      mockCookieStore.get.mockReturnValue(undefined);
      mockCookieStore.getAll.mockReturnValue([]);
      await expect(requireStaff()).rejects.toThrow(AuthenticationRequiredError);
    });
  });

  describe('5. Owner PIN Management Action Never Exposes Hashes', () => {
    it('setStaffMemberPinAction hashes PIN via scrypt and returns only metadata', async () => {
      mockGetUser.mockResolvedValueOnce({
        data: { user: { id: OWNER_1_ID, email: 'owner@everytimecreamery.com' } },
        error: null,
      });
      mockSsrFrom.mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: OWNER_1_ID,
                store_id: STORE_1_ID,
                role: 'owner',
                full_name: 'Owner One',
                cashier_code: 'OWNER',
                is_active: true,
              },
              error: null,
            }),
          }),
        }),
      });
      mockSsrRpc.mockResolvedValueOnce({
        data: {
          success: true,
          staff_member_id: STAFF_1_ID,
          pin_updated_at: '2026-11-29T12:00:00Z',
        },
        error: null,
      });

      const res = await setStaffMemberPinAction(STAFF_1_ID, '5678');
      expect(res.success).toBe(true);
      expect(mockSsrRpc).toHaveBeenCalledWith(
        'set_staff_member_pin',
        expect.objectContaining({
          p_staff_member_id: STAFF_1_ID,
          p_pin_hash: expect.stringMatching(/^scrypt\$16384\$8\$1\$/),
        })
      );
      expect(JSON.stringify(res)).not.toContain('5678');
      expect(JSON.stringify(res)).not.toContain('scrypt$');
      expect(JSON.stringify(res)).not.toContain('pin_hash');
    });
  });
});
