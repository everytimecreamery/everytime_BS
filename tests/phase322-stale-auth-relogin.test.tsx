import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mocks for LoginPortal & StaffPOSWorkspace UI integration tests
// ---------------------------------------------------------------------------
const mockReplace = vi.fn();
const mockPush = vi.fn();
const mockRefresh = vi.fn();
let mockSearchParamsGet = vi.fn((): string | null => null);

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: mockRefresh,
  }),
  useSearchParams: () => ({
    get: mockSearchParamsGet,
  }),
}));

const mockLoginOwnerAction = vi.fn();
const mockLoginStaffPinAction = vi.fn();

vi.mock('@/app/owner/login/actions', () => ({
  loginOwnerAction: (...args: unknown[]) => mockLoginOwnerAction(...args),
  loginStaffPinAction: (...args: unknown[]) => mockLoginStaffPinAction(...args),
  logoutStaffAction: vi.fn(),
  logoutOwnerAction: vi.fn(),
}));

const mockGetCurrentBillingSessionAction = vi.fn();
vi.mock('@/app/actions/billing-sessions', () => ({
  getCurrentBillingSessionAction: (...args: unknown[]) =>
    mockGetCurrentBillingSessionAction(...args),
  startBillingSessionAction: vi.fn(),
  stopBillingSessionAction: vi.fn(),
}));

const mockPushOrderToDatabase = vi.fn();
const mockSyncOfflineOrderToDatabase = vi.fn();
const mockRecoverManualReviewOrderInDatabase = vi.fn();
const mockLookupOrderSyncStatus = vi.fn();
const mockFetchOrdersFromDatabaseWithStatus = vi.fn();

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

import { LoginPortal } from '@/components/auth/LoginPortal';
import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import {
  buildOfflineTransactionRecord,
  clearStaleAuthRequirementsInIndexedDB,
  getAllOfflineTransactionRecords,
  getOfflineTransactionRecord,
  offlineRecordToPosOrder,
  saveOfflineTransactionRecord,
  transitionOfflineTransactionRecord,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import {
  isStaleAuthRequirementEligibleForClearing,
  summarizeOrderLifecycleCounts,
} from '@/lib/offline/stateMachine';
import {
  clearStaleAuthRequirementsAfterStaffRelogin,
  runOfflineSyncBatch,
  SYNC_LEASE_STORAGE_KEY,
  type SyncActorContext,
} from '@/lib/offline/syncEngine';
import {
  addOrderToHistory,
  clearOrderHistory,
  loadOrderHistory,
} from '@/lib/pos/orderHistory';
import { resetSessionTokenCounter, type PosOrder } from '@/lib/pos/order';
import { CACHED_MENU_CATALOG_KEY } from '@/lib/pos/menuCatalog';

// ---------------------------------------------------------------------------
// Deterministic In-Memory IDBFactory shim
// ---------------------------------------------------------------------------
function createInMemoryIDBFactory(): IDBFactory {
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const STORE_A_ID = '00000000-0000-4000-8000-000000000001';
const STORE_B_ID = '00000000-0000-4000-8000-000000000099';
const TERMINAL_ID = '00000000-0000-4000-8000-000000000002';
const BILLING_SESSION_ID = '55555555-5555-4555-8555-555555555551';
const STAFF_A_ID = '44444444-4444-4444-8444-444444444441';
const STAFF_B_ID = '44444444-4444-4444-8444-444444444442';
const SUPABASE_STAFF_A_UID = '77777777-7777-4777-8777-777777777701';
const SUPABASE_STAFF_B_UID = '77777777-7777-4777-8777-777777777702';
const OWNER_USER_ID = '99999999-9999-4999-8999-999999999901';

const PIN_STAFF_A_ACTOR: SyncActorContext = {
  storeId: STORE_A_ID,
  authType: 'staff_pin',
  staffMemberId: STAFF_A_ID,
  actorId: STAFF_A_ID,
  role: 'staff',
};

const PIN_STAFF_B_ACTOR: SyncActorContext = {
  storeId: STORE_A_ID,
  authType: 'staff_pin',
  staffMemberId: STAFF_B_ID,
  actorId: STAFF_B_ID,
  role: 'staff',
};

const SUPABASE_STAFF_A_ACTOR: SyncActorContext = {
  storeId: STORE_A_ID,
  authType: 'supabase',
  staffMemberId: null,
  actorId: SUPABASE_STAFF_A_UID,
  role: 'staff',
};

const SUPABASE_STAFF_B_ACTOR: SyncActorContext = {
  storeId: STORE_A_ID,
  authType: 'supabase',
  staffMemberId: null,
  actorId: SUPABASE_STAFF_B_UID,
  role: 'staff',
};

const OWNER_ACTOR: SyncActorContext = {
  storeId: STORE_A_ID,
  authType: 'supabase',
  staffMemberId: null,
  actorId: OWNER_USER_ID,
  role: 'owner',
};

function makeOfflineOrder(overrides: Partial<PosOrder> = {}): PosOrder {
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111401',
    token: 'OFF-401',
    status: 'COMPLETED',
    items: [
      {
        lineId: 'gelato-pistachio::var=85ml::addon=none',
        productId: '22222222-2222-4222-8222-222222222222',
        productName: 'Roasted Pistachio',
        variantId: '85ml',
        variantLabel: '85ml',
        unitPricePaise: 19900,
        quantity: 2,
        lineTotalPaise: 39800,
      },
    ],
    subtotalPaise: 39800,
    discountPaise: 1990,
    taxPreviewPaise: 1891,
    cgstPaise: 946,
    sgstPaise: 945,
    totalPaise: 39701,
    totalPayablePaise: 39701,
    totalQuantity: 2,
    discount: { type: 'percent_5', percent: 5 },
    taxConfig: { ratePercent: 5, isProvisional: true },
    paymentStatus: 'PAID',
    paymentMethod: 'UPI',
    upiUtr: '412345678999',
    payments: [
      { method: 'cash', amountPaise: 20000, upiUtr: null },
      { method: 'upi', amountPaise: 19701, upiUtr: '412345678999' },
    ],
    tenderedPaise: 20000,
    changePaise: 0,
    createdAt: '2026-12-09T09:00:00.000Z',
    updatedAt: '2026-12-09T09:01:00.000Z',
    completedAt: '2026-12-09T09:01:00.000Z',
    businessDate: '2026-12-09',
    storeId: STORE_A_ID,
    terminalId: TERMINAL_ID,
    billingSessionId: BILLING_SESSION_ID,
    cashierId: null,
    staffMemberId: STAFF_A_ID,
    staffMemberName: 'Asha',
    syncStatus: 'SYNC_FAILED',
    lifecycleState: 'RETRYABLE_FAILURE',
    syncError: 'Authentication required. Session expired.',
    syncErrorKind: 'auth_expired',
    syncRequiresAuth: true,
    lastTimeoutUncertain: true,
    ...overrides,
  };
}

function makeAuthRequiredRecord(params: {
  id: string;
  token?: string;
  storeId?: string | null;
  cashierId?: string | null;
  staffMemberId?: string | null;
  staffMemberName?: string | null;
  authType?: 'staff_pin' | 'supabase' | null;
  state?: OfflineTransactionRecord['state'];
  requiresCashierSwitch?: boolean;
  lastError?: string | null;
  lastErrorKind?: OfflineTransactionRecord['lastErrorKind'];
  requiresAuth?: boolean;
  lastTimeoutUncertain?: boolean;
  attemptCount?: number;
  createdAt?: string;
}): OfflineTransactionRecord {
  const order = makeOfflineOrder({
    id: params.id,
    token: params.token ?? 'OFF-401',
    storeId: params.storeId !== undefined ? params.storeId : STORE_A_ID,
    cashierId: params.cashierId !== undefined ? params.cashierId : null,
    staffMemberId:
      params.staffMemberId !== undefined ? params.staffMemberId : STAFF_A_ID,
    staffMemberName:
      params.staffMemberName !== undefined ? params.staffMemberName : 'Asha',
    syncError:
      params.lastError !== undefined
        ? params.lastError
        : 'Authentication required. Session expired.',
    syncErrorKind:
      params.lastErrorKind !== undefined
        ? params.lastErrorKind ?? undefined
        : 'auth_expired',
    syncRequiresAuth: params.requiresAuth ?? true,
    requiresCashierSwitch: params.requiresCashierSwitch ?? false,
    lastTimeoutUncertain: params.lastTimeoutUncertain ?? false,
    createdAt: params.createdAt ?? '2026-12-09T09:00:00.000Z',
  });

  const rec = buildOfflineTransactionRecord({
    order,
    state: params.state ?? 'RETRYABLE_FAILURE',
    storeId: params.storeId !== undefined ? params.storeId : STORE_A_ID,
    cashierId: params.cashierId !== undefined ? params.cashierId : null,
    authType:
      params.authType !== undefined
        ? params.authType
        : params.cashierId
          ? 'supabase'
          : 'staff_pin',
    lastTimeoutUncertain: params.lastTimeoutUncertain ?? false,
  });

  return {
    ...rec,
    requiresAuth: params.requiresAuth ?? true,
    lastError:
      params.lastError !== undefined
        ? params.lastError
        : 'Authentication required. Session expired.',
    lastErrorKind:
      params.lastErrorKind !== undefined ? params.lastErrorKind : 'auth_expired',
    requiresCashierSwitch: params.requiresCashierSwitch ?? false,
    retryMetadata: {
      ...rec.retryMetadata,
      attemptCount: params.attemptCount ?? 2,
      nextRetryAt: null,
      lastTimeoutUncertain: params.lastTimeoutUncertain ?? false,
    },
  };
}

function makeBillingResponse(params: {
  actorId: string;
  role: 'staff' | 'owner';
  storeId?: string;
  staffMemberId?: string | null;
  fullName?: string;
}) {
  const storeId = params.storeId ?? STORE_A_ID;
  const fullName = params.fullName ?? 'Asha';
  return {
    success: true,
    data: {
      server_now: '2026-12-09T10:30:00.000Z',
      store: { id: storeId, name: 'Everytime Creamery' },
      terminal: {
        id: TERMINAL_ID,
        store_id: storeId,
        terminal_number: '01',
        device_name: 'Counter Terminal #01',
      },
      actor: {
        id: params.actorId,
        full_name: fullName,
        role: params.role,
        cashier_code: params.role === 'staff' ? 'ASHA-01' : null,
      },
      active: true,
      active_session: {
        session_id: BILLING_SESSION_ID,
        store_id: storeId,
        terminal_id: TERMINAL_ID,
        staff_member_id: params.staffMemberId ?? null,
        staff_member_name: fullName,
        cashier_code: params.role === 'staff' ? 'ASHA-01' : null,
        started_at: '2026-12-09T08:00:00.000Z',
        started_by: params.actorId,
        started_by_name: fullName,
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
}

describe('Phase 3.2.2 Task 1.3 (A4) — Clear Stale Authentication Requirements After Staff Relogin', () => {
  const originalIndexedDB = globalThis.indexedDB;

  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    localStorage.removeItem(SYNC_LEASE_STORAGE_KEY);
    resetSessionTokenCounter(1);
    mockSearchParamsGet = vi.fn(() => null);

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: createInMemoryIDBFactory(),
    });
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });

    localStorage.setItem(
      CACHED_MENU_CATALOG_KEY,
      JSON.stringify({
        categories: [
          { id: 'gelato', label: 'Gelato', iconName: 'IceCream', description: '' },
        ],
        items: [
          {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'Roasted Pistachio',
            categoryId: 'gelato',
            basePricePaise: 19900,
            interactionType: 'direct',
            isAvailable: true,
            isArchived: false,
          },
        ],
        updatedAt: Date.now(),
      })
    );

    mockFetchOrdersFromDatabaseWithStatus.mockResolvedValue({ orders: [] });
    mockLookupOrderSyncStatus.mockResolvedValue({ success: true, found: false });
    mockSyncOfflineOrderToDatabase.mockResolvedValue({
      success: true,
      delayedReview: true,
      reviewStatus: 'PENDING_REVIEW',
      data: {
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
        business_date: '2026-12-09',
        server_received_at: '2026-12-09T10:35:00.000Z',
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: originalIndexedDB,
    });
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Successful PIN Staff relogin clears eligible stale authentication requirements
  // -------------------------------------------------------------------------
  it('1. Successful PIN Staff relogin clears eligible stale auth requirements while preserving full financial, UUID, and attribution snapshots', async () => {
    const orderId = '11111111-1111-4111-8111-111111111401';
    const initialRec = makeAuthRequiredRecord({
      id: orderId,
      staffMemberId: STAFF_A_ID,
      cashierId: null,
      authType: 'staff_pin',
      lastTimeoutUncertain: true,
      attemptCount: 3,
    });
    await saveOfflineTransactionRecord(initialRec);
    addOrderToHistory(offlineRecordToPosOrder(initialRec));

    // Confirm LoginPortal clears stale auth ONLY after server-verified loginStaffPinAction succeeds
    mockLoginStaffPinAction.mockResolvedValueOnce({
      success: true,
      staff: {
        id: STAFF_A_ID,
        fullName: 'Asha',
        employeeCode: 'ASHA-01',
        storeId: STORE_A_ID,
        role: 'staff',
      },
    });

    render(<LoginPortal defaultMode="staff" />);

    // Opening the login screen alone MUST NOT clear stale auth
    const beforeSubmit = await getOfflineTransactionRecord(orderId);
    expect(beforeSubmit.data?.requiresAuth).toBe(true);
    expect(beforeSubmit.data?.state).toBe('RETRYABLE_FAILURE');
    expect(beforeSubmit.data?.lastErrorKind).toBe('auth_expired');

    fireEvent.change(screen.getByLabelText(/Employee Code/i), {
      target: { value: 'ASHA-01' },
    });
    fireEvent.change(screen.getByLabelText(/Personal PIN/i), {
      target: { value: '1234' },
    });
    fireEvent.submit(screen.getByRole('form', { name: /Staff Login Form/i }));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/staff');
    });

    const cleared = (await getOfflineTransactionRecord(orderId)).data!;
    expect(cleared.state).toBe('PENDING_SYNC');
    expect(cleared.requiresAuth).toBe(false);
    expect(cleared.lastError).toBeNull();
    expect(cleared.lastErrorKind).toBeNull();
    expect(cleared.retryMetadata.nextRetryAt).toBeNull();
    // Preserves timeout uncertainty & attempt history for safe pre-flight lookup
    expect(cleared.retryMetadata.lastTimeoutUncertain).toBe(true);
    expect(cleared.retryMetadata.attemptCount).toBe(3);
    // Preserves original UUID, items, financial snapshot, GST, payments, business date, ownership
    expect(cleared.localId).toBe(orderId);
    expect(cleared.idempotencyKey).toBe(orderId);
    expect(cleared.cartSnapshot).toEqual(initialRec.cartSnapshot);
    expect(cleared.pricingSnapshot).toEqual(initialRec.pricingSnapshot);
    expect(cleared.paymentBreakdown).toEqual(initialRec.paymentBreakdown);
    expect(cleared.paymentMethod).toBe('UPI');
    expect(cleared.paymentConfirmationStatus).toBe('UNCONFIRMED_LOCAL');
    expect(cleared.businessDate).toBe('2026-12-09');
    expect(cleared.storeId).toBe(STORE_A_ID);
    expect(cleared.terminalId).toBe(TERMINAL_ID);
    expect(cleared.billingSessionId).toBe(BILLING_SESSION_ID);
    expect(cleared.cashierRef).toEqual(initialRec.cashierRef);

    // Order history mirror also cleared cleanly
    const mirrored = loadOrderHistory().find((o) => o.id === orderId)!;
    expect(mirrored.syncStatus).toBe('PENDING_SYNC');
    expect(mirrored.lifecycleState).toBe('PENDING_SYNC');
    expect(mirrored.syncRequiresAuth).toBe(false);
    expect(mirrored.syncError).toBeNull();
    expect(mirrored.syncErrorKind).toBeUndefined();
    expect(summarizeOrderLifecycleCounts(loadOrderHistory()).authRequired).toBe(0);
    expect(summarizeOrderLifecycleCounts(loadOrderHistory()).pendingSync).toBe(1);

    // Background sync now submits the cleared order into Owner review (never bypasses Owner review)
    const lookupMock = vi.fn().mockResolvedValueOnce({ success: true, found: false });
    const submitMock = vi.fn().mockResolvedValueOnce({
      success: true,
      orderId,
      delayedReview: true,
      reviewStatus: 'PENDING_REVIEW',
      data: {
        order_id: orderId,
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
        business_date: '2026-12-09',
        server_received_at: '2026-12-09T10:36:00.000Z',
      },
    });
    const batch = await runOfflineSyncBatch({
      actor: PIN_STAFF_A_ACTOR,
      force: false,
      deps: {
        lookupOrderStatus: lookupMock,
        submitOfflineOrder: submitMock,
      },
    });

    expect(lookupMock).toHaveBeenCalledWith(orderId);
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock.mock.calls[0][0].id).toBe(orderId);
    expect(batch.pendingOwnerReviewCount).toBe(1);
    expect(batch.syncedCount).toBe(0);
    expect((await getOfflineTransactionRecord(orderId)).data?.state).toBe(
      'PENDING_OWNER_REVIEW'
    );
  });

  // -------------------------------------------------------------------------
  // 2. Successful Supabase Staff relogin clears ONLY eligible records belonging to that Staff identity
  // -------------------------------------------------------------------------
  it('2. Successful Supabase Staff relogin in StaffPOSWorkspace clears only eligible records owned by that Supabase Staff identity', async () => {
    const supaAOrderId = '11111111-1111-4111-8111-111111111402';
    const supaBOrderId = '11111111-1111-4111-8111-111111111403';
    const pinAOrderId = '11111111-1111-4111-8111-111111111404';
    const otherStoreOrderId = '11111111-1111-4111-8111-111111111405';

    const supaARec = makeAuthRequiredRecord({
      id: supaAOrderId,
      token: 'OFF-402',
      cashierId: SUPABASE_STAFF_A_UID,
      staffMemberId: STAFF_A_ID, // Even if a sticky cashier was selected in UI, ownership is SUPABASE_STAFF_A_UID
      authType: 'supabase',
      createdAt: '2026-12-09T09:00:00.000Z',
    });
    const supaBRec = makeAuthRequiredRecord({
      id: supaBOrderId,
      token: 'OFF-403',
      cashierId: SUPABASE_STAFF_B_UID,
      staffMemberId: null,
      staffMemberName: 'Meera',
      authType: 'supabase',
      createdAt: '2026-12-09T09:01:00.000Z',
    });
    const pinARec = makeAuthRequiredRecord({
      id: pinAOrderId,
      token: 'OFF-404',
      cashierId: null,
      staffMemberId: STAFF_A_ID,
      staffMemberName: 'Asha',
      authType: 'staff_pin',
      createdAt: '2026-12-09T09:02:00.000Z',
    });
    const otherStoreRec = makeAuthRequiredRecord({
      id: otherStoreOrderId,
      token: 'OFF-405',
      storeId: STORE_B_ID,
      cashierId: SUPABASE_STAFF_A_UID,
      staffMemberId: null,
      authType: 'supabase',
      createdAt: '2026-12-09T09:03:00.000Z',
    });

    for (const r of [supaARec, supaBRec, pinARec, otherStoreRec]) {
      await saveOfflineTransactionRecord(r);
      addOrderToHistory(offlineRecordToPosOrder(r));
    }

    mockGetCurrentBillingSessionAction.mockResolvedValueOnce(
      makeBillingResponse({
        actorId: SUPABASE_STAFF_A_UID,
        role: 'staff',
        storeId: STORE_A_ID,
        staffMemberId: null,
        fullName: 'Supabase Staff A',
      })
    );

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'supabase',
          actorId: SUPABASE_STAFF_A_UID,
          staffMemberId: null,
          fullName: 'Supabase Staff A',
          employeeCode: 'SUP-01',
          role: 'staff',
          storeId: STORE_A_ID,
        }}
      />
    );

    await waitFor(async () => {
      const rec = (await getOfflineTransactionRecord(supaAOrderId)).data;
      expect(rec?.state).toBe('PENDING_SYNC');
      expect(rec?.requiresAuth).toBe(false);
    });

    // Owned record cleared
    const clearedSupaA = (await getOfflineTransactionRecord(supaAOrderId)).data!;
    expect(clearedSupaA.lastError).toBeNull();
    expect(clearedSupaA.lastErrorKind).toBeNull();
    expect(clearedSupaA.cashierRef.cashierId).toBe(SUPABASE_STAFF_A_UID);
    expect(clearedSupaA.storeId).toBe(STORE_A_ID);

    // Other Supabase Staff's record remains untouched
    const untouchedSupaB = (await getOfflineTransactionRecord(supaBOrderId)).data!;
    expect(untouchedSupaB.state).toBe('RETRYABLE_FAILURE');
    expect(untouchedSupaB.requiresAuth).toBe(true);
    expect(untouchedSupaB.lastErrorKind).toBe('auth_expired');

    // PIN Staff's record remains untouched
    const untouchedPinA = (await getOfflineTransactionRecord(pinAOrderId)).data!;
    expect(untouchedPinA.state).toBe('RETRYABLE_FAILURE');
    expect(untouchedPinA.requiresAuth).toBe(true);
    expect(untouchedPinA.lastErrorKind).toBe('auth_expired');

    // Different store's record remains untouched
    const untouchedOtherStore = (await getOfflineTransactionRecord(otherStoreOrderId)).data!;
    expect(untouchedOtherStore.state).toBe('RETRYABLE_FAILURE');
    expect(untouchedOtherStore.requiresAuth).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 3. Failed login & unverified session do NOT clear authentication requirements
  // -------------------------------------------------------------------------
  it('3. Failed login, login-screen mount, serverVerified=false, and expired workspace check never clear authentication requirements', async () => {
    const orderId = '11111111-1111-4111-8111-111111111406';
    const rec = makeAuthRequiredRecord({
      id: orderId,
      staffMemberId: STAFF_A_ID,
      authType: 'staff_pin',
    });
    await saveOfflineTransactionRecord(rec);
    addOrderToHistory(offlineRecordToPosOrder(rec));

    // 3A. Direct API call with serverVerified=false fails closed
    const unverifiedRes = await clearStaleAuthRequirementsAfterStaffRelogin({
      actor: PIN_STAFF_A_ACTOR,
      serverVerified: false,
    });
    expect(unverifiedRes.executed).toBe(false);
    expect(unverifiedRes.clearedIds).toEqual([]);
    expect((await getOfflineTransactionRecord(orderId)).data?.requiresAuth).toBe(true);

    const directIdbUnverified = await clearStaleAuthRequirementsInIndexedDB(
      PIN_STAFF_A_ACTOR,
      { serverVerified: false }
    );
    expect(directIdbUnverified.data?.clearedIds).toEqual([]);
    expect((await getOfflineTransactionRecord(orderId)).data?.requiresAuth).toBe(true);

    // 3B. Failed PIN login (invalid credentials) and thrown network error in LoginPortal
    mockLoginStaffPinAction
      .mockResolvedValueOnce({
        success: false,
        error: 'Invalid employee code or PIN.',
      })
      .mockRejectedValueOnce(new Error('Network unavailable'));

    const { unmount: unmountLogin } = render(<LoginPortal defaultMode="staff" />);

    fireEvent.change(screen.getByLabelText(/Employee Code/i), {
      target: { value: 'ASHA-01' },
    });
    fireEvent.change(screen.getByLabelText(/Personal PIN/i), {
      target: { value: '9999' },
    });
    fireEvent.submit(screen.getByRole('form', { name: /Staff Login Form/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Invalid employee code or PIN.'
      );
    });
    expect((await getOfflineTransactionRecord(orderId)).data?.requiresAuth).toBe(true);
    expect(loadOrderHistory()[0]?.syncRequiresAuth).toBe(true);

    fireEvent.submit(screen.getByRole('form', { name: /Staff Login Form/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        /unexpected network error/i
      );
    });
    expect((await getOfflineTransactionRecord(orderId)).data?.requiresAuth).toBe(true);
    unmountLogin();

    // 3C. StaffPOSWorkspace when server billing check reports session expired -> NEVER clears
    mockGetCurrentBillingSessionAction.mockResolvedValueOnce({
      success: false,
      error: 'Authentication required. Session expired.',
    });

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          actorId: STAFF_A_ID,
          staffMemberId: STAFF_A_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
          role: 'staff',
          storeId: STORE_A_ID,
        }}
      />
    );

    await waitFor(() => {
      expect(mockGetCurrentBillingSessionAction).toHaveBeenCalledTimes(1);
    });

    const stillBlocked = (await getOfflineTransactionRecord(orderId)).data!;
    expect(stillBlocked.state).toBe('RETRYABLE_FAILURE');
    expect(stillBlocked.requiresAuth).toBe(true);
    expect(stillBlocked.lastErrorKind).toBe('auth_expired');
    expect(loadOrderHistory()[0]?.syncRequiresAuth).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 4. A different Staff member (or Owner) cannot clear another Staff member's requirements
  // -------------------------------------------------------------------------
  it('4. Different PIN Staff, different Supabase Staff, cross-auth-mode Staff, cross-store Staff, and Owner cannot clear another Staff member requirements', async () => {
    const pinAOrderId = '11111111-1111-4111-8111-111111111407';
    const supaAOrderId = '11111111-1111-4111-8111-111111111408';

    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: pinAOrderId,
        token: 'OFF-407',
        staffMemberId: STAFF_A_ID,
        cashierId: null,
        authType: 'staff_pin',
      })
    );
    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: supaAOrderId,
        token: 'OFF-408',
        staffMemberId: STAFF_A_ID,
        cashierId: SUPABASE_STAFF_A_UID,
        authType: 'supabase',
      })
    );

    // 4A. PIN Staff B cannot clear PIN Staff A or Supabase Staff A
    const staffBRes = await clearStaleAuthRequirementsAfterStaffRelogin({
      actor: PIN_STAFF_B_ACTOR,
      serverVerified: true,
    });
    expect(staffBRes.clearedIds).toEqual([]);
    expect(staffBRes.skippedIds).toEqual(
      expect.arrayContaining([pinAOrderId, supaAOrderId])
    );

    // 4B. Supabase Staff B cannot clear either order
    const supaBRes = await clearStaleAuthRequirementsAfterStaffRelogin({
      actor: SUPABASE_STAFF_B_ACTOR,
      serverVerified: true,
    });
    expect(supaBRes.clearedIds).toEqual([]);

    // 4C. PIN Staff A cannot clear Supabase Staff A's order (even with matching sticky staffMemberId!)
    expect(
      isStaleAuthRequirementEligibleForClearing(
        (await getOfflineTransactionRecord(supaAOrderId)).data!,
        PIN_STAFF_A_ACTOR
      )
    ).toBe(false);

    // 4D. Staff A from Store B cannot clear Store A's order
    const crossStoreRes = await clearStaleAuthRequirementsAfterStaffRelogin({
      actor: { ...PIN_STAFF_A_ACTOR, storeId: STORE_B_ID },
      serverVerified: true,
    });
    expect(crossStoreRes.clearedIds).toEqual([]);

    // 4E. Owner login cannot clear Staff stale auth requirements
    const ownerRes = await clearStaleAuthRequirementsAfterStaffRelogin({
      actor: OWNER_ACTOR,
      serverVerified: true,
    });
    expect(ownerRes.executed).toBe(false);
    expect(ownerRes.clearedIds).toEqual([]);

    // Both records remain strictly untouched
    expect((await getOfflineTransactionRecord(pinAOrderId)).data?.requiresAuth).toBe(true);
    expect((await getOfflineTransactionRecord(pinAOrderId)).data?.state).toBe(
      'RETRYABLE_FAILURE'
    );
    expect((await getOfflineTransactionRecord(supaAOrderId)).data?.requiresAuth).toBe(true);
    expect((await getOfflineTransactionRecord(supaAOrderId)).data?.state).toBe(
      'RETRYABLE_FAILURE'
    );
  });

  // -------------------------------------------------------------------------
  // 5. MANUAL_REVIEW remains MANUAL_REVIEW (never cleared to PENDING_SYNC or auto-retried)
  // -------------------------------------------------------------------------
  it('5. MANUAL_REVIEW records (including those with requiresAuth=true) remain MANUAL_REVIEW with all restrictions intact and are never auto-retried', async () => {
    const manualCashierId = '11111111-1111-4111-8111-111111111409';
    const manualRetryCapId = '11111111-1111-4111-8111-111111111410';

    const recCashier = makeAuthRequiredRecord({
      id: manualCashierId,
      token: 'OFF-409',
      state: 'MANUAL_REVIEW',
      staffMemberId: STAFF_A_ID,
      authType: 'staff_pin',
      requiresAuth: true,
      requiresCashierSwitch: true,
      lastError: 'Authentication required. Session expired.',
      lastErrorKind: 'auth_expired',
    });
    recCashier.manualReviewAudit = [
      {
        timestamp: '2026-12-09T09:10:00.000Z',
        action: 'RECOVERY_DENIED',
        actorRole: 'staff',
        actorId: STAFF_A_ID,
        staffMemberId: STAFF_A_ID,
        reasonCode: 'CASHIER_MISMATCH',
        outcome: 'Authentication required.',
      },
    ];

    const recRetryCap = makeAuthRequiredRecord({
      id: manualRetryCapId,
      token: 'OFF-410',
      state: 'MANUAL_REVIEW',
      staffMemberId: STAFF_A_ID,
      authType: 'staff_pin',
      requiresAuth: true,
      requiresCashierSwitch: false,
      lastError: 'Max automatic retries (10) reached: Network timeout',
      lastErrorKind: 'network',
      attemptCount: 10,
    });

    await saveOfflineTransactionRecord(recCashier);
    await saveOfflineTransactionRecord(recRetryCap);

    const clearRes = await clearStaleAuthRequirementsAfterStaffRelogin({
      actor: PIN_STAFF_A_ACTOR,
      serverVerified: true,
    });

    expect(clearRes.clearedIds).toEqual([]);
    expect(clearRes.skippedIds).toEqual(
      expect.arrayContaining([manualCashierId, manualRetryCapId])
    );

    const afterCashier = (await getOfflineTransactionRecord(manualCashierId)).data!;
    expect(afterCashier.state).toBe('MANUAL_REVIEW');
    expect(afterCashier.requiresCashierSwitch).toBe(true);
    expect(afterCashier.retryMetadata.nextRetryAt).toBeNull();
    expect(afterCashier.manualReviewAudit).toHaveLength(1);

    const afterRetryCap = (await getOfflineTransactionRecord(manualRetryCapId)).data!;
    expect(afterRetryCap.state).toBe('MANUAL_REVIEW');
    expect(afterRetryCap.lastError).toBe(
      'Max automatic retries (10) reached: Network timeout'
    );
    expect(afterRetryCap.lastErrorKind).toBe('network');
    expect(afterRetryCap.retryMetadata.nextRetryAt).toBeNull();

    // Background sync MUST NEVER auto-retry MANUAL_REVIEW orders
    const submitMock = vi.fn();
    const lookupMock = vi.fn();
    const bgBatch = await runOfflineSyncBatch({
      actor: PIN_STAFF_A_ACTOR,
      force: false,
      deps: { submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
    });
    expect(bgBatch.totalEligible).toBe(0);
    expect(submitMock).not.toHaveBeenCalled();
    expect(lookupMock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 6. Interrupted manual-review recovery protections (Task 1.2 syncOriginState) remain intact
  // -------------------------------------------------------------------------
  it('6. Interrupted manual-review recovery (SYNCING with syncOriginState=MANUAL_REVIEW) returns to MANUAL_REVIEW and is NEVER cleared to PENDING_SYNC or auto-retried', async () => {
    const interruptedManualId = '11111111-1111-4111-8111-111111111411';
    const interruptedOutboxId = '11111111-1111-4111-8111-111111111412';

    // Record A: Entered SYNCING from MANUAL_REVIEW recovery (with requiresAuth=true from prior expiry)
    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: interruptedManualId,
        token: 'OFF-411',
        state: 'MANUAL_REVIEW',
        staffMemberId: STAFF_A_ID,
        authType: 'staff_pin',
        requiresAuth: true,
        requiresCashierSwitch: false,
        lastError: 'Max automatic retries (10) reached: Timeout',
        lastErrorKind: 'network',
        attemptCount: 10,
      })
    );
    await transitionOfflineTransactionRecord(interruptedManualId, 'SYNCING', {
      syncOriginState: 'MANUAL_REVIEW',
      manualReviewAudit: [
        {
          timestamp: '2026-12-09T09:15:00.000Z',
          action: 'RECOVERY_ATTEMPT',
          actorRole: 'staff',
          actorId: STAFF_A_ID,
          staffMemberId: STAFF_A_ID,
          reasonCode: 'RETRY_LIMIT_EXHAUSTED',
        },
      ],
    });

    // Record B: Ordinary outbox record interrupted mid-SYNCING while flagged requiresAuth
    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: interruptedOutboxId,
        token: 'OFF-412',
        state: 'RETRYABLE_FAILURE',
        staffMemberId: STAFF_A_ID,
        authType: 'staff_pin',
        requiresAuth: true,
        lastErrorKind: 'auth_expired',
      })
    );
    await transitionOfflineTransactionRecord(interruptedOutboxId, 'SYNCING', {
      syncOriginState: 'OUTBOX',
    });

    // Staff A relogs in with server verification
    const clearRes = await clearStaleAuthRequirementsAfterStaffRelogin({
      actor: PIN_STAFF_A_ACTOR,
      serverVerified: true,
    });

    // Record A MUST have recovered to MANUAL_REVIEW and MUST NOT be cleared to PENDING_SYNC
    expect(clearRes.clearedIds).not.toContain(interruptedManualId);
    expect(clearRes.clearedIds).toContain(interruptedOutboxId);

    const manualAfter = (await getOfflineTransactionRecord(interruptedManualId)).data!;
    expect(manualAfter.state).toBe('MANUAL_REVIEW');
    expect(manualAfter.syncOriginState).toBeNull();
    expect(manualAfter.retryMetadata.nextRetryAt).toBeNull();
    expect(manualAfter.retryMetadata.lastTimeoutUncertain).toBe(true);
    expect(manualAfter.manualReviewAudit?.map((a) => a.action)).toEqual([
      'RECOVERY_ATTEMPT',
      'RECOVERY_DENIED',
    ]);

    // Record B recovered safely to PENDING_SYNC with lastTimeoutUncertain=true preserved
    const outboxAfter = (await getOfflineTransactionRecord(interruptedOutboxId)).data!;
    expect(outboxAfter.state).toBe('PENDING_SYNC');
    expect(outboxAfter.requiresAuth).toBe(false);
    expect(outboxAfter.retryMetadata.lastTimeoutUncertain).toBe(true);

    // Background sync processes ONLY Record B (with pre-flight lookup), NEVER Record A
    const lookupMock = vi.fn().mockResolvedValueOnce({ success: true, found: false });
    const submitMock = vi.fn().mockResolvedValueOnce({
      success: true,
      orderId: interruptedOutboxId,
      delayedReview: true,
      reviewStatus: 'PENDING_REVIEW',
      data: {
        order_id: interruptedOutboxId,
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
        business_date: '2026-12-09',
        server_received_at: '2026-12-09T10:40:00.000Z',
      },
    });
    const bgBatch = await runOfflineSyncBatch({
      actor: PIN_STAFF_A_ACTOR,
      force: false,
      deps: { lookupOrderStatus: lookupMock, submitOfflineOrder: submitMock },
    });

    expect(bgBatch.totalEligible).toBe(1);
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(lookupMock).toHaveBeenCalledWith(interruptedOutboxId);
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock.mock.calls[0][0].id).toBe(interruptedOutboxId);
    expect((await getOfflineTransactionRecord(interruptedManualId)).data?.state).toBe(
      'MANUAL_REVIEW'
    );
  });

  // -------------------------------------------------------------------------
  // 7. Background sync does not submit unauthorized orders
  // -------------------------------------------------------------------------
  it('7. Background sync never submits auth-required, unauthenticated, cross-cashier (PIN or Supabase), cross-mode, or cross-store orders', async () => {
    const authRequiredId = '11111111-1111-4111-8111-111111111413';
    const otherSupaPendingId = '11111111-1111-4111-8111-111111111414';
    const pinPendingId = '11111111-1111-4111-8111-111111111415';
    const ownSupaPendingId = '11111111-1111-4111-8111-111111111416';
    const otherStorePendingId = '11111111-1111-4111-8111-111111111417';

    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: authRequiredId,
        token: 'OFF-413',
        cashierId: SUPABASE_STAFF_A_UID,
        staffMemberId: null,
        authType: 'supabase',
        state: 'RETRYABLE_FAILURE',
        requiresAuth: true,
        lastErrorKind: 'auth_expired',
        createdAt: '2026-12-09T09:00:00.000Z',
      })
    );
    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: otherSupaPendingId,
        token: 'OFF-414',
        cashierId: SUPABASE_STAFF_B_UID,
        staffMemberId: null,
        staffMemberName: 'Meera',
        authType: 'supabase',
        state: 'PENDING_SYNC',
        requiresAuth: false,
        lastError: null,
        lastErrorKind: null,
        createdAt: '2026-12-09T09:01:00.000Z',
      })
    );
    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: pinPendingId,
        token: 'OFF-415',
        cashierId: null,
        staffMemberId: STAFF_A_ID,
        staffMemberName: 'Asha',
        authType: 'staff_pin',
        state: 'PENDING_SYNC',
        requiresAuth: false,
        lastError: null,
        lastErrorKind: null,
        createdAt: '2026-12-09T09:02:00.000Z',
      })
    );
    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: otherStorePendingId,
        token: 'OFF-417',
        storeId: STORE_B_ID,
        cashierId: SUPABASE_STAFF_A_UID,
        staffMemberId: null,
        authType: 'supabase',
        state: 'PENDING_SYNC',
        requiresAuth: false,
        lastError: null,
        lastErrorKind: null,
        createdAt: '2026-12-09T09:03:00.000Z',
      })
    );
    await saveOfflineTransactionRecord(
      makeAuthRequiredRecord({
        id: ownSupaPendingId,
        token: 'OFF-416',
        cashierId: SUPABASE_STAFF_A_UID,
        staffMemberId: null,
        authType: 'supabase',
        state: 'PENDING_SYNC',
        requiresAuth: false,
        lastError: null,
        lastErrorKind: null,
        createdAt: '2026-12-09T09:04:00.000Z',
      })
    );

    const submitMock = vi.fn().mockResolvedValue({
      success: true,
      orderId: ownSupaPendingId,
      delayedReview: true,
      reviewStatus: 'PENDING_REVIEW',
      data: {
        order_id: ownSupaPendingId,
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
        business_date: '2026-12-09',
        server_received_at: '2026-12-09T10:45:00.000Z',
      },
    });
    const lookupMock = vi.fn();

    // 7A. Unauthenticated background sync submits NOTHING and mutates NOTHING
    const unauthBatch = await runOfflineSyncBatch({
      actor: {
        storeId: null,
        authType: null,
        staffMemberId: null,
        actorId: null,
        role: null,
      },
      force: false,
      deps: { submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
    });
    expect(unauthBatch.totalEligible).toBe(0);
    expect(submitMock).not.toHaveBeenCalled();
    expect(lookupMock).not.toHaveBeenCalled();

    // 7B. Supabase Staff A background sync:
    // - Skips authRequiredId (still requiresAuth=true, NOT submitted and NOT mutated)
    // - Blocks otherSupaPendingId, pinPendingId, otherStorePendingId (NEVER submitted)
    // - Submits ONLY ownSupaPendingId!
    const supaBatch = await runOfflineSyncBatch({
      actor: SUPABASE_STAFF_A_ACTOR,
      force: false,
      deps: { submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
    });

    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock.mock.calls[0][0].id).toBe(ownSupaPendingId);
    expect(supaBatch.pendingOwnerReviewCount).toBe(1);

    // authRequiredId stayed untouched in RETRYABLE_FAILURE with requiresAuth=true
    const stillAuthReq = (await getOfflineTransactionRecord(authRequiredId)).data!;
    expect(stillAuthReq.state).toBe('RETRYABLE_FAILURE');
    expect(stillAuthReq.requiresAuth).toBe(true);

    // Cross-cashier / cross-mode / cross-store records were blocked (never submitted)
    expect(
      supaBatch.results.find((r) => r.localId === otherSupaPendingId)?.outcome
    ).toBe('SKIPPED_ACTOR_MISMATCH');
    expect(
      supaBatch.results.find((r) => r.localId === pinPendingId)?.outcome
    ).toBe('SKIPPED_ACTOR_MISMATCH');
    expect(
      supaBatch.results.find((r) => r.localId === otherStorePendingId)?.outcome
    ).toBe('SKIPPED_ACTOR_MISMATCH');
    expect(
      (await getOfflineTransactionRecord(ownSupaPendingId)).data?.state
    ).toBe('PENDING_OWNER_REVIEW');

    // Confirm all 5 records still exist in IndexedDB (zero data loss)
    expect((await getAllOfflineTransactionRecords()).data).toHaveLength(5);
  });

  // -------------------------------------------------------------------------
  // 8. End-to-end StaffPOSWorkspace relogin UI clears stale auth banner for Staff A
  //    while preserving Staff B's auth requirement and MANUAL_REVIEW state
  // -------------------------------------------------------------------------
  it('8. StaffPOSWorkspace clears stale auth UI banner on verified PIN Staff relogin while leaving unrelated orders intact', async () => {
    const staffAOrderId = '11111111-1111-4111-8111-111111111418';
    const manualOrderId = '11111111-1111-4111-8111-111111111419';

    const staffARec = makeAuthRequiredRecord({
      id: staffAOrderId,
      token: 'OFF-418',
      staffMemberId: STAFF_A_ID,
      authType: 'staff_pin',
      state: 'RETRYABLE_FAILURE',
      requiresAuth: true,
      lastErrorKind: 'auth_expired',
    });
    const manualRec = makeAuthRequiredRecord({
      id: manualOrderId,
      token: 'OFF-419',
      staffMemberId: STAFF_A_ID,
      authType: 'staff_pin',
      state: 'MANUAL_REVIEW',
      requiresAuth: true,
      requiresCashierSwitch: true,
      lastError: 'Authentication required.',
      lastErrorKind: 'auth_expired',
    });

    await saveOfflineTransactionRecord(staffARec);
    await saveOfflineTransactionRecord(manualRec);
    addOrderToHistory(offlineRecordToPosOrder(staffARec));
    addOrderToHistory(offlineRecordToPosOrder(manualRec));

    mockGetCurrentBillingSessionAction.mockResolvedValueOnce(
      makeBillingResponse({
        actorId: STAFF_A_ID,
        role: 'staff',
        storeId: STORE_A_ID,
        staffMemberId: STAFF_A_ID,
        fullName: 'Asha',
      })
    );

    render(
      <StaffPOSWorkspace
        authenticatedActor={{
          authType: 'staff_pin',
          actorId: STAFF_A_ID,
          staffMemberId: STAFF_A_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
          role: 'staff',
          storeId: STORE_A_ID,
        }}
      />
    );

    await waitFor(async () => {
      const rec = (await getOfflineTransactionRecord(staffAOrderId)).data;
      expect(rec?.state).toBe('PENDING_SYNC');
      expect(rec?.requiresAuth).toBe(false);
    });

    // Session expired alert banner disappears; 1 Pending Sync + 1 Manual Attention shown accurately
    await waitFor(() => {
      expect(screen.queryByText(/Session expired:/i)).not.toBeInTheDocument();
      expect(screen.getByText(/1 Pending Sync/i)).toBeInTheDocument();
      expect(screen.getByText(/1 Manual Attention/i)).toBeInTheDocument();
    });

    // MANUAL_REVIEW record stayed MANUAL_REVIEW
    expect((await getOfflineTransactionRecord(manualOrderId)).data?.state).toBe(
      'MANUAL_REVIEW'
    );
  });

  // -------------------------------------------------------------------------
  // 9. Cross-tab lock contention: the skipped clear is retried once the other
  //    tab reports batch completion, with the actor re-verified by the server.
  // -------------------------------------------------------------------------
  it('9. Cross-tab lock contention keeps the auth requirement until the lock frees, then retries with a re-verified actor', async () => {
    const orderId = '11111111-1111-4111-8111-111111111420';
    const rec = makeAuthRequiredRecord({
      id: orderId,
      token: 'OFF-420',
      staffMemberId: STAFF_A_ID,
      authType: 'staff_pin',
      state: 'RETRYABLE_FAILURE',
      requiresAuth: true,
      lastErrorKind: 'auth_expired',
    });
    await saveOfflineTransactionRecord(rec);
    addOrderToHistory(offlineRecordToPosOrder(rec));

    mockGetCurrentBillingSessionAction.mockResolvedValue(
      makeBillingResponse({
        actorId: STAFF_A_ID,
        role: 'staff',
        storeId: STORE_A_ID,
        staffMemberId: STAFF_A_ID,
        fullName: 'Asha',
      })
    );

    const fakeBroadcast = installFakeBroadcastChannel();
    try {
      // Another tab owns the shared sync lock.
      localStorage.setItem(
        SYNC_LEASE_STORAGE_KEY,
        JSON.stringify({ tabId: 'tab_other_9', expiresAt: Date.now() + 60_000 })
      );

      render(
        <StaffPOSWorkspace
          authenticatedActor={{
            authType: 'staff_pin',
            actorId: STAFF_A_ID,
            staffMemberId: STAFF_A_ID,
            fullName: 'Asha',
            employeeCode: 'ASHA-01',
            role: 'staff',
            storeId: STORE_A_ID,
          }}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      // The clear was skipped safely: the requirement is still durable.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await getOfflineTransactionRecord(orderId)).data?.state).toBe(
        'RETRYABLE_FAILURE'
      );
      expect((await getOfflineTransactionRecord(orderId)).data?.requiresAuth).toBe(
        true
      );

      const verificationsBeforeRetry =
        mockGetCurrentBillingSessionAction.mock.calls.length;

      // The other tab releases the lock and announces batch completion.
      localStorage.removeItem(SYNC_LEASE_STORAGE_KEY);
      fakeBroadcast.dispatchFromOtherTab({
        type: 'SYNC_BATCH_COMPLETED',
        tabId: 'tab_other_9',
        timestamp: new Date().toISOString(),
      });

      await waitFor(async () => {
        const cleared = (await getOfflineTransactionRecord(orderId)).data;
        expect(cleared?.state).toBe('PENDING_SYNC');
        expect(cleared?.requiresAuth).toBe(false);
      });

      // The retry re-verified the Staff actor and store with the server first.
      expect(
        mockGetCurrentBillingSessionAction.mock.calls.length
      ).toBeGreaterThan(verificationsBeforeRetry);

      // Further cross-tab signals never clear again and never loop.
      const verificationsAfterClear =
        mockGetCurrentBillingSessionAction.mock.calls.length;
      for (let i = 0; i < 5; i += 1) {
        fakeBroadcast.dispatchFromOtherTab({
          type: 'SYNC_BATCH_COMPLETED',
          tabId: 'tab_other_9',
          timestamp: new Date().toISOString(),
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(mockGetCurrentBillingSessionAction.mock.calls.length).toBe(
        verificationsAfterClear
      );
      expect((await getAllOfflineTransactionRecords()).data).toHaveLength(1);
      expect((await getOfflineTransactionRecord(orderId)).data?.state).toBe(
        'PENDING_SYNC'
      );
    } finally {
      fakeBroadcast.restore();
    }
  });
});

type FakeMessageListener = (event: { data: unknown }) => void;

/**
 * Minimal in-memory BroadcastChannel so cross-tab signals can be delivered in
 * jsdom without a second real browser tab.
 */
function installFakeBroadcastChannel() {
  const globalRef = globalThis as { BroadcastChannel?: unknown };
  const original = globalRef.BroadcastChannel;
  const channels: FakeBroadcastChannel[] = [];

  class FakeBroadcastChannel {
    listeners: FakeMessageListener[] = [];
    constructor(public name: string) {
      channels.push(this);
    }
    addEventListener(type: string, listener: FakeMessageListener) {
      if (type === 'message') this.listeners.push(listener);
    }
    removeEventListener(type: string, listener: FakeMessageListener) {
      if (type !== 'message') return;
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    }
    postMessage(data: unknown) {
      for (const channel of channels) {
        if (channel === this) continue;
        for (const listener of [...channel.listeners]) {
          queueMicrotask(() => listener({ data }));
        }
      }
    }
    close() {
      const index = channels.indexOf(this);
      if (index >= 0) channels.splice(index, 1);
    }
  }

  globalRef.BroadcastChannel = FakeBroadcastChannel;

  return {
    dispatchFromOtherTab: (data: unknown) => {
      for (const channel of [...channels]) {
        for (const listener of [...channel.listeners]) {
          queueMicrotask(() => listener({ data }));
        }
      }
    },
    restore: () => {
      globalRef.BroadcastChannel = original;
    },
  };
}
