import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const mockPushOrderToDatabase = vi.fn();
const mockSyncOfflineOrderToDatabase = vi.fn();
const mockRecoverManualReviewOrderInDatabase = vi.fn();
const mockLookupOrderSyncStatus = vi.fn();
const mockFetchOrdersFromDatabaseWithStatus = vi.fn();
const mockGetCurrentBillingSessionAction = vi.fn();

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
            order: vi.fn().mockResolvedValue({
              data: null,
              error: { message: 'offline in test' },
            }),
          }),
        }),
      })),
      channel: vi.fn(() => mockChannel),
      removeChannel: vi.fn(),
    },
  };
});

vi.mock('@/lib/supabase/orders', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supabase/orders')>(
    '@/lib/supabase/orders'
  );
  return {
    ...actual,
    prepareLiveCheckout: vi.fn(async () => ({
      success: true,
      token: 'test-live-checkout-token',
      payloadHash: 'test-payload-hash',
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    })),
    pushOrderToDatabase: (...args: unknown[]) =>
      mockPushOrderToDatabase(...args),
    syncOfflineOrderToDatabase: (...args: unknown[]) =>
      mockSyncOfflineOrderToDatabase(...args),
    recoverManualReviewOrderInDatabase: (...args: unknown[]) =>
      mockRecoverManualReviewOrderInDatabase(...args),
    lookupOrderSyncStatus: (...args: unknown[]) =>
      mockLookupOrderSyncStatus(...args),
    fetchOrdersFromDatabaseWithStatus: (...args: unknown[]) =>
      mockFetchOrdersFromDatabaseWithStatus(...args),
    fetchOrdersFromDatabase: async () => {
      const res = await mockFetchOrdersFromDatabaseWithStatus();
      return res.orders || [];
    },
  };
});

import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import {
  addOrderToHistory,
  clearOrderHistory,
  loadOrderHistory,
} from '@/lib/pos/orderHistory';
import {
  buildOfflineTransactionRecord,
  saveOfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import { resetSessionTokenCounter, type PosOrder } from '@/lib/pos/order';
import { CACHED_MENU_CATALOG_KEY } from '@/lib/pos/menuCatalog';

const STORE_ID = '00000000-0000-4000-8000-000000000001';
const TERMINAL_ID = '00000000-0000-4000-8000-000000000002';
const BILLING_SESSION_ID = '55555555-5555-4555-8555-555555555551';
const STAFF_A_ID = '44444444-4444-4444-8444-444444444441';
const STAFF_B_ID = '44444444-4444-4444-8444-444444444442';
const SUPABASE_STAFF_A_UID = '77777777-7777-4777-8777-777777777701';
const SUPABASE_STAFF_B_UID = '77777777-7777-4777-8777-777777777702';
const OWNER_USER_ID = '99999999-9999-4999-8999-999999999901';
const ORDER_UUID = '11111111-1111-4111-8111-111111111201';

function createUiInMemoryIDBFactory() {
  const databases = new Map<
    string,
    {
      version: number;
      stores: Map<
        string,
        { keyPath: string; rows: Map<string, unknown>; indexes: Set<string> }
      >;
    }
  >();

  const makeReq = <T = unknown>() => ({
    result: undefined as T,
    error: null as unknown,
    onsuccess: null as ((ev: Event) => void) | null,
    onerror: null as ((ev: Event) => void) | null,
    onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
  });

  const buildStore = (meta: {
    keyPath: string;
    rows: Map<string, unknown>;
    indexes: Set<string>;
  }) => ({
    keyPath: meta.keyPath,
    indexNames: { contains: (n: string) => meta.indexes.has(n) },
    createIndex: (n: string) => {
      meta.indexes.add(n);
      return {};
    },
    put: (v: Record<string, unknown>) => {
      const req = makeReq();
      queueMicrotask(() => {
        const key = String(v[meta.keyPath]);
        meta.rows.set(key, structuredClone(v));
        req.result = key;
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    get: (k: string) => {
      const req = makeReq();
      queueMicrotask(() => {
        const val = meta.rows.get(String(k));
        req.result = val === undefined ? undefined : structuredClone(val);
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    getAll: () => {
      const req = makeReq<unknown[]>();
      queueMicrotask(() => {
        req.result = Array.from(meta.rows.values()).map((v) =>
          structuredClone(v)
        );
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    delete: (k: string) => {
      const req = makeReq();
      queueMicrotask(() => {
        meta.rows.delete(String(k));
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    clear: () => {
      const req = makeReq();
      queueMicrotask(() => {
        meta.rows.clear();
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
  });

  return {
    open: (name: string, version = 1) => {
      const req = makeReq<Record<string, unknown>>();
      queueMicrotask(() => {
        let dbMeta = databases.get(name);
        const oldVersion = dbMeta?.version ?? 0;
        if (!dbMeta) {
          dbMeta = { version, stores: new Map() };
          databases.set(name, dbMeta);
        }
        const dbProxy: Record<string, unknown> = {
          name,
          version,
          objectStoreNames: { contains: (s: string) => dbMeta!.stores.has(s) },
          createObjectStore: (s: string, opts?: { keyPath?: string }) => {
            const meta = {
              keyPath: opts?.keyPath || 'id',
              rows: new Map<string, unknown>(),
              indexes: new Set<string>(),
            };
            dbMeta!.stores.set(s, meta);
            return buildStore(meta);
          },
          transaction: (storeNames: string | string[]) => {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null as ((ev: Event) => void) | null,
              onerror: null as ((ev: Event) => void) | null,
              onabort: null as ((ev: Event) => void) | null,
              objectStore: (s: string) => {
                if (!names.includes(s)) throw new Error(`Missing ${s}`);
                return buildStore(dbMeta!.stores.get(s)!);
              },
            };
            setTimeout(() => {
              (tx.oncomplete as ((ev: Event) => void) | null)?.(
                new Event('complete')
              );
            }, 0);
            return tx;
          },
          close: () => {},
        };
        req.result = dbProxy;
        if (oldVersion < version) {
          dbMeta.version = version;
          (req as Record<string, unknown>).transaction = (
            dbProxy.transaction as (s: string[]) => unknown
          )(Array.from(dbMeta.stores.keys()));
          req.onupgradeneeded?.({
            oldVersion,
            newVersion: version,
            target: req,
          } as unknown as IDBVersionChangeEvent);
        }
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
  } as unknown as IDBFactory;
}

const ACTIVE_BILLING_RESPONSE = {
  success: true,
  data: {
    server_now: '2026-12-09T10:00:00.000Z',
    store: { id: STORE_ID, name: 'Everytime Creamery' },
    terminal: {
      id: TERMINAL_ID,
      store_id: STORE_ID,
      terminal_number: '01',
      device_name: 'Counter Terminal #01',
    },
    actor: {
      id: STAFF_A_ID,
      full_name: 'Asha',
      role: 'staff',
      cashier_code: 'ASHA-01',
    },
    active: true,
    active_session: {
      session_id: BILLING_SESSION_ID,
      store_id: STORE_ID,
      terminal_id: TERMINAL_ID,
      staff_member_id: STAFF_A_ID,
      staff_member_name: 'Asha',
      cashier_code: 'ASHA-01',
      started_at: '2026-12-09T08:00:00.000Z',
      started_by: STAFF_A_ID,
      started_by_name: 'Asha',
      status: 'ACTIVE',
      order_count: 0,
      sales_total_paise: 0,
    },
    previous_session: null,
    active_cashiers: [
      { id: STAFF_A_ID, full_name: 'Asha', cashier_code: 'ASHA-01' },
      { id: STAFF_B_ID, full_name: 'Ravi', cashier_code: 'RAVI-02' },
    ],
  },
};

function makeManualReviewOrder(overrides: Partial<PosOrder> = {}): PosOrder {
  return {
    id: ORDER_UUID,
    token: 'OFF-201',
    status: 'COMPLETED',
    items: [
      {
        lineId: 'item-1',
        productId: '22222222-2222-4222-8222-222222222222',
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
    paymentMethod: 'CASH',
    tenderedPaise: 20000,
    changePaise: 4355,
    createdAt: '2026-12-09T09:00:00.000Z',
    updatedAt: '2026-12-09T09:01:00.000Z',
    completedAt: '2026-12-09T09:01:00.000Z',
    businessDate: '2026-12-09',
    terminalId: TERMINAL_ID,
    billingSessionId: BILLING_SESSION_ID,
    staffMemberId: STAFF_A_ID,
    staffMemberName: 'Asha',
    syncStatus: 'SYNC_FAILED',
    lifecycleState: 'MANUAL_REVIEW',
    requiresCashierSwitch: true,
    syncError:
      'Pending offline order OFF-201 was created by Asha. Sign in as Asha or Store Owner to synchronize it.',
    syncErrorKind: 'validation',
    syncRequiresAuth: false,
    ...overrides,
  };
}

describe('Phase 3.2.2 Task 1.2 — UI Counters & Cashier-Aware Recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    resetSessionTokenCounter(1);
    localStorage.setItem(
      CACHED_MENU_CATALOG_KEY,
      JSON.stringify({
        categories: [
          { id: 'sundaes', label: 'Sundaes', iconName: 'Cherry', description: '' },
        ],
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
      })
    );
    mockFetchOrdersFromDatabaseWithStatus.mockResolvedValue({ orders: [] });
    mockGetCurrentBillingSessionAction.mockResolvedValue(ACTIVE_BILLING_RESPONSE);
    mockLookupOrderSyncStatus.mockResolvedValue({ success: true, found: false });
    mockRecoverManualReviewOrderInDatabase.mockResolvedValue({
      success: true,
      orderId: ORDER_UUID,
      delayedReview: true,
      reviewStatus: 'PENDING_REVIEW',
      data: {
        order_id: ORDER_UUID,
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
        business_date: '2026-12-09',
        server_received_at: '2026-12-09T10:15:00.000Z',
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('excludes MANUAL_REVIEW from Pending Sync counter (no double counting), shows Manual Attention, and blocks recovery for different cashier', async () => {
    addOrderToHistory(makeManualReviewOrder());

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          role: 'staff',
          staffMemberId: STAFF_B_ID,
          storeId: STORE_ID,
          fullName: 'Ravi',
          employeeCode: 'RAVI-02',
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    // Status bar shows Outbox Clear (NOT "1 Pending Sync") and "1 Manual Attention"
    expect(screen.getByText('Outbox Clear')).toBeInTheDocument();
    expect(screen.queryByText(/1 Pending Sync/i)).not.toBeInTheDocument();
    expect(screen.getByText(/1 Manual Attention/i)).toBeInTheDocument();

    // Open Order History as different cashier (Staff B) -> shows Manual Attention, NO Recover button
    fireEvent.click(screen.getByRole('button', { name: /1 Manual Attention/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

    await waitFor(() => {
      expect(within(historyDialog).getByText('1 Manual Attention')).toBeInTheDocument();
    });
    expect(within(historyDialog).queryByText(/1 Unsynced/i)).not.toBeInTheDocument();
    expect(
      within(historyDialog).queryByRole('button', { name: /Recover & Sync/i })
    ).not.toBeInTheDocument();
    expect(
      within(historyDialog).queryByRole('button', { name: /Retry Sync/i })
    ).not.toBeInTheDocument();
  });

  it('allows original cashier to recover a requiresCashierSwitch MANUAL_REVIEW order via server-authorized recovery into PENDING_OWNER_REVIEW', async () => {
    addOrderToHistory(makeManualReviewOrder());

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          role: 'staff',
          staffMemberId: STAFF_A_ID,
          storeId: STORE_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /1 Manual Attention/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

    await waitFor(() => {
      expect(
        within(historyDialog).getByRole('button', { name: /Recover & Sync/i })
      ).toBeInTheDocument();
    });

    fireEvent.click(
      within(historyDialog).getByRole('button', { name: /Recover & Sync/i })
    );

    await waitFor(() => {
      const stored = loadOrderHistory();
      expect(stored).toHaveLength(1);
      expect(stored[0].id).toBe(ORDER_UUID);
      expect(stored[0].syncStatus).toBe('PENDING_OWNER_REVIEW');
      expect(stored[0].lifecycleState).toBe('PENDING_OWNER_REVIEW');
    });

    expect(mockLookupOrderSyncStatus).toHaveBeenCalledWith(ORDER_UUID);
    expect(mockRecoverManualReviewOrderInDatabase).toHaveBeenCalledTimes(1);
    expect(mockSyncOfflineOrderToDatabase).not.toHaveBeenCalled();
  });

  it('allows Store Owner to recover an eligible cashier-mismatch order and hides recovery for ineligible validation errors', async () => {
    const ineligibleId = '11111111-1111-4111-8111-111111111202';
    addOrderToHistory(makeManualReviewOrder());
    addOrderToHistory(
      makeManualReviewOrder({
        id: ineligibleId,
        token: 'OFF-202',
        requiresCashierSwitch: false,
        syncError: 'Price changed after payment for "Hot Chocolate Fudge".',
        syncErrorKind: 'validation',
      })
    );

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'supabase',
          actorId: OWNER_USER_ID,
          role: 'owner',
          staffMemberId: null,
          storeId: STORE_ID,
          fullName: 'Store Owner',
          employeeCode: null,
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    expect(screen.getByText(/2 Manual Attention/i)).toBeInTheDocument();
    expect(screen.queryByText(/Pending Sync/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /2 Manual Attention/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

    // Only the 1 eligible cashier-mismatch order has a Recover & Sync button;
    // the price-changed validation order has NO recovery button.
    await waitFor(() => {
      expect(
        within(historyDialog).getAllByRole('button', { name: /Recover & Sync/i })
      ).toHaveLength(1);
    });
  });

  it('M-3 & L-2: allows original Supabase Staff to recover via localStorage fallback while preserving audit history and blocking other Supabase Staff', async () => {
    const supabaseOrder = makeManualReviewOrder({
      cashierId: SUPABASE_STAFF_A_UID,
      staffMemberId: null,
      staffMemberName: 'Maya',
      storeId: STORE_ID,
      manualReviewAudit: [
        {
          timestamp: '2026-12-09T09:10:00.000Z',
          action: 'RECOVERY_DENIED',
          actorRole: 'staff',
          actorId: SUPABASE_STAFF_B_UID,
          staffMemberId: null,
          outcome: 'Denied for other staff',
        },
      ],
    });
    addOrderToHistory(supabaseOrder);

    // 1. Different Supabase Staff MUST NOT see Recover & Sync
    const { unmount } = render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'supabase',
          actorId: SUPABASE_STAFF_B_UID,
          role: 'staff',
          staffMemberId: null,
          storeId: STORE_ID,
          fullName: 'Kiran',
          employeeCode: null,
        }}
      />
    );
    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /1 Manual Attention/i }));
    const deniedDialog = screen.getByRole('dialog', { name: /Order History/i });
    await waitFor(() => {
      expect(within(deniedDialog).getByText('1 Manual Attention')).toBeInTheDocument();
    });
    expect(
      within(deniedDialog).queryByRole('button', { name: /Recover & Sync/i })
    ).not.toBeInTheDocument();
    unmount();

    // 2. Original Supabase Staff CAN recover and localStorage fallback preserves audit entries + RECOVERY_RESOLVED
    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'supabase',
          actorId: SUPABASE_STAFF_A_UID,
          role: 'staff',
          staffMemberId: null,
          storeId: STORE_ID,
          fullName: 'Maya',
          employeeCode: null,
        }}
      />
    );
    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /1 Manual Attention/i }));
    const allowedDialog = screen.getByRole('dialog', { name: /Order History/i });
    await waitFor(() => {
      expect(
        within(allowedDialog).getByRole('button', { name: /Recover & Sync/i })
      ).toBeInTheDocument();
    });
    fireEvent.click(
      within(allowedDialog).getByRole('button', { name: /Recover & Sync/i })
    );

    await waitFor(() => {
      const stored = loadOrderHistory();
      expect(stored[0]?.syncStatus).toBe('PENDING_OWNER_REVIEW');
      expect(stored[0]?.lifecycleState).toBe('PENDING_OWNER_REVIEW');
      expect(stored[0]?.cashierId).toBe(SUPABASE_STAFF_A_UID);
      expect(stored[0]?.manualReviewAudit?.map((e) => e.action)).toEqual([
        'RECOVERY_DENIED',
        'RECOVERY_ATTEMPT',
        'RECOVERY_RESOLVED',
      ]);
    });
  });

  it('M-4: rehydrates IndexedDB MANUAL_REVIEW over stale localStorage RETRYABLE_FAILURE even when both use syncStatus=SYNC_FAILED', async () => {
    const originalIdb = (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB;
    (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB =
      createUiInMemoryIDBFactory();

    try {
      // Stale localStorage mirror shows RETRYABLE_FAILURE (same syncStatus: 'SYNC_FAILED')
      addOrderToHistory(
        makeManualReviewOrder({
          syncStatus: 'SYNC_FAILED',
          lifecycleState: 'RETRYABLE_FAILURE',
          requiresCashierSwitch: false,
          syncErrorKind: 'network',
          cashierId: null,
          staffMemberId: null,
        })
      );

      // Authoritative IndexedDB record has MANUAL_REVIEW + requiresCashierSwitch + Supabase Staff cashierId
      const idbRecord = buildOfflineTransactionRecord({
        order: makeManualReviewOrder({
          syncStatus: 'SYNC_FAILED',
          lifecycleState: 'MANUAL_REVIEW',
          requiresCashierSwitch: true,
          syncErrorKind: 'validation',
          cashierId: SUPABASE_STAFF_A_UID,
          staffMemberId: null,
        }),
        state: 'MANUAL_REVIEW',
        storeId: STORE_ID,
        cashierId: SUPABASE_STAFF_A_UID,
        authType: 'supabase',
      });
      await saveOfflineTransactionRecord(idbRecord);

      render(
        <StaffPOSWorkspace
          authenticatedActor={{
            authType: 'supabase',
            actorId: SUPABASE_STAFF_A_UID,
            role: 'staff',
            staffMemberId: null,
            storeId: STORE_ID,
            fullName: 'Maya',
            employeeCode: null,
          }}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        expect(screen.getByText(/1 Manual Attention/i)).toBeInTheDocument();
      });

      // Must NOT display as 1 Pending Sync / RETRYABLE_FAILURE
      expect(screen.queryByText(/1 Pending Sync/i)).not.toBeInTheDocument();
      const rehydrated = loadOrderHistory().find((o) => o.id === ORDER_UUID);
      expect(rehydrated?.lifecycleState).toBe('MANUAL_REVIEW');
      expect(rehydrated?.requiresCashierSwitch).toBe(true);
      expect(rehydrated?.cashierId).toBe(SUPABASE_STAFF_A_UID);
    } finally {
      (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB = originalIdb;
    }
  });

  it('Fix 4: reports Backend Unreachable (not Online) when manual-review recovery fails due to a network outage while preserving MANUAL_REVIEW', async () => {
    addOrderToHistory(makeManualReviewOrder());
    mockRecoverManualReviewOrderInDatabase.mockResolvedValueOnce({
      success: false,
      error: 'Failed to fetch',
    });

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          role: 'staff',
          staffMemberId: STAFF_A_ID,
          storeId: STORE_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByText('Online · Backend Ready')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /1 Manual Attention/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });
    await waitFor(() => {
      expect(
        within(historyDialog).getByRole('button', { name: /Recover & Sync/i })
      ).toBeInTheDocument();
    });

    fireEvent.click(
      within(historyDialog).getByRole('button', { name: /Recover & Sync/i })
    );

    await waitFor(() => {
      expect(
        screen.getByText('Backend Unavailable (Local Safe)')
      ).toBeInTheDocument();
    });
    expect(screen.queryByText('Online · Backend Ready')).not.toBeInTheDocument();

    const stored = loadOrderHistory().find((o) => o.id === ORDER_UUID);
    expect(stored?.lifecycleState).toBe('MANUAL_REVIEW');
    expect(stored?.nextRetryAt).toBeNull();
    expect(stored?.lastTimeoutUncertain).toBe(true);
    expect(stored?.requiresCashierSwitch).toBe(true);
  });

  // -------------------------------------------------------------------------
  // R1 — a MANUAL_REVIEW order that still requires auth is not a sign-in problem
  // -------------------------------------------------------------------------
  it('R1: MANUAL_REVIEW with a stale authentication requirement hides Recover & Sync and states that Owner investigation is required', async () => {
    addOrderToHistory(
      makeManualReviewOrder({
        syncRequiresAuth: true,
        syncErrorKind: 'auth_expired',
        syncError: 'Authentication required. Session expired.',
        requiresCashierSwitch: true,
      })
    );

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          role: 'staff',
          staffMemberId: STAFF_A_ID,
          storeId: STORE_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /1 Manual Attention/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

    await waitFor(() => {
      expect(within(historyDialog).getByText('1 Manual Attention')).toBeInTheDocument();
    });

    // The owning cashier is not offered a recovery action that cannot work, and no
    // sync is attempted automatically.
    expect(
      within(historyDialog).queryByRole('button', { name: /Recover & Sync/i })
    ).not.toBeInTheDocument();
    expect(
      within(historyDialog).queryByRole('button', { name: /Retry Sync/i })
    ).not.toBeInTheDocument();

    fireEvent.click(
      within(historyDialog).getByRole('button', {
        name: /View receipt for order OFF-201/i,
      })
    );

    await waitFor(() => {
      expect(
        within(historyDialog).getByText(/This order requires Owner investigation/i)
      ).toBeInTheDocument();
    });
    // Never instruct Staff to sign in again for a restriction relogin cannot clear.
    expect(
      within(historyDialog).queryByText(/sign in as/i)
    ).not.toBeInTheDocument();
    expect(
      within(historyDialog).queryByRole('button', { name: /Recover & Sync/i })
    ).not.toBeInTheDocument();

    expect(mockRecoverManualReviewOrderInDatabase).not.toHaveBeenCalled();
    expect(mockSyncOfflineOrderToDatabase).not.toHaveBeenCalled();

    const stored = loadOrderHistory().find((o) => o.id === ORDER_UUID);
    expect(stored?.lifecycleState).toBe('MANUAL_REVIEW');
    expect(stored?.syncRequiresAuth).toBe(true);
  });

  it('R1: MANUAL_REVIEW without a stale authentication requirement keeps ordinary cashier recovery', async () => {
    addOrderToHistory(makeManualReviewOrder());

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          role: 'staff',
          staffMemberId: STAFF_A_ID,
          storeId: STORE_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
        }}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /1 Manual Attention/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

    await waitFor(() => {
      expect(
        within(historyDialog).getByRole('button', { name: /Recover & Sync/i })
      ).toBeInTheDocument();
    });

    fireEvent.click(
      within(historyDialog).getByRole('button', {
        name: /View receipt for order OFF-201/i,
      })
    );

    await waitFor(() => {
      expect(
        within(historyDialog).getByRole('button', { name: /Recover & Sync/i })
      ).toBeInTheDocument();
    });
    expect(
      within(historyDialog).queryByText(/This order requires Owner investigation/i)
    ).not.toBeInTheDocument();
  });
});

