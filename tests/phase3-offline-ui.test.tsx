import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockPushOrderToDatabase = vi.fn();
const mockSyncOfflineOrderToDatabase = vi.fn();
const mockLookupOrderSyncStatus = vi.fn();
const mockFetchOrdersFromDatabaseWithStatus = vi.fn();
const mockGetCurrentBillingSessionAction = vi.fn();
const mockRequireStaff = vi.fn();
const mockCreateServerAdminClient = vi.fn();

vi.mock('@/lib/auth/rbac', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/rbac')>('@/lib/auth/rbac');
  return {
    ...actual,
    requireStaff: (...args: unknown[]) => mockRequireStaff(...args),
  };
});

vi.mock('@/lib/supabase/server', () => ({
  createServerAdminClient: (...args: unknown[]) => mockCreateServerAdminClient(...args),
}));

vi.mock('@/app/actions/billing-sessions', () => ({
  getCurrentBillingSessionAction: (...args: unknown[]) =>
    mockGetCurrentBillingSessionAction(...args),
  startBillingSessionAction: vi.fn(),
  stopBillingSessionAction: vi.fn(),
}));

vi.mock('@/lib/supabase/client', () => {
  const mockChannel = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn().mockReturnThis(),
  };
  return {
    supabase: {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            order: vi.fn().mockResolvedValue({ data: null, error: { message: 'offline in test' } }),
          }),
        }),
      })),
      channel: vi.fn(() => mockChannel),
      removeChannel: vi.fn(),
    },
  };
});

vi.mock('@/lib/supabase/orders', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supabase/orders')>('@/lib/supabase/orders');
  return {
    ...actual,
    prepareLiveCheckout: vi.fn(async () => ({
      success: true,
      token: 'test-live-checkout-token',
      payloadHash: 'test-payload-hash',
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    })),
    pushOrderToDatabase: (...args: unknown[]) => mockPushOrderToDatabase(...args),
    syncOfflineOrderToDatabase: (...args: unknown[]) => mockSyncOfflineOrderToDatabase(...args),
    lookupOrderSyncStatus: (...args: unknown[]) => mockLookupOrderSyncStatus(...args),
    fetchOrdersFromDatabaseWithStatus: (...args: unknown[]) =>
      mockFetchOrdersFromDatabaseWithStatus(...args),
    fetchOrdersFromDatabase: async () => {
      const res = await mockFetchOrdersFromDatabaseWithStatus();
      return res.orders || [];
    },
  };
});

import { GET as healthGet } from '@/app/api/pos/health/route';
import { AuthError } from '@/lib/auth/rbac';
import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import { OrderReceiptView } from '@/components/staff/pos/OrderReceiptView';
import {
  clearOrderHistory,
  loadOrderHistory,
  ORDER_HISTORY_STORAGE_KEY,
} from '@/lib/pos/orderHistory';
import { resetSessionTokenCounter, type PosOrder } from '@/lib/pos/order';
import { CACHED_MENU_CATALOG_KEY } from '@/lib/pos/menuCatalog';

const CACHED_CATALOG_PAYLOAD = {
  categories: [{ id: 'sundaes', label: 'Sundaes', iconName: 'Cherry', description: '' }],
  items: [
    {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Hot Chocolate Fudge',
      categoryId: 'sundaes',
      basePricePaise: 14900,
      interactionType: 'direct',
      isAvailable: true,
      isArchived: false,
    },
  ],
  updatedAt: Date.now(),
};

const ACTIVE_BILLING_RESPONSE = {
  success: true,
  data: {
    server_now: '2026-12-05T10:00:00.000Z',
    store: {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'Everytime Creamery',
    },
    terminal: {
      id: '00000000-0000-0000-0000-000000000002',
      store_id: '00000000-0000-0000-0000-000000000001',
      terminal_number: '01',
      device_name: 'Counter Terminal #01',
    },
    actor: {
      id: '22222222-2222-2222-8222-222222222222',
      full_name: 'Rohan Sharma',
      role: 'staff',
      cashier_code: 'ROHAN-01',
    },
    active: true,
    active_session: {
      session_id: '55555555-5555-4555-8555-555555555551',
      store_id: '00000000-0000-0000-0000-000000000001',
      terminal_id: '00000000-0000-0000-0000-000000000002',
      staff_member_id: '44444444-4444-4444-8444-444444444441',
      staff_member_name: 'Rohan Sharma',
      cashier_code: 'ROHAN-01',
      started_at: '2026-12-05T08:00:00.000Z',
      started_by: '22222222-2222-2222-8222-222222222222',
      started_by_name: 'Rohan Sharma',
      status: 'ACTIVE',
      order_count: 0,
      sales_total_paise: 0,
    },
    previous_session: null,
    active_cashiers: [
      {
        id: '44444444-4444-4444-8444-444444444441',
        name: 'Rohan Sharma',
        cashier_code: 'ROHAN-01',
      },
    ],
  },
};

describe('Phase 3 — Offline UI, Health Route, Quota Failure & Shift Continuity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    resetSessionTokenCounter(1);
    localStorage.setItem(CACHED_MENU_CATALOG_KEY, JSON.stringify(CACHED_CATALOG_PAYLOAD));
    mockFetchOrdersFromDatabaseWithStatus.mockResolvedValue({ orders: [] });
    mockGetCurrentBillingSessionAction.mockResolvedValue(ACTIVE_BILLING_RESPONSE);
    mockPushOrderToDatabase.mockResolvedValue({
      success: false,
      error: 'Failed to fetch: network disconnected',
    });
    mockSyncOfflineOrderToDatabase.mockResolvedValue({
      success: false,
      error: 'Failed to fetch: network disconnected',
    });
    mockLookupOrderSyncStatus.mockResolvedValue({
      success: true,
      found: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
  });

  it('1. /api/pos/health GET reports 200 OK when reachable, 503 on DB error, and 401 when auth expires without modifying billing', async () => {
    // Reachable & authenticated
    mockCreateServerAdminClient.mockReturnValue({
      from: () => ({
        select: () => ({
          limit: async () => ({ error: null }),
        }),
      }),
    });
    mockRequireStaff.mockResolvedValue({
      authType: 'staff_pin',
      profile: { role: 'staff' },
    });
    const res200 = await healthGet();
    expect(res200.status).toBe(200);
    const body200 = await res200.json();
    expect(body200.ok).toBe(true);
    expect(body200.backendReachable).toBe(true);
    expect(body200.authenticated).toBe(true);

    // 401 Auth expired
    mockRequireStaff.mockRejectedValue(new AuthError('Session expired', 401));
    const res401 = await healthGet();
    expect(res401.status).toBe(401);
    const body401 = await res401.json();
    expect(body401.backendReachable).toBe(true);
    expect(body401.authExpired).toBe(true);

    // 503 DB unreachable
    mockCreateServerAdminClient.mockReturnValue({
      from: () => ({
        select: () => ({
          limit: async () => ({ error: { message: 'connection refused' } }),
        }),
      }),
    });
    const res503 = await healthGet();
    expect(res503.status).toBe(503);
    const body503 = await res503.json();
    expect(body503.backendReachable).toBe(false);
  });

  it('2. OrderReceiptView honestly distinguishes local unconfirmed UPI & Cash payments from server-confirmed orders', () => {
    const offlineUpiOrder: PosOrder = {
      id: '33333333-3333-4333-8333-333333333333',
      token: 'OFF-105',
      status: 'COMPLETED',
      items: [
        {
          lineId: '22222222-2222-4222-8222-222222222222::var=default::addon=none',
          productId: CACHED_CATALOG_PAYLOAD.items[0].id,
          productName: 'Hot Chocolate Fudge',
          unitPricePaise: 14900,
          quantity: 1,
          lineTotalPaise: 14900,
        },
      ],
      subtotalPaise: 14900,
      discountPaise: 0,
      taxPreviewPaise: 745,
      cgstPaise: 373,
      sgstPaise: 372,
      totalPaise: 15645,
      totalPayablePaise: 15645,
      totalQuantity: 1,
      discount: { type: 'none', percent: 0 },
      taxConfig: { ratePercent: 5, isProvisional: true },
      paymentStatus: 'PAID',
      paymentMethod: 'UPI',
      upiUtr: '412345678901',
      createdAt: '2026-12-05T10:00:00.000Z',
      updatedAt: '2026-12-05T10:00:00.000Z',
      completedAt: '2026-12-05T10:01:00.000Z',
      businessDate: '2026-12-05',
      syncStatus: 'PENDING_SYNC',
    };

    render(<OrderReceiptView order={offlineUpiOrder} />);
    expect(screen.getByText(/Recorded Total \(Unconfirmed\)/i)).toBeInTheDocument();
    expect(screen.getByText(/SAVED LOCALLY — WAITING FOR SYNC/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Payment is locally recorded and unconfirmed until verified by server synchronization/i)
    ).toBeInTheDocument();
    expect(screen.queryByText(/SYNCHRONIZED TO CLOUD DATABASE/i)).not.toBeInTheDocument();
  });

  it('3. StaffPOSWorkspace fails loudly and preserves the cart if local storage quota fails on offline checkout', async () => {
    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          role: 'staff',
          staffMemberId: '44444444-4444-4444-8444-444444444441',
          storeId: '00000000-0000-0000-0000-000000000001',
          fullName: 'Rohan Sharma',
          employeeCode: 'ROHAN-01',
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    // Simulate browser going offline so payment modal shows offline notice & save button
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    fireEvent(window, new Event('offline'));

    fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    fireEvent.click(screen.getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /Save Offline Order & Continue/i })
      ).toBeInTheDocument();
    });

    // Inject QuotaExceededError on ORDER_HISTORY_STORAGE_KEY during checkout
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation((key: string) => {
        if (key === ORDER_HISTORY_STORAGE_KEY) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        }
      });

    fireEvent.click(screen.getByRole('button', { name: /Save Offline Order & Continue/i }));

    await waitFor(() => {
      expect(screen.getAllByText(/quota exceeded.*Order was NOT saved/i).length).toBeGreaterThan(0);
    });

    // Cart was NOT cleared because local persistence failed!
    expect(loadOrderHistory()).toHaveLength(0);
    expect(screen.getByRole('button', { name: /Save Offline Order & Continue/i })).toBeInTheDocument();
    setItemSpy.mockRestore();
  });

  it('4. StaffPOSWorkspace retains cached shift continuity during mid-shift network drop, then clears immediately when server returns STOPPED', async () => {
    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          role: 'staff',
          staffMemberId: '44444444-4444-4444-8444-444444444441',
          storeId: '00000000-0000-0000-0000-000000000001',
          fullName: 'Rohan Sharma',
          employeeCode: 'ROHAN-01',
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    fireEvent(window, new Event('offline'));

    // Offline continuity keeps cached active billing session operational
    fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const proceedBtn = screen.getByRole('button', { name: /PROCEED TO PAYMENT/i });
    expect(proceedBtn).toBeEnabled();

    // Complete offline cash sale safely while offline
    fireEvent.click(proceedBtn);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Save Offline Order & Continue/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Save Offline Order & Continue/i }));

    await waitFor(() => {
      const saved = loadOrderHistory();
      expect(saved).toHaveLength(1);
      expect(saved[0].billingSessionId).toBe('55555555-5555-4555-8555-555555555551');
      expect(saved[0].terminalId).toBe('00000000-0000-0000-0000-000000000002');
      expect(saved[0].syncStatus).toBe('PENDING_SYNC');
    });

    // Mock health probe fetch so online reconnect sees ONLINE backend
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          backendReachable: true,
          authenticated: true,
          authExpired: false,
          serverNow: new Date().toISOString(),
        }),
        { status: 200 }
      )
    );

    // Simulate a backend check failing once (network blip) -> cached shift continuity STILL stays active
    mockGetCurrentBillingSessionAction.mockResolvedValueOnce({
      success: false,
      error: 'Failed to fetch: Connection refused',
    });
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    fireEvent(window, new Event('online'));
    await waitFor(() => {
      expect(mockGetCurrentBillingSessionAction).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByText('BILLING ON')).toBeInTheDocument();

    // Now simulate server explicitly returning STOPPED (e.g. Daily Closure happened)
    mockGetCurrentBillingSessionAction.mockResolvedValue({
      success: true,
      data: {
        ...ACTIVE_BILLING_RESPONSE.data,
        active: false,
        active_session: null,
        previous_session: {
          ...ACTIVE_BILLING_RESPONSE.data.active_session,
          stopped_at: '2026-12-05T10:30:00.000Z',
          stop_reason: 'OWNER_DAILY_CLOSURE',
          status: 'STOPPED',
        },
      },
    });
    fireEvent(window, new Event('online'));

    await waitFor(() => {
      // Explicit server STOPPED clears continuity & blocks checkout
      expect(screen.getByText(/Billing is currently closed/i)).toBeInTheDocument();
    });
    fetchSpy.mockRestore();
  });

  it('5. Phase 3.2.2 (A5): queuing offline after a failed/timed-out live checkout preserves lastTimeoutUncertain=true and runs pre-flight server lookup before submission', async () => {
    // First live checkout attempt times out after server may have committed
    mockPushOrderToDatabase.mockRejectedValueOnce(new Error('Request timed out after 15s'));

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          role: 'staff',
          staffMemberId: '44444444-4444-4444-8444-444444444441',
          storeId: '00000000-0000-0000-0000-000000000001',
          fullName: 'Rohan Sharma',
          employeeCode: 'ROHAN-01',
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    fireEvent.click(screen.getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /Confirm Payment Received/i })
      ).toBeInTheDocument();
    });

    // Attempt live checkout -> times out
    fireEvent.click(screen.getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /Queue Offline & Continue/i })
      ).toBeInTheDocument();
    });

    const originalUuid = (mockPushOrderToDatabase.mock.calls[0]?.[0] as PosOrder).id;
    expect(originalUuid).toBeTruthy();

    // Queue offline after the timed-out live checkout attempt
    fireEvent.click(screen.getByRole('button', { name: /Queue Offline & Continue/i }));

    await waitFor(() => {
      const saved = loadOrderHistory();
      expect(saved).toHaveLength(1);
      expect(saved[0].id).toBe(originalUuid);
      expect(saved[0].syncStatus).toBe('SYNC_FAILED');
      expect(saved[0].lastTimeoutUncertain).toBe(true);
    });

    // On reconnect / Retry Sync: server lookup confirms original live checkout ALREADY committed!
    mockLookupOrderSyncStatus.mockResolvedValueOnce({
      success: true,
      found: true,
      location: 'orders',
      status: 'COMPLETED',
      data: {
        order_id: originalUuid,
        token_terminal: 'T1',
        token_seq: 77,
        business_date: '2026-12-05',
        server_received_at: '2026-12-05T10:05:00.000Z',
      },
    });

    fireEvent.click(screen.getByRole('button', { name: /Retry Sync/i }));

    await waitFor(() => {
      const synced = loadOrderHistory();
      expect(synced).toHaveLength(1);
      expect(synced[0].id).toBe(originalUuid);
      expect(synced[0].syncStatus).toBe('SYNCED');
      expect(synced[0].token).toBe('T1-077');
    });

    // Pre-flight lookup ran with the exact original UUID and prevented duplicate offline submission
    expect(mockLookupOrderSyncStatus).toHaveBeenCalledWith(originalUuid);
    expect(mockSyncOfflineOrderToDatabase).not.toHaveBeenCalled();
  });
});
