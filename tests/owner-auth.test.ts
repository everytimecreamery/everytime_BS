import { describe, it, expect, vi, beforeEach } from 'vitest';
import { loginOwnerAction, logoutOwnerAction } from '@/app/owner/login/actions';
import { getCurrentProfile, requireOwner } from '@/lib/auth/rbac';
import { updateSession } from '@/utils/supabase/middleware';
import { NextRequest } from 'next/server';

// Mock next/headers
const mockCookieStore = {
  getAll: vi.fn().mockReturnValue([]),
  set: vi.fn(),
  delete: vi.fn(),
};

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => mockCookieStore),
}));

// Mock next/navigation
const mockRedirect = vi.fn();
vi.mock('next/navigation', () => ({
  redirect: (url: string) => mockRedirect(url),
}));

// Mock @/utils/supabase/server
const mockGetUser = vi.fn();
const mockSignInWithPassword = vi.fn();
const mockSignOut = vi.fn();
const mockProfileSelect = vi.fn();
const mockProfileEq = vi.fn();
const mockProfileMaybeSingle = vi.fn();
const mockRpc = vi.fn();

const mockServerSupabase = {
  auth: {
    getUser: mockGetUser,
    signInWithPassword: mockSignInWithPassword,
    signOut: mockSignOut,
  },
  rpc: mockRpc,
  from: vi.fn((table: string) => {
    if (table === 'profiles') {
      return {
        select: mockProfileSelect.mockReturnValue({
          eq: mockProfileEq.mockReturnValue({
            maybeSingle: mockProfileMaybeSingle,
          }),
        }),
      };
    }
    return {
      select: vi.fn(),
    };
  }),
};

vi.mock('@/utils/supabase/server', () => ({
  createClient: vi.fn(() => mockServerSupabase),
}));

// Mock @supabase/ssr for middleware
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

describe('Phase 1: Owner Authentication Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRpc.mockResolvedValue({
      data: {
        success: true,
        created: true,
        reused: false,
        session_id: '55555555-5555-5555-5555-555555555501',
        terminal_id: '00000000-0000-0000-0000-000000000002',
        store_id: '00000000-0000-0000-0000-000000000001',
        status: 'ACTIVE',
      },
      error: null,
    });
  });

  describe('1. Input Validation & Invalid Email Handling', () => {
    it('rejects empty email or password', async () => {
      const formData = new FormData();
      formData.append('email', '');
      formData.append('password', '');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/please enter both/i);
    });

    it('rejects invalid email formats', async () => {
      const formData = new FormData();
      formData.append('email', 'not-a-valid-email');
      formData.append('password', 'SecretPassword123!');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/valid email address/i);
    });
  });

  describe('2. Supabase Password Authentication & Invalid Credentials', () => {
    it('returns error on invalid credentials', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: { user: null },
        error: { message: 'Invalid login credentials' },
      });

      const formData = new FormData();
      formData.append('email', 'owner@everytimecreamery.com');
      formData.append('password', 'WrongPassword!');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/invalid email or password/i);
    });
  });

  describe('3. Missing Profile Handling', () => {
    it('signs out and rejects if user profile is missing in database', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: {
          user: { id: 'user-without-profile', email: 'owner@everytimecreamery.com' },
        },
        error: null,
      });

      mockProfileMaybeSingle.mockResolvedValueOnce({
        data: null,
        error: null,
      });

      const formData = new FormData();
      formData.append('email', 'owner@everytimecreamery.com');
      formData.append('password', 'ValidPassword123!');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/profile not found/i);
      expect(mockSignOut).toHaveBeenCalled();
    });
  });

  describe('4. Role-Based Access Control: Staff Account Rejection', () => {
    it('strictly rejects staff account attempting owner login and revokes session', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: {
          user: { id: 'staff-user-id', email: 'staff@everytimecreamery.com' },
        },
        error: null,
      });

      mockProfileMaybeSingle.mockResolvedValueOnce({
        data: {
          id: 'staff-user-id',
          role: 'staff',
          full_name: 'Cashier Staff',
          store_id: '00000000-0000-0000-0000-000000000001',
        },
        error: null,
      });

      const formData = new FormData();
      formData.append('email', 'staff@everytimecreamery.com');
      formData.append('password', 'StaffPassword123!');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Access denied: This login is reserved for Owners only/i);
      expect(mockSignOut).toHaveBeenCalled();
    });
  });

  describe('5. Valid Owner Authentication (No Automatic Billing Activation)', () => {
    it('successfully authenticates owner user with owner role without activating billing', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: {
          user: { id: 'owner-user-id', email: 'owner@everytimecreamery.com' },
        },
        error: null,
      });

      mockProfileMaybeSingle.mockResolvedValueOnce({
        data: {
          id: 'owner-user-id',
          role: 'owner',
          full_name: 'Store Owner',
          store_id: '00000000-0000-0000-0000-000000000001',
        },
        error: null,
      });

      const formData = new FormData();
      formData.append('email', 'owner@everytimecreamery.com');
      formData.append('password', 'OwnerPassword123!');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
      expect(result.billingActivation).toBeUndefined();
      expect(result.billingWarning).toBeUndefined();
      expect(mockRpc).not.toHaveBeenCalled();
      expect(mockSignOut).not.toHaveBeenCalled();
    });

    it('clears any stale staff billing warning cookie on owner login and never invokes billing activation or stop RPCs', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: { user: null },
        error: { message: 'Invalid login credentials' },
      });

      const badForm = new FormData();
      badForm.append('email', 'owner@everytimecreamery.com');
      badForm.append('password', 'WrongPass!');
      const badRes = await loginOwnerAction(null, badForm);
      expect(badRes.success).toBe(false);
      expect(mockRpc).not.toHaveBeenCalled();

      mockCookieStore.getAll.mockReturnValue([
        {
          name: 'everytime_billing_warning',
          value: 'Stale staff warning',
        },
      ]);
      mockSignInWithPassword.mockResolvedValueOnce({
        data: {
          user: { id: 'owner-user-id', email: 'owner@everytimecreamery.com' },
        },
        error: null,
      });
      mockProfileMaybeSingle.mockResolvedValueOnce({
        data: {
          id: 'owner-user-id',
          role: 'owner',
          full_name: 'Store Owner',
          store_id: '00000000-0000-0000-0000-000000000001',
        },
        error: null,
      });

      try {
        const okForm = new FormData();
        okForm.append('email', 'owner@everytimecreamery.com');
        okForm.append('password', 'OwnerPassword123!');
        const okRes = await loginOwnerAction(null, okForm);
        expect(okRes.success).toBe(true);
        expect(okRes.billingActivation).toBeUndefined();
        expect(okRes.billingWarning).toBeUndefined();
        expect(mockRpc).not.toHaveBeenCalled();
        expect(mockCookieStore.set).toHaveBeenCalledWith(
          'everytime_billing_warning',
          '',
          expect.objectContaining({ maxAge: 0, path: '/' })
        );
      } finally {
        mockCookieStore.getAll.mockReturnValue([]);
      }
    });
  });

  describe('6. Logout Functionality', () => {
    it('signs out user from Supabase, redirects to /owner/login, and never stops billing', async () => {
      await logoutOwnerAction();
      expect(mockSignOut).toHaveBeenCalled();
      expect(mockRedirect).toHaveBeenCalledWith('/owner/login');
      expect(mockRpc).not.toHaveBeenCalled();
    });
  });

  describe('7. Middleware Protected Routes & Unauthorized Access', () => {
    it('redirects unauthenticated user accessing /owner to /owner/login', async () => {
      mockMiddlewareGetUser.mockResolvedValueOnce({
        data: { user: null },
      });

      const request = new NextRequest('http://localhost:3000/owner');
      const response = await updateSession(request);

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('http://localhost:3000/owner/login');
    });

    it('allows unauthenticated user accessing /owner/login', async () => {
      mockMiddlewareGetUser.mockResolvedValueOnce({
        data: { user: null },
      });

      const request = new NextRequest('http://localhost:3000/owner/login');
      const response = await updateSession(request);

      // Should not redirect
      expect(response.status).not.toBe(307);
    });

    it('redirects authenticated staff user accessing /owner to /owner/login?error=unauthorized', async () => {
      mockMiddlewareGetUser.mockResolvedValueOnce({
        data: { user: { id: 'staff-user-id' } },
      });

      mockMiddlewareProfileMaybeSingle.mockResolvedValueOnce({
        data: { role: 'staff' },
      });

      const request = new NextRequest('http://localhost:3000/owner');
      const response = await updateSession(request);

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe(
        'http://localhost:3000/owner/login?error=unauthorized'
      );
    });

    it('redirects authenticated owner visiting /owner/login back to /owner', async () => {
      mockMiddlewareGetUser.mockResolvedValueOnce({
        data: { user: { id: 'owner-user-id' } },
      });

      mockMiddlewareProfileMaybeSingle.mockResolvedValueOnce({
        data: { role: 'owner' },
      });

      const request = new NextRequest('http://localhost:3000/owner/login');
      const response = await updateSession(request);

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('http://localhost:3000/owner');
    });

    it('allows authenticated owner user to proceed to /owner', async () => {
      mockMiddlewareGetUser.mockResolvedValueOnce({
        data: { user: { id: 'owner-user-id' } },
      });

      mockMiddlewareProfileMaybeSingle.mockResolvedValueOnce({
        data: { role: 'owner' },
      });

      const request = new NextRequest('http://localhost:3000/owner');
      const response = await updateSession(request);

      // Should not redirect
      expect(response.status).not.toBe(307);
    });
  });

  describe('8. Legacy Schema Compatibility (Missing is_active), RLS Fail-Closed & Anti-Spoofing', () => {
    it('falls back safely without is_active when production profiles table returns 42703 for is_active', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: {
          user: {
            id: 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540',
            email: 'owner@everytimecreamery.com',
          },
        },
        error: null,
      });

      mockProfileMaybeSingle
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: '42703',
            message: 'column profiles.is_active does not exist',
          },
        })
        .mockResolvedValueOnce({
          data: {
            id: 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540',
            role: 'owner',
            full_name: 'Store Owner',
            store_id: '00000000-0000-0000-0000-000000000001',
          },
          error: null,
        });

      const formData = new FormData();
      formData.append('email', 'owner@everytimecreamery.com');
      formData.append('password', 'OwnerPassword123!');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(mockProfileSelect).toHaveBeenNthCalledWith(
        1,
        'id, role, full_name, store_id, is_active'
      );
      expect(mockProfileSelect).toHaveBeenNthCalledWith(
        2,
        'id, role, full_name, store_id'
      );
    });

    it('fails closed and signs out on RLS/permission errors (42501) without retrying', async () => {
      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockSignInWithPassword.mockResolvedValueOnce({
        data: {
          user: { id: 'owner-user-id', email: 'owner@everytimecreamery.com' },
        },
        error: null,
      });

      mockProfileMaybeSingle.mockResolvedValueOnce({
        data: null,
        error: {
          code: '42501',
          message: 'permission denied for table profiles',
        },
      });

      const formData = new FormData();
      formData.append('email', 'owner@everytimecreamery.com');
      formData.append('password', 'OwnerPassword123!');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/unable to verify account profile/i);
      expect(mockProfileSelect).toHaveBeenCalledTimes(1);
      expect(mockSignOut).toHaveBeenCalled();
      consoleErrSpy.mockRestore();
    });

    it('rejects deactivated owner accounts when is_active column is present and false', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: {
          user: { id: 'owner-user-id', email: 'owner@everytimecreamery.com' },
        },
        error: null,
      });

      mockProfileMaybeSingle.mockResolvedValueOnce({
        data: {
          id: 'owner-user-id',
          role: 'owner',
          full_name: 'Deactivated Owner',
          store_id: '00000000-0000-0000-0000-000000000001',
          is_active: false,
        },
        error: null,
      });

      const formData = new FormData();
      formData.append('email', 'owner@everytimecreamery.com');
      formData.append('password', 'OwnerPassword123!');

      const result = await loginOwnerAction(null, formData);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/deactivated/i);
      expect(mockSignOut).toHaveBeenCalled();
    });

    it('ignores browser-forged role, store_id, is_active, and id fields in FormData', async () => {
      mockSignInWithPassword.mockResolvedValueOnce({
        data: {
          user: { id: 'staff-user-id', email: 'staff@everytimecreamery.com' },
        },
        error: null,
      });

      mockProfileMaybeSingle.mockResolvedValueOnce({
        data: {
          id: 'staff-user-id',
          role: 'staff',
          full_name: 'Cashier Staff',
          store_id: '00000000-0000-0000-0000-000000000001',
          is_active: true,
        },
        error: null,
      });

      const tamperedForm = new FormData();
      tamperedForm.append('email', 'staff@everytimecreamery.com');
      tamperedForm.append('password', 'StaffPassword123!');
      tamperedForm.append('role', 'owner');
      tamperedForm.append('store_id', '00000000-0000-0000-0000-000000000001');
      tamperedForm.append('is_active', 'true');
      tamperedForm.append('id', 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540');

      const result = await loginOwnerAction(null, tamperedForm);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/reserved for Owners only/i);
      expect(mockProfileEq).toHaveBeenCalledWith('id', 'staff-user-id');
      expect(mockSignOut).toHaveBeenCalled();
    });

    it('allows middleware and requireOwner to resolve owner profile when profiles.is_active is absent (42703)', async () => {
      // Middleware: /owner access allowed via legacy fallback
      mockMiddlewareGetUser.mockResolvedValueOnce({
        data: { user: { id: 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540' } },
      });
      mockMiddlewareProfileMaybeSingle
        .mockResolvedValueOnce({
          data: null,
          error: { code: '42703', message: 'column profiles.is_active does not exist' },
        })
        .mockResolvedValueOnce({
          data: { role: 'owner' },
          error: null,
        });

      const ownerRes = await updateSession(new NextRequest('http://localhost:3000/owner'));
      expect(ownerRes.status).not.toBe(307);

      // Middleware: /owner/login redirects authenticated owner to /owner via legacy fallback
      mockMiddlewareGetUser.mockResolvedValueOnce({
        data: { user: { id: 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540' } },
      });
      mockMiddlewareProfileMaybeSingle
        .mockResolvedValueOnce({
          data: null,
          error: { code: '42703', message: 'column profiles.is_active does not exist' },
        })
        .mockResolvedValueOnce({
          data: { role: 'owner' },
          error: null,
        });

      const loginRedirectRes = await updateSession(
        new NextRequest('http://localhost:3000/owner/login')
      );
      expect(loginRedirectRes.status).toBe(307);
      expect(loginRedirectRes.headers.get('location')).toBe('http://localhost:3000/owner');

      // RBAC requireOwner & getCurrentProfile succeed via legacy fallback
      mockGetUser.mockResolvedValueOnce({
        data: {
          user: {
            id: 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540',
            email: 'owner@everytimecreamery.com',
          },
        },
        error: null,
      });
      mockProfileMaybeSingle
        .mockResolvedValueOnce({
          data: null,
          error: { code: '42703', message: 'column profiles.is_active does not exist' },
        })
        .mockResolvedValueOnce({
          data: {
            id: 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540',
            store_id: '00000000-0000-0000-0000-000000000001',
            role: 'owner',
            full_name: 'Store Owner',
            cashier_code: 'C01',
          },
          error: null,
        });

      const auth = await requireOwner();
      expect(auth.profile.role).toBe('owner');
      expect(auth.profile.store_id).toBe('00000000-0000-0000-0000-000000000001');
      expect(auth.profile.is_active).toBe(true);

      mockGetUser.mockResolvedValueOnce({
        data: {
          user: { id: 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540' },
        },
        error: null,
      });
      mockProfileMaybeSingle
        .mockResolvedValueOnce({
          data: null,
          error: { code: 'PGRST204', message: "Could not find the 'is_active' column of 'profiles' in the schema cache" },
        })
        .mockResolvedValueOnce({
          data: {
            id: 'fd0bc5a6-133f-4e03-90bb-e4fa2496e540',
            store_id: '00000000-0000-0000-0000-000000000001',
            role: 'owner',
            full_name: 'Store Owner',
            cashier_code: 'C01',
          },
          error: null,
        });

      const profile = await getCurrentProfile();
      expect(profile?.role).toBe('owner');
      expect(profile?.is_active).toBe(true);
    });
  });

  describe('7. Owner Logout Cookie Cleanup', () => {
    it('clears everytime_billing_warning cookie on logoutOwnerAction without stopping billing', async () => {
      mockCookieStore.getAll.mockReturnValue([
        {
          name: 'everytime_billing_warning',
          value: 'Billing could not auto-activate',
        },
      ]);
      mockSignOut.mockResolvedValueOnce({ error: null });

      try {
        await logoutOwnerAction();
      } finally {
        mockCookieStore.getAll.mockReturnValue([]);
      }

      expect(mockSignOut).toHaveBeenCalledTimes(1);
      expect(mockCookieStore.set).toHaveBeenCalledWith(
        'everytime_billing_warning',
        '',
        expect.objectContaining({ maxAge: 0, path: '/' })
      );
      expect(mockRpc).not.toHaveBeenCalledWith(
        'stop_billing_session',
        expect.anything()
      );
      expect(mockRedirect).toHaveBeenCalledWith('/owner/login');
    });
  });
});
