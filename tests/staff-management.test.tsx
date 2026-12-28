import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mockCookieStore = {
  getAll: vi.fn().mockReturnValue([]),
  set: vi.fn(),
  delete: vi.fn(),
};

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => mockCookieStore),
}));

const mockGetUser = vi.fn();
const mockSignInWithPassword = vi.fn();
const mockSignOut = vi.fn();
const mockFrom = vi.fn();
const mockRpc = vi.fn();
const mockCreateServerClient = vi.fn(() => ({
  auth: {
    getUser: mockGetUser,
    signInWithPassword: mockSignInWithPassword,
    signOut: mockSignOut,
  },
  from: mockFrom,
  rpc: mockRpc,
}));

vi.mock('@/utils/supabase/server', () => ({
  createClient: () => mockCreateServerClient(),
}));

const mockMiddlewareGetUser = vi.fn();
const mockMiddlewareProfileMaybeSingle = vi.fn();
vi.mock('@supabase/ssr', () => ({
  createBrowserClient: vi.fn(),
  createServerClient: vi.fn(() => ({
    auth: { getUser: mockMiddlewareGetUser },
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
  listStaffManagementDataAction,
  createStaffMemberAction,
  updateStaffMemberAction,
  setStaffMemberActiveAction,
} from '@/app/actions/staff';
import { requireStaff, requireOwner } from '@/lib/auth/rbac';
import { verifyPin } from '@/lib/auth/pin';
import { loginStaffAction } from '@/app/owner/login/actions';
import { updateSession } from '@/utils/supabase/middleware';
import { StaffManagementView } from '@/components/owner/StaffManagementView';

const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const STORE_2_ID = '00000000-0000-0000-0000-000000000002';
const EMP_1_ID = '11111111-1111-1111-1111-111111111111';
const EMP_2_ID = '22222222-2222-2222-2222-222222222222';

describe('Employee Records Management (StaffManagementView & Server Actions)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockOwnerAuth(profileOverrides: Record<string, any> = {}) {
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: 'owner-1', email: 'owner@everytimecreamery.com' } },
      error: null,
    });
    return {
      id: 'owner-1',
      store_id: STORE_1_ID,
      role: 'owner',
      full_name: 'Owner One',
      cashier_code: 'OWNER',
      is_active: true,
      ...profileOverrides,
    };
  }

  function mockStaffAuth() {
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: 'staff-1', email: 'staff@everytimecreamery.com' } },
      error: null,
    });
    return {
      id: 'staff-1',
      store_id: STORE_1_ID,
      role: 'staff',
      full_name: 'Counter Staff',
      cashier_code: 'C01',
      is_active: true,
    };
  }

  it('1. Owner can add an employee without store selection; server resolves single store and ignores client storeId', async () => {
    const ownerProfile = mockOwnerAuth();
    const insertSingleMock = vi.fn().mockResolvedValue({
      data: {
        id: EMP_1_ID,
        full_name: 'Priya Sharma',
        email: 'priya@everytimecreamery.com',
        phone: '+91 98765 43210',
        store_id: STORE_1_ID,
        cashier_code: 'C04',
        is_active: true,
        created_at: '2026-11-28T10:00:00Z',
        updated_at: '2026-11-28T10:00:00Z',
      },
      error: null,
    });
    const insertMock = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({ single: insertSingleMock }),
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue({ data: [{ id: STORE_1_ID }], error: null }),
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue({ data: [], error: null }),
          }),
          insert: insertMock,
        };
      }
      return {};
    });

    const res = await createStaffMemberAction({
      fullName: '  Priya Sharma  ',
      email: ' Priya@EverytimeCreamery.com ',
      phone: ' +91 98765 43210 ',
      cashierCode: 'c04',
    });

    expect(res.success).toBe(true);
    expect(res.data?.store_id).toBe(STORE_1_ID);
    expect(insertMock).toHaveBeenCalledWith({
      full_name: 'Priya Sharma',
      email: 'priya@everytimecreamery.com',
      phone: '+91 98765 43210',
      store_id: STORE_1_ID,
      cashier_code: 'C04',
      is_active: true,
    });

    // Any spoofed client-provided storeId is ignored in favor of server-resolved store
    mockOwnerAuth();
    const spoofedRes = await createStaffMemberAction({
      fullName: 'Priya Sharma',
      cashierCode: 'C05',
      storeId: STORE_2_ID,
    } as any);
    expect(spoofedRes.success).toBe(true);
    expect(insertMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        store_id: STORE_1_ID,
        cashier_code: 'C05',
      })
    );
  });

  it('2. Non-owner (staff or unauthenticated) cannot list, add, edit, or change status of employees', async () => {
    // Unauthenticated
    mockGetUser.mockResolvedValueOnce({ data: { user: null }, error: null });
    const unauthRes = await createStaffMemberAction({
      fullName: 'Test',
      cashierCode: 'C01',
    });
    expect(unauthRes.success).toBe(false);
    expect(unauthRes.error).toMatch(/authentication required/i);

    // Staff user blocked across all 4 employee actions
    const staffProfile = mockStaffAuth();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: staffProfile, error: null }),
            }),
          }),
        };
      }
      return {};
    });

    const listRes = await listStaffManagementDataAction();
    expect(listRes.success).toBe(false);
    expect(listRes.error).toMatch(/forbidden/i);

    mockStaffAuth();
    const createRes = await createStaffMemberAction({
      fullName: 'Unauthorized Hire',
      cashierCode: 'C02',
    });
    expect(createRes.success).toBe(false);
    expect(createRes.error).toMatch(/forbidden/i);

    mockStaffAuth();
    const updateRes = await updateStaffMemberAction(EMP_1_ID, {
      fullName: 'Edited',
      cashierCode: 'C02',
    });
    expect(updateRes.success).toBe(false);
    expect(updateRes.error).toMatch(/forbidden/i);

    mockStaffAuth();
    const statusRes = await setStaffMemberActiveAction(EMP_1_ID, false);
    expect(statusRes.success).toBe(false);
    expect(statusRes.error).toMatch(/forbidden/i);
  });

  it('3. Duplicate cashier codes, missing store, multiple stores, owner-store mismatch, and DB errors fail safely', async () => {
    let activeOwnerProfile = mockOwnerAuth();
    let storesQueryResult: { data: Array<{ id: string }> | null; error: any } = {
      data: [{ id: STORE_1_ID }],
      error: null,
    };
    const insertMock = vi.fn();

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: activeOwnerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(storesQueryResult),
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue({
              data: [{ id: EMP_1_ID, cashier_code: 'C01' }],
              error: null,
            }),
          }),
          insert: insertMock,
        };
      }
      return {};
    });

    // Duplicate cashier code (case-insensitive)
    const dupRes = await createStaffMemberAction({
      fullName: 'Duplicate Cashier',
      cashierCode: 'c01',
    });
    expect(dupRes.success).toBe(false);
    expect(dupRes.error).toMatch(/cashier code.*already assigned/i);
    expect(insertMock).not.toHaveBeenCalled();

    // Fails safely when no eligible store exists
    activeOwnerProfile = mockOwnerAuth();
    storesQueryResult = { data: [], error: null };
    const noStoreRes = await createStaffMemberAction({
      fullName: 'No Store Hire',
      cashierCode: 'C02',
    });
    expect(noStoreRes.success).toBe(false);
    expect(noStoreRes.error).toMatch(/no eligible store/i);
    expect(insertMock).not.toHaveBeenCalled();

    // Fails safely when multiple eligible stores exist
    activeOwnerProfile = mockOwnerAuth();
    storesQueryResult = { data: [{ id: STORE_1_ID }, { id: STORE_2_ID }], error: null };
    const multiStoreRes = await createStaffMemberAction({
      fullName: 'Multi Store Hire',
      cashierCode: 'C03',
    });
    expect(multiStoreRes.success).toBe(false);
    expect(multiStoreRes.error).toMatch(/multiple eligible stores/i);
    expect(insertMock).not.toHaveBeenCalled();

    // Fails safely when owner profile store does not match the single configured store
    activeOwnerProfile = mockOwnerAuth({ store_id: STORE_2_ID });
    storesQueryResult = { data: [{ id: STORE_1_ID }], error: null };
    const mismatchStoreRes = await createStaffMemberAction({
      fullName: 'Mismatch Store Hire',
      cashierCode: 'C04',
    });
    expect(mismatchStoreRes.success).toBe(false);
    expect(mismatchStoreRes.error).toMatch(/not associated with the configured store/i);
    expect(insertMock).not.toHaveBeenCalled();

    // Fails safely on DB error without exposing internal Postgres messages
    activeOwnerProfile = mockOwnerAuth();
    storesQueryResult = {
      data: null,
      error: { message: 'permission denied for relation public.stores', code: '42501' },
    };
    const dbErrRes = await createStaffMemberAction({
      fullName: 'DB Error Hire',
      cashierCode: 'C05',
    });
    expect(dbErrRes.success).toBe(false);
    expect(dbErrRes.error).toMatch(/unable to verify store configuration/i);
    expect(dbErrRes.error).not.toContain('permission denied');
    expect(dbErrRes.error).not.toContain('public.stores');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('4. Owner can edit employee details and deactivate/reactivate employees', async () => {
    const ownerProfile = mockOwnerAuth();
    const updateSingleMock = vi.fn().mockResolvedValue({
      data: {
        id: EMP_1_ID,
        full_name: 'Priya S.',
        email: null,
        phone: '9876543210',
        store_id: STORE_2_ID,
        cashier_code: 'C09',
        is_active: true,
        created_at: '2026-11-28T10:00:00Z',
        updated_at: '2026-11-28T11:00:00Z',
      },
      error: null,
    });
    const updateSelectMock = vi.fn().mockReturnValue({ single: updateSingleMock });
    const updateEqMock = vi.fn().mockReturnValue({ select: updateSelectMock });
    const updateMock = vi.fn().mockReturnValue({ eq: updateEqMock });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: { id: STORE_2_ID }, error: null }),
            }),
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockImplementation((cols: string) => {
            if (cols === 'id') {
              return {
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({ data: { id: EMP_1_ID }, error: null }),
                }),
              };
            }
            if (cols.includes('is_active')) {
              return {
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: { id: EMP_1_ID, full_name: 'Priya S.', is_active: true },
                    error: null,
                  }),
                }),
              };
            }
            return {
              eq: vi.fn().mockReturnValue({
                neq: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            };
          }),
          update: updateMock,
        };
      }
      return {};
    });

    const editRes = await updateStaffMemberAction(EMP_1_ID, {
      fullName: 'Priya S.',
      email: '',
      phone: '9876543210',
      storeId: STORE_2_ID,
      cashierCode: 'C09',
    });
    expect(editRes.success).toBe(true);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        full_name: 'Priya S.',
        email: null,
        phone: '9876543210',
        store_id: STORE_2_ID,
        cashier_code: 'C09',
      })
    );

    mockOwnerAuth();
    const deactRes = await setStaffMemberActiveAction(EMP_1_ID, false);
    expect(deactRes.success).toBe(true);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ is_active: false })
    );

    mockOwnerAuth();
    const reactRes = await setStaffMemberActiveAction(EMP_1_ID, true);
    expect(reactRes.success).toBe(true);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ is_active: true })
    );
  });

  it('5. StaffManagementView renders table, empty state, validation, edit, and deactivation confirmation while keeping inactive rows visible', async () => {
    const ownerProfile = mockOwnerAuth();
    let employeesState = [
      {
        id: EMP_1_ID,
        full_name: 'Alex M.',
        email: 'alex@everytimecreamery.com',
        phone: '+91 98765 43210',
        store_id: STORE_1_ID,
        cashier_code: 'C01',
        is_active: true,
        created_at: '2026-11-28T09:00:00Z',
        updated_at: '2026-11-28T09:00:00Z',
      },
      {
        id: EMP_2_ID,
        full_name: 'Riya K.',
        email: null,
        phone: null,
        store_id: STORE_2_ID,
        cashier_code: 'C02',
        is_active: false,
        created_at: '2026-11-27T09:00:00Z',
        updated_at: '2026-11-28T08:00:00Z',
      },
    ];

    const storesList = [
      { id: STORE_1_ID, name: 'Everytime Creamery' },
      { id: STORE_2_ID, name: 'South Station Shop' },
    ];

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockImplementation((cols: string) => {
            if (cols === 'id') {
              return {
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({ data: { id: STORE_1_ID }, error: null }),
                }),
              };
            }
            return {
              order: vi.fn().mockResolvedValue({ data: storesList, error: null }),
            };
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockImplementation((cols: string) => {
            if (cols.includes('created_at')) {
              return {
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({ data: employeesState[0], error: null }),
                }),
                order: vi.fn().mockReturnValue({
                  order: vi.fn().mockResolvedValue({ data: employeesState, error: null }),
                }),
              };
            }
            return {
              eq: vi.fn().mockResolvedValue({ data: [], error: null }),
            };
          }),
          update: vi.fn().mockImplementation((patch: any) => ({
            eq: vi.fn().mockImplementation((_col: string, id: string) => {
              employeesState = employeesState.map((e) =>
                e.id === id ? { ...e, ...patch } : e
              );
              return {
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue({
                    data: employeesState.find((e) => e.id === id),
                    error: null,
                  }),
                }),
              };
            }),
          })),
        };
      }
      return {};
    });

    render(<StaffManagementView />);

    await waitFor(() => {
      expect(screen.getByText('Alex M.')).toBeInTheDocument();
    });

    // Both active and inactive employees remain visible in the table
    expect(screen.getByText('Riya K.')).toBeInTheDocument();
    expect(screen.getByText('alex@everytimecreamery.com')).toBeInTheDocument();
    expect(screen.getByText('+91 98765 43210')).toBeInTheDocument();
    expect(screen.getByText('C01')).toBeInTheDocument();
    expect(screen.getByText('C02')).toBeInTheDocument();
    expect(screen.getByText('Everytime Creamery')).toBeInTheDocument();
    expect(screen.getByText('South Station Shop')).toBeInTheDocument();
    expect(screen.getByText('1 active · 2 total employees')).toBeInTheDocument();

    // No invitation tabs or auth/password fields exist
    expect(screen.queryByText(/Staff Invitations/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Send Invite/i)).not.toBeInTheDocument();

    // Add Employee modal omits Assigned Store and "No stores available" and shows the 5 expected fields
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/i }));
    const dialog = screen.getByRole('dialog', { name: /Add Employee/i });
    expect(within(dialog).queryByLabelText(/Assigned Store/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Assigned Store/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/No stores available/i)).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Full Name/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Unique Cashier Code/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Initial POS PIN/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Employee Email/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Contact Number/i)).toBeInTheDocument();

    // Form validation when submitting empty Add Employee form
    fireEvent.click(within(dialog).getByRole('button', { name: /^Add Employee$/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/Full name is required/i);
    fireEvent.click(within(dialog).getByRole('button', { name: /Close employee dialog/i }));

    // Deactivate requires confirmation dialog first
    fireEvent.click(screen.getByRole('button', { name: /Deactivate Alex M\./i }));
    const confirmDialog = screen.getByRole('dialog', { name: /Deactivate Alex M\./i });
    expect(confirmDialog).toBeInTheDocument();

    mockOwnerAuth();
    mockOwnerAuth();
    fireEvent.click(within(confirmDialog).getByRole('button', { name: /Confirm Deactivate/i }));

    await waitFor(() => {
      expect(screen.getByText(/Alex M\. has been marked Inactive/i)).toBeInTheDocument();
    });

    // Alex M. remains visible in list, now with Inactive status and Activate button
    expect(screen.getByText('Alex M.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Activate Alex M\./i })).toBeInTheDocument();

    // Verify client & action source files never reference service_role key or Supabase Auth admin APIs
    const staffViewSrc = fs.readFileSync(
      path.join(process.cwd(), 'components/owner/StaffManagementView.tsx'),
      'utf-8'
    );
    const staffActionsSrc = fs.readFileSync(
      path.join(process.cwd(), 'app/actions/staff.ts'),
      'utf-8'
    );
    expect(staffViewSrc).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
    expect(staffViewSrc).not.toContain('createServerAdminClient');
    expect(staffActionsSrc).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
    expect(staffActionsSrc).not.toContain('createServerAdminClient');
    expect(staffActionsSrc).not.toContain('inviteUserByEmail');
  });

  it('6. StaffManagementView renders clear empty state when there are no employees', async () => {
    const ownerProfile = mockOwnerAuth();

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockReturnValue({
            order: vi.fn().mockResolvedValue({
              data: [{ id: STORE_1_ID, name: 'Everytime Creamery' }],
              error: null,
            }),
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({ data: [], error: null }),
            }),
          }),
        };
      }
      return {};
    });

    render(<StaffManagementView />);

    await waitFor(() => {
      expect(screen.getByText(/No employees added yet/i)).toBeInTheDocument();
    });
  });

  it('7. Existing deactivated-profile RBAC, middleware, and loginStaffAction protections remain intact', async () => {
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: 'staff-deactivated' } },
      error: null,
    });
    mockFrom.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: 'staff-deactivated',
              store_id: STORE_1_ID,
              role: 'staff',
              full_name: 'Former Staff',
              is_active: false,
            },
            error: null,
          }),
        }),
      }),
    });
    await expect(requireStaff()).rejects.toThrow(/deactivated/i);

    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: 'owner-deactivated' } },
      error: null,
    });
    mockFrom.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'owner-deactivated', role: 'owner', is_active: false },
            error: null,
          }),
        }),
      }),
    });
    await expect(requireOwner()).rejects.toThrow(/deactivated/i);

    mockMiddlewareGetUser.mockResolvedValueOnce({ data: { user: { id: 'staff-deactivated' } } });
    mockMiddlewareProfileMaybeSingle.mockResolvedValueOnce({
      data: { role: 'staff', is_active: false },
    });
    const mwRes = await updateSession(new NextRequest('http://localhost:3000/staff'));
    expect(mwRes.status).toBe(307);
    expect(mwRes.headers.get('location')).toBe('http://localhost:3000/owner/login?error=deactivated');

    mockSignInWithPassword.mockResolvedValueOnce({
      data: { user: { id: 'staff-deactivated', email: 'former@everytimecreamery.com' } },
      error: null,
    });
    mockFrom.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'staff-deactivated', role: 'staff', is_active: false },
            error: null,
          }),
        }),
      }),
    });
    const loginForm = new FormData();
    loginForm.append('email', 'former@everytimecreamery.com');
    loginForm.append('password', 'ValidPass123!');
    const loginRes = await loginStaffAction(null, loginForm);
    expect(loginRes.success).toBe(false);
    expect(loginRes.error).toMatch(/deactivated/i);
    expect(mockSignOut).toHaveBeenCalled();
  });

  it('8. Initial POS PIN is securely hashed via scrypt during employee creation and never exposed', async () => {
    const ownerProfile = mockOwnerAuth();
    const insertSingleMock = vi.fn().mockResolvedValue({
      data: {
        id: EMP_1_ID,
        full_name: 'Aarav Patel',
        email: null,
        phone: null,
        store_id: STORE_1_ID,
        cashier_code: 'C07',
        is_active: true,
        pin_updated_at: null,
        last_login_at: null,
        created_at: '2026-11-30T10:00:00Z',
        updated_at: '2026-11-30T10:00:00Z',
      },
      error: null,
    });
    const insertMock = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({ single: insertSingleMock }),
    });
    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        staff_member_id: EMP_1_ID,
        pin_updated_at: '2026-11-30T10:00:01Z',
      },
      error: null,
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue({ data: [{ id: STORE_1_ID }], error: null }),
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue({ data: [], error: null }),
          }),
          insert: insertMock,
        };
      }
      return {};
    });

    const res = await createStaffMemberAction({
      fullName: 'Aarav Patel',
      cashierCode: 'c07',
      pin: '4829',
    });

    expect(res.success).toBe(true);
    expect(res.data?.store_id).toBe(STORE_1_ID);
    expect(res.data?.has_pin).toBe(true);

    expect(mockRpc).toHaveBeenCalledWith(
      'set_staff_member_pin',
      expect.objectContaining({
        p_staff_member_id: EMP_1_ID,
        p_pin_hash: expect.stringMatching(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/),
      })
    );

    const passedHash = mockRpc.mock.calls[0][1].p_pin_hash as string;
    expect(passedHash).not.toContain('4829');
    expect(verifyPin('4829', passedHash)).toBe(true);
    expect(verifyPin('1111', passedHash)).toBe(false);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('4829');
    expect(serialized).not.toContain('scrypt$');
    expect(serialized).not.toContain('pin_hash');
  });

  it('9. Add Employee modal creates an employee without store selection and displays the server-assigned store', async () => {
    const ownerProfile = mockOwnerAuth();
    let employeesState: any[] = [];
    const insertMock = vi.fn().mockImplementation((row: any) => {
      const created = {
        id: EMP_1_ID,
        ...row,
        pin_updated_at: null,
        last_login_at: null,
        created_at: '2026-11-30T10:00:00Z',
        updated_at: '2026-11-30T10:00:00Z',
      };
      employeesState = [created];
      return {
        select: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({ data: created, error: null }),
        }),
      };
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockImplementation((cols: string) => {
            if (cols === 'id') {
              return {
                limit: vi.fn().mockResolvedValue({
                  data: [{ id: STORE_1_ID }],
                  error: null,
                }),
              };
            }
            return {
              order: vi.fn().mockResolvedValue({
                data: [{ id: STORE_1_ID, name: 'Everytime Creamery' }],
                error: null,
              }),
            };
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockImplementation((cols: string) => {
            if (cols.includes('created_at')) {
              return {
                order: vi.fn().mockReturnValue({
                  order: vi.fn().mockResolvedValue({ data: employeesState, error: null }),
                }),
              };
            }
            return {
              eq: vi.fn().mockResolvedValue({ data: [], error: null }),
            };
          }),
          insert: insertMock,
        };
      }
      return {};
    });

    render(<StaffManagementView />);

    await waitFor(() => {
      expect(screen.getByText(/No employees added yet/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole('button', { name: /Add Employee/i })[0]);
    const dialog = screen.getByRole('dialog', { name: /Add Employee/i });

    expect(within(dialog).queryByLabelText(/Assigned Store/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/No stores available/i)).not.toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/Full Name/i), {
      target: { value: 'Meera Nair' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Unique Cashier Code/i), {
      target: { value: 'c10' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Employee Email/i), {
      target: { value: 'meera@everytimecreamery.com' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Contact Number/i), {
      target: { value: '+91 98765 11111' },
    });

    // Auth for createStaffMemberAction and subsequent reload listStaffManagementDataAction
    mockOwnerAuth();
    mockOwnerAuth();

    fireEvent.click(within(dialog).getByRole('button', { name: /^Add Employee$/i }));

    await waitFor(() => {
      expect(screen.getByText(/Added employee Meera Nair \(C10\)/i)).toBeInTheDocument();
    });

    expect(insertMock).toHaveBeenCalledWith({
      full_name: 'Meera Nair',
      email: 'meera@everytimecreamery.com',
      phone: '+91 98765 11111',
      store_id: STORE_1_ID,
      cashier_code: 'C10',
      is_active: true,
    });
    expect(screen.getByText('Meera Nair')).toBeInTheDocument();
    expect(screen.getByText('Everytime Creamery')).toBeInTheDocument();
  });

  it('10. Add Employee modal does not show "No stores available" when store list is empty and surfaces server-side error', async () => {
    const ownerProfile = mockOwnerAuth();

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockImplementation((cols: string) => {
            if (cols === 'id') {
              return {
                limit: vi.fn().mockResolvedValue({ data: [], error: null }),
              };
            }
            return {
              order: vi.fn().mockResolvedValue({ data: [], error: null }),
            };
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({ data: [], error: null }),
            }),
          }),
        };
      }
      return {};
    });

    render(<StaffManagementView />);

    await waitFor(() => {
      expect(screen.getByText(/No employees added yet/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole('button', { name: /Add Employee/i })[0]);
    const dialog = screen.getByRole('dialog', { name: /Add Employee/i });

    expect(within(dialog).queryByText(/No stores available/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Assigned Store/i)).not.toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/Full Name/i), {
      target: { value: 'Kiran Rao' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Unique Cashier Code/i), {
      target: { value: 'C11' },
    });

    mockOwnerAuth();
    fireEvent.click(within(dialog).getByRole('button', { name: /^Add Employee$/i }));

    await waitFor(() => {
      expect(within(dialog).getByRole('alert')).toHaveTextContent(/No eligible store/i);
    });
    expect(within(dialog).getByRole('alert')).not.toHaveTextContent(
      /Please select an assigned store/i
    );
  });

  it('11. Cashier-code uniqueness query failure logs diagnostics only in development, never leaks secrets/PINs, and preserves safe user error', async () => {
    const ownerProfile = mockOwnerAuth();
    const insertMock = vi.fn();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let uniquenessQueryResult: { data: any; error: any } = {
      data: null,
      error: {
        code: 'PGRST205',
        message: "Could not find the table 'public.staff_members' in the schema cache",
        details: null,
        hint: "Perhaps you meant the table 'public.profiles'",
      },
    };

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue({ data: [{ id: STORE_1_ID }], error: null }),
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue(uniquenessQueryResult),
          }),
          insert: insertMock,
        };
      }
      return {};
    });

    try {
      // Development mode: logs structured Supabase diagnostic metadata without PIN/hash/secrets
      vi.stubEnv('NODE_ENV', 'development');
      const devRes = await createStaffMemberAction({
        fullName: 'Dev Diag Cashier',
        cashierCode: 'C02',
        pin: '9371',
      });

      expect(devRes.success).toBe(false);
      expect(devRes.error).toBe(
        'Unable to verify cashier code uniqueness. Please try again.'
      );
      expect(insertMock).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[staff-actions:checkDuplicateCashierCode] Supabase error',
        expect.objectContaining({
          code: 'PGRST205',
          message: "Could not find the table 'public.staff_members' in the schema cache",
          details: null,
          hint: "Perhaps you meant the table 'public.profiles'",
        })
      );
      const loggedPayload = JSON.stringify(consoleErrorSpy.mock.calls[0]);
      expect(loggedPayload).not.toContain('9371');
      expect(loggedPayload).not.toContain('scrypt$');

      // Production mode: preserves same safe user-facing message and suppresses diagnostic logging
      consoleErrorSpy.mockClear();
      vi.stubEnv('NODE_ENV', 'production');
      mockOwnerAuth();
      uniquenessQueryResult = {
        data: null,
        error: {
          code: '42501',
          message: 'permission denied for table staff_members',
          details: null,
          hint: 'Grant the required privileges to the current role',
        },
      };

      const prodRes = await createStaffMemberAction({
        fullName: 'Prod Safe Cashier',
        cashierCode: 'C02',
        pin: '9371',
      });

      expect(prodRes.success).toBe(false);
      expect(prodRes.error).toBe(
        'Unable to verify cashier code uniqueness. Please try again.'
      );
      expect(prodRes.error).not.toContain('42501');
      expect(prodRes.error).not.toContain('permission denied');
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      consoleErrorSpy.mockRestore();
    }
  });

  it('12. Cashier-code uniqueness check succeeds for unique code C02 and rejects existing C02 via authenticated owner client', async () => {
    const ownerProfile = mockOwnerAuth();
    const selectSpy = vi.fn();
    const eqSpy = vi.fn();
    const insertSingleMock = vi.fn().mockResolvedValue({
      data: {
        id: EMP_2_ID,
        full_name: 'Rohan Verma',
        email: null,
        phone: null,
        store_id: STORE_1_ID,
        cashier_code: 'C02',
        is_active: true,
        pin_updated_at: null,
        last_login_at: null,
        created_at: '2026-11-30T12:00:00Z',
        updated_at: '2026-11-30T12:00:00Z',
      },
      error: null,
    });
    const insertMock = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({ single: insertSingleMock }),
    });

    let existingRows: Array<{ id: string; cashier_code: string }> = [];

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: ownerProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'stores') {
        return {
          select: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue({ data: [{ id: STORE_1_ID }], error: null }),
          }),
        };
      }
      if (table === 'staff_members') {
        return {
          select: selectSpy.mockImplementation(() => ({
            eq: eqSpy.mockImplementation(async () => ({
              data: existingRows,
              error: null,
            })),
          })),
          insert: insertMock,
        };
      }
      return {};
    });

    // Unique cashier code C02 succeeds
    const createdRes = await createStaffMemberAction({
      fullName: 'Rohan Verma',
      cashierCode: 'c02',
    });

    expect(createdRes.success).toBe(true);
    expect(createdRes.data?.cashier_code).toBe('C02');
    expect(selectSpy).toHaveBeenCalledWith('id, cashier_code');
    expect(eqSpy).toHaveBeenCalledWith('cashier_code', 'C02');
    expect(insertMock).toHaveBeenCalledTimes(1);

    // Subsequent duplicate attempt for C02 fails cleanly without inserting
    mockOwnerAuth();
    existingRows = [{ id: EMP_2_ID, cashier_code: 'C02' }];
    const duplicateRes = await createStaffMemberAction({
      fullName: 'Another Cashier',
      cashierCode: 'C02',
    });

    expect(duplicateRes.success).toBe(false);
    expect(duplicateRes.error).toBe(
      'Cashier code "C02" is already assigned to another employee.'
    );
    expect(insertMock).toHaveBeenCalledTimes(1);
  });
});
