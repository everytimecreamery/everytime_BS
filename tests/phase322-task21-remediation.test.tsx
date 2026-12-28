import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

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
    pushOrderToDatabase: (...args: unknown[]) => mockPushOrderToDatabase(...args),
    syncOfflineOrderToDatabase: (...args: unknown[]) =>
      mockSyncOfflineOrderToDatabase(...args),
    lookupOrderSyncStatus: (...args: unknown[]) => mockLookupOrderSyncStatus(...args),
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
  getAllOfflineTransactionRecords,
  getOfflineTransactionRecord,
  offlineRecordToPosOrder,
  saveOfflineTransactionRecord,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import { isAutoSyncEligibleState } from '@/lib/offline/stateMachine';
import { runOfflineSyncBatch, type SyncActorContext } from '@/lib/offline/syncEngine';
import {
  ORDER_HISTORY_STORAGE_KEY,
  addOrderToHistory,
  addOrderToHistoryWithStatus,
  calculateHistoryRevenuePaise,
  clearOrderHistory,
  filterAndSortOrderHistory,
  loadOrderHistory,
  markOrderSyncedInHistory,
  mergeDatabaseAndLocalOrders,
  recoverLocalStorageOrdersToIndexedDB,
  saveOrderHistoryWithStatus,
  syncIndexedDbRecordsToHistoryMirror,
} from '@/lib/pos/orderHistory';
import {
  addItemToOrder,
  applyTokenSeqWatermark,
  completeOrderPayment,
  createNewPosOrder,
  getNextToken,
  persistTokenSeqWatermark,
  resetSessionTokenCounter,
  restoreTokenSeqWatermark,
  type PosOrder,
} from '@/lib/pos/order';
import { CACHED_MENU_CATALOG_KEY } from '@/lib/pos/menuCatalog';

// ---------------------------------------------------------------------------
// Deterministic In-Memory IDBFactory shim (with optional write failure injection
// and test-only in-flight operation tracking for clean cross-test isolation)
// ---------------------------------------------------------------------------
let pendingIdbOps = 0;
const idbIdleResolvers = new Set<() => void>();
// Disposers for every in-memory IDB factory created by a test. A factory is
// retired before the next test installs its own, so a delayed macrotask from a
// finished test can never mutate another test's IndexedDB instance.
const idbFactoryDisposers: Array<() => void> = [];

let retiredIdbOps = 0;

const MAX_IDB_DRAIN_ROUNDS = 200;

function trackIdbOpStart(): void {
  pendingIdbOps += 1;
}

function trackIdbOpEnd(): void {
  pendingIdbOps = Math.max(0, pendingIdbOps - 1);
  if (pendingIdbOps === 0) {
    for (const resolve of idbIdleResolvers) {
      resolve();
    }
    idbIdleResolvers.clear();
  }
}

function waitForPendingIdbOps(): Promise<void> {
  if (pendingIdbOps === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    idbIdleResolvers.add(resolve);
  });
}

function assertNoPendingIdbOps(context: string): void {
  if (pendingIdbOps !== 0) {
    throw new Error(
      `${context}: ${pendingIdbOps} in-memory IndexedDB operation(s) are still in flight. ` +
        'A test leaked asynchronous IndexedDB work; the harness refuses to continue silently.'
    );
  }
}

function retireTestIdbFactories(): void {
  for (const dispose of idbFactoryDisposers.splice(0)) {
    dispose();
  }
}

/**
 * Fails loudly when a finished test left work that reached its retired factory
 * after the test ended. Retired factories still complete their requests (so no
 * promise is left hanging), but any such late work is a test-isolation defect.
 */
function assertNoRetiredFactoryWork(context: string): void {
  if (retiredIdbOps !== 0) {
    throw new Error(
      `${context}: ${retiredIdbOps} IndexedDB operation(s) reached a factory from a finished test ` +
        'after it was retired. Asynchronous work escaped the test that started it.'
    );
  }
}

/**
 * Drains all in-flight in-memory IndexedDB work. It never exits silently: if the
 * shim cannot reach an idle state (or keeps scheduling new work) it throws with
 * diagnostics instead of leaving stale operations to touch the next test.
 */
async function drainPendingTestAsyncWork(): Promise<void> {
  cleanup();
  let rounds = 0;
  let idleTurns = 0;
  // Two consecutive idle macrotask turns are required so a delayed continuation
  // cannot start a new IndexedDB operation after the counter reached zero.
  while (idleTurns < 2) {
    if (rounds >= MAX_IDB_DRAIN_ROUNDS) {
      throw new Error(
        `drainPendingTestAsyncWork: ${pendingIdbOps} IndexedDB operation(s) still pending after ` +
          `${MAX_IDB_DRAIN_ROUNDS} rounds. The in-memory IndexedDB shim cannot reach an idle state.`
      );
    }
    rounds += 1;
    if (pendingIdbOps > 0) {
      await waitForPendingIdbOps();
      idleTurns = 0;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
    idleTurns = pendingIdbOps === 0 ? idleTurns + 1 : 0;
  }
  idbIdleResolvers.clear();
  assertNoPendingIdbOps('drainPendingTestAsyncWork');
}

function createInMemoryIDBFactory(options?: {
  failPutError?: Error | null;
  failGetAllError?: Error | null;
  throwOnOpen?: Error | null;
}): IDBFactory {
  // Each factory owns a private database map, so a retired factory can never
  // mutate the instance installed by the next test. Late operations are only
  // recorded so the harness can report them loudly.
  const factoryState = { disposed: false };
  idbFactoryDisposers.push(() => {
    factoryState.disposed = true;
  });
  const noteFactoryOp = () => {
    if (factoryState.disposed) retiredIdbOps += 1;
  };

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
      trackIdbOpStart();
      noteFactoryOp();
      queueMicrotask(() => {
        try {
          if (options?.failPutError) {
            req.error = options.failPutError;
            req.onerror?.(new Event('error'));
            return;
          }
          const key = String(v[meta.keyPath]);
          meta.rows.set(key, structuredClone(v));
          req.result = key;
          req.onsuccess?.(new Event('success'));
        } finally {
          trackIdbOpEnd();
        }
      });
      return req;
    },
    get: (k: string) => {
      const req = makeReq();
      trackIdbOpStart();
      noteFactoryOp();
      queueMicrotask(() => {
        try {
          const val = meta.rows.get(String(k));
          req.result = val === undefined ? undefined : structuredClone(val);
          req.onsuccess?.(new Event('success'));
        } finally {
          trackIdbOpEnd();
        }
      });
      return req;
    },
    getAll: () => {
      const req = makeReq<unknown[]>();
      trackIdbOpStart();
      noteFactoryOp();
      queueMicrotask(() => {
        try {
          if (options?.failGetAllError) {
            req.error = options.failGetAllError;
            req.onerror?.(new Event('error'));
            return;
          }
          req.result = Array.from(meta.rows.values()).map((v) =>
            structuredClone(v)
          );
          req.onsuccess?.(new Event('success'));
        } finally {
          trackIdbOpEnd();
        }
      });
      return req;
    },
    delete: (k: string) => {
      const req = makeReq();
      trackIdbOpStart();
      noteFactoryOp();
      queueMicrotask(() => {
        try {
          meta.rows.delete(String(k));
          req.onsuccess?.(new Event('success'));
        } finally {
          trackIdbOpEnd();
        }
      });
      return req;
    },
    clear: () => {
      const req = makeReq();
      trackIdbOpStart();
      noteFactoryOp();
      queueMicrotask(() => {
        try {
          meta.rows.clear();
          req.onsuccess?.(new Event('success'));
        } finally {
          trackIdbOpEnd();
        }
      });
      return req;
    },
  });

  return {
    open: (name: string, version = 1) => {
      if (options?.throwOnOpen) {
        throw options.throwOnOpen;
      }
      const req = makeReq<Record<string, unknown>>();
      trackIdbOpStart();
      noteFactoryOp();
      queueMicrotask(() => {
        try {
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
              trackIdbOpStart();
              noteFactoryOp();
              setTimeout(() => {
                try {
                          (tx.oncomplete as ((ev: Event) => void) | null)?.(
                    new Event('complete')
                  );
                } finally {
                  trackIdbOpEnd();
                }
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
        } finally {
          trackIdbOpEnd();
        }
      });
      return req;
    },
  } as unknown as IDBFactory;
}

function setGlobalIndexedDB(factory: IDBFactory | undefined): void {
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    writable: true,
    value: factory,
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const STORE_ID = '00000000-0000-4000-8000-000000000001';
const TERMINAL_ID = '00000000-0000-4000-8000-000000000002';
const BILLING_SESSION_ID = '55555555-5555-4555-8555-555555555551';
const STAFF_ID = '44444444-4444-4444-8444-444444444441';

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
    server_now: '2026-12-09T10:00:00.000Z',
    store: {
      id: STORE_ID,
      name: 'Everytime Creamery',
    },
    terminal: {
      id: TERMINAL_ID,
      store_id: STORE_ID,
      terminal_number: '01',
      device_name: 'Counter Terminal #01',
    },
    actor: {
      id: STAFF_ID,
      full_name: 'Rohan Sharma',
      role: 'staff',
      cashier_code: 'ROHAN-01',
    },
    active: true,
    active_session: {
      session_id: BILLING_SESSION_ID,
      store_id: STORE_ID,
      terminal_id: TERMINAL_ID,
      staff_member_id: STAFF_ID,
      staff_member_name: 'Rohan Sharma',
      cashier_code: 'ROHAN-01',
      started_at: '2026-12-09T08:00:00.000Z',
      started_by: STAFF_ID,
      started_by_name: 'Rohan Sharma',
      status: 'ACTIVE',
      order_count: 0,
      sales_total_paise: 0,
    },
    previous_session: null,
    active_cashiers: [
      {
        id: STAFF_ID,
        full_name: 'Rohan Sharma',
        cashier_code: 'ROHAN-01',
      },
    ],
  },
};

const STAFF_ACTOR = {
  authType: 'staff_pin' as const,
  role: 'staff' as const,
  actorId: STAFF_ID,
  staffMemberId: STAFF_ID,
  storeId: STORE_ID,
  fullName: 'Rohan Sharma',
  employeeCode: 'ROHAN-01',
};

function buildSampleCompletedOrder(token: string, overrides: Partial<PosOrder> = {}): PosOrder {
  let order = createNewPosOrder(token);
  order = addItemToOrder(order, {
    productId: CACHED_CATALOG_PAYLOAD.items[0].id,
    productName: 'Hot Chocolate Fudge',
    unitPricePaise: 14900,
    quantity: 1,
  });
  order = completeOrderPayment(order, 'CASH', 20000, 4355, '2026-12-09T10:15:00.000Z');
  return {
    ...order,
    storeId: STORE_ID,
    terminalId: TERMINAL_ID,
    billingSessionId: BILLING_SESSION_ID,
    staffMemberId: STAFF_ID,
    staffMemberName: 'Rohan Sharma',
    cashierAuthType: 'staff_pin',
    syncStatus: 'PENDING_SYNC',
    lifecycleState: 'PENDING_SYNC',
    ...overrides,
  };
}

describe('Phase 3.2.2 Task 2.1 Review Remediation (M-1, M-2, L-1)', () => {
  beforeEach(() => {
    assertNoPendingIdbOps('beforeEach (leaked from the previous test)');
    assertNoRetiredFactoryWork('beforeEach (leaked from the previous test)');
    retiredIdbOps = 0;
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    resetSessionTokenCounter(1);
    setGlobalIndexedDB(undefined);
    mockSearchParamsGet = vi.fn(() => null);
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

  afterEach(async () => {
    // Drain first so in-flight work completes inside its own test, then retire
    // this test's factories so any late continuation is reported by the next test.
    await drainPendingTestAsyncWork();
    retireTestIdbFactories();
    vi.restoreAllMocks();
    setGlobalIndexedDB(undefined);
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
  });

  // =========================================================================
  // M-1: Explicit Degraded localStorage-Only Checkout Mode & Recovery
  // =========================================================================
  describe('M-1 — Explicit degraded checkout mode & recovery', () => {
    it('1. IndexedDB success follows the durable checkout path without degraded-mode warning', async () => {
      setGlobalIndexedDB(createInMemoryIDBFactory());

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);
      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      fireEvent(window, new Event('offline'));

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
      fireEvent.click(screen.getByRole('button', { name: /PROCEED TO PAYMENT/i }));

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Save Offline Order & Continue/i })
        ).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: /Save Offline Order & Continue/i }));

      await waitFor(async () => {
        const idbRes = await getAllOfflineTransactionRecords();
        expect(idbRes.data).toHaveLength(1);
      });

      expect(screen.getByText(/Offline Mode \(Local IndexedDB\)/i)).toBeInTheDocument();
      expect(screen.queryByText(/IndexedDB unavailable/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/SYNCHRONIZED TO CLOUD/i)).not.toBeInTheDocument();

      const idbRecords = (await getAllOfflineTransactionRecords()).data!;
      expect(idbRecords[0].state).toBe('PENDING_SYNC');
      expect(idbRecords[0].idempotencyKey).toBe(idbRecords[0].localId);
    });

    it('2. localStorage-only fallback shows explicit degraded-mode warning, never claims sync, and preserves UUID & financial totals', async () => {
      // IndexedDB unavailable
      setGlobalIndexedDB(undefined);

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);
      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      fireEvent(window, new Event('offline'));

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
      fireEvent.click(screen.getByRole('button', { name: /PROCEED TO PAYMENT/i }));

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Save Offline Order & Continue/i })
        ).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: /Save Offline Order & Continue/i }));

      await waitFor(() => {
        expect(
          screen.getByText(
            /Order saved locally only \(IndexedDB unavailable\)\. Automatic synchronization is not confirmed/i
          )
        ).toBeInTheDocument();
      });

      expect(screen.getByText(/Offline Mode \(Degraded Local Storage\)/i)).toBeInTheDocument();
      expect(screen.queryByText(/SYNCHRONIZED TO CLOUD/i)).not.toBeInTheDocument();

      const saved = loadOrderHistory();
      expect(saved).toHaveLength(1);
      expect(saved[0].syncStatus).toBe('PENDING_SYNC');
      expect(saved[0].lifecycleState).toBe('PENDING_SYNC');
      expect(saved[0].subtotalPaise).toBe(14900);
      expect(saved[0].taxPreviewPaise).toBe(745);
      expect(saved[0].cgstPaise).toBe(373);
      expect(saved[0].sgstPaise).toBe(372);
      expect(saved[0].totalPaise).toBe(15645);
      expect(saved[0].storeId).toBe(STORE_ID);
      expect(saved[0].terminalId).toBe(TERMINAL_ID);
      expect(saved[0].billingSessionId).toBe(BILLING_SESSION_ID);
      expect(saved[0].staffMemberId).toBe(STAFF_ID);
      expect(saved[0].cashierAuthType).toBe('staff_pin');
    });

    it('3. Failed fallback persistence does NOT clear the cart', async () => {
      setGlobalIndexedDB(undefined);

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);
      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      fireEvent(window, new Event('offline'));

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
      fireEvent.click(screen.getByRole('button', { name: /PROCEED TO PAYMENT/i }));

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Save Offline Order & Continue/i })
        ).toBeInTheDocument();
      });

      const setItemSpy = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation((key: string) => {
          if (key === ORDER_HISTORY_STORAGE_KEY) {
            const err = new Error('Quota exceeded');
            err.name = 'QuotaExceededError';
            throw err;
          }
        });

      fireEvent.click(screen.getByRole('button', { name: /Save Offline Order & Continue/i }));

      await waitFor(() => {
        expect(screen.getAllByText(/quota exceeded.*Order was NOT saved/i).length).toBeGreaterThan(
          0
        );
      });

      expect(loadOrderHistory()).toHaveLength(0);
      expect(
        screen.getByRole('button', { name: /Save Offline Order & Continue/i })
      ).toBeInTheDocument();
      setItemSpy.mockRestore();
    });

    it('4. Uncertain persistence (thrown IndexedDB error) does NOT clear the cart', async () => {
      // IndexedDB is present during mount, then fails with an unexpected synchronous throw on checkout open
      const baseFactory = createInMemoryIDBFactory();
      let failNextOpen = false;
      const flakyFactory: IDBFactory = {
        ...baseFactory,
        open: (name: string, version?: number) => {
          if (failNextOpen) {
            throw new Error('Unexpected IndexedDB connection abort');
          }
          return baseFactory.open(name, version);
        },
      };
      setGlobalIndexedDB(flakyFactory);

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);
      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      fireEvent(window, new Event('offline'));

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
      fireEvent.click(screen.getByRole('button', { name: /PROCEED TO PAYMENT/i }));

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Save Offline Order & Continue/i })
        ).toBeInTheDocument();
      });

      failNextOpen = true;
      fireEvent.click(screen.getByRole('button', { name: /Save Offline Order & Continue/i }));

      await waitFor(() => {
        expect(
          screen.getAllByText(/Unexpected IndexedDB connection abort/i).length
        ).toBeGreaterThan(0);
      });

      // Cart was NOT cleared and payment dialog stays open
      expect(loadOrderHistory()).toHaveLength(0);
      expect(
        screen.getByRole('button', { name: /Save Offline Order & Continue/i })
      ).toBeInTheDocument();
    });

    it('5. Recovery preserves UUID, idempotencyKey, financials, prevents duplicates, does not invent missing attribution, and never bypasses Owner review', async () => {
      setGlobalIndexedDB(createInMemoryIDBFactory());

      const orderWithAttribution = buildSampleCompletedOrder('#010', {
        id: '11111111-1111-4111-8111-111111111501',
      });
      const orderMissingAttribution = buildSampleCompletedOrder('#011', {
        id: '11111111-1111-4111-8111-111111111502',
        storeId: null,
        cashierId: null,
        staffMemberId: null,
        staffMemberName: null,
        cashierAuthType: null,
      });

      // First recovery pass (includes a duplicate entry in the input list to verify deduplication)
      const res1 = await recoverLocalStorageOrdersToIndexedDB(
        [orderWithAttribution, orderWithAttribution, orderMissingAttribution],
        new Set()
      );
      expect(res1.importedIds).toEqual([orderWithAttribution.id, orderMissingAttribution.id]);
      expect(res1.skippedDuplicateIds).toEqual([orderWithAttribution.id]);
      expect(res1.failed).toEqual([]);

      // Second recovery pass against already-imported IDB set imports nothing new
      const allAfterFirst = (await getAllOfflineTransactionRecords()).data!;
      expect(allAfterFirst).toHaveLength(2);
      const res2 = await recoverLocalStorageOrdersToIndexedDB(
        [orderWithAttribution, orderMissingAttribution],
        new Set(allAfterFirst.map((r) => r.localId))
      );
      expect(res2.importedIds).toEqual([]);
      expect(res2.skippedDuplicateIds).toEqual([
        orderWithAttribution.id,
        orderMissingAttribution.id,
      ]);

      // Verify exact UUID, idempotencyKey, financial totals, and non-finalized state
      const rec1 = (await getOfflineTransactionRecord(orderWithAttribution.id)).data!;
      expect(rec1.localId).toBe(orderWithAttribution.id);
      expect(rec1.idempotencyKey).toBe(orderWithAttribution.id);
      expect(rec1.state).toBe('PENDING_SYNC');
      expect(rec1.paymentConfirmationStatus).toBe('UNCONFIRMED_LOCAL');
      expect(rec1.pricingSnapshot.subtotalPaise).toBe(orderWithAttribution.subtotalPaise);
      expect(rec1.pricingSnapshot.taxPaise).toBe(orderWithAttribution.taxPreviewPaise);
      expect(rec1.pricingSnapshot.cgstPaise).toBe(orderWithAttribution.cgstPaise);
      expect(rec1.pricingSnapshot.sgstPaise).toBe(orderWithAttribution.sgstPaise);
      expect(rec1.pricingSnapshot.totalPaise).toBe(orderWithAttribution.totalPaise);
      expect(rec1.storeId).toBe(STORE_ID);
      expect(rec1.cashierRef.authType).toBe('staff_pin');

      // Verify missing attribution was NOT invented
      const rec2 = (await getOfflineTransactionRecord(orderMissingAttribution.id)).data!;
      expect(rec2.storeId).toBeNull();
      expect(rec2.cashierRef.cashierId).toBeNull();
      expect(rec2.cashierRef.staffMemberId).toBeNull();
      expect(rec2.cashierRef.authType).toBeNull();

      // Verify syncing the recovered order goes to PENDING_OWNER_REVIEW, never bypassing Owner review
      const actor: SyncActorContext = {
        storeId: STORE_ID,
        authType: 'staff_pin',
        staffMemberId: STAFF_ID,
        actorId: STAFF_ID,
        role: 'staff',
      };
      const submitOfflineOrder = vi.fn().mockResolvedValueOnce({
        success: true,
        orderId: orderWithAttribution.id,
        delayedReview: true,
        reviewStatus: 'PENDING_REVIEW',
        data: {
          order_id: orderWithAttribution.id,
          status: 'PENDING_OWNER_REVIEW',
          review_status: 'PENDING_REVIEW',
          delayed_review: true,
          business_date: '2026-12-09',
          server_received_at: '2026-12-09T10:30:00.000Z',
        },
      });
      const lookupOrderStatus = vi.fn().mockResolvedValue({ success: true, found: false });

      const batch = await runOfflineSyncBatch({
        actor,
        specificOrderId: orderWithAttribution.id,
        force: true,
        deps: { submitOfflineOrder, lookupOrderStatus },
      });

      expect(batch.pendingOwnerReviewCount).toBe(1);
      expect(batch.syncedCount).toBe(0);
      expect(submitOfflineOrder).toHaveBeenCalledTimes(1);
      expect(submitOfflineOrder.mock.calls[0][0].id).toBe(orderWithAttribution.id);

      const syncedRec = (await getOfflineTransactionRecord(orderWithAttribution.id)).data!;
      expect(syncedRec.state).toBe('PENDING_OWNER_REVIEW');
      expect(syncedRec.serverReviewStatus).toBe('PENDING_REVIEW');
    });

    it('6. Recovery failure is surfaced visibly in StaffPOSWorkspace and does NOT silently discard the localStorage order', async () => {
      const fallbackOrder = buildSampleCompletedOrder('#012', {
        id: '11111111-1111-4111-8111-111111111503',
      });
      addOrderToHistory(fallbackOrder);

      const quotaErr = new Error('IDB quota reached during recovery');
      quotaErr.name = 'QuotaExceededError';
      setGlobalIndexedDB(createInMemoryIDBFactory({ failPutError: quotaErr }));

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);

      await waitFor(() => {
        expect(
          screen.getByText(/Failed to recover 1 locally saved order\(s\) into IndexedDB/i)
        ).toBeInTheDocument();
      });

      // The localStorage order is preserved intact and NOT discarded
      const remaining = loadOrderHistory();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].id).toBe(fallbackOrder.id);
      expect(remaining[0].totalPaise).toBe(fallbackOrder.totalPaise);

      // R-1 Scenario C: while offline after failed recovery, status pill stays degraded
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      fireEvent(window, new Event('offline'));
      await waitFor(() => {
        expect(screen.getByText(/Offline Mode \(Degraded Local Storage\)/i)).toBeInTheDocument();
      });
    });

    it('7. R-1 Scenario A: Saving Order B durably to IndexedDB does NOT clear degraded warning while Order A remains unrecovered in localStorage', async () => {
      // Start with IndexedDB unavailable
      setGlobalIndexedDB(undefined);

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);
      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      fireEvent(window, new Event('offline'));

      // Checkout Order A via localStorage-only fallback
      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
      fireEvent.click(screen.getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Save Offline Order & Continue/i })
        ).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: /Save Offline Order & Continue/i }));

      await waitFor(() => {
        expect(loadOrderHistory()).toHaveLength(1);
        expect(
          screen.getByText(/Order saved locally only \(IndexedDB unavailable\)/i)
        ).toBeInTheDocument();
      });
      const orderAId = loadOrderHistory()[0].id;

      // IndexedDB becomes available mid-session (without remounting/recovering Order A)
      setGlobalIndexedDB(createInMemoryIDBFactory());

      // Checkout Order B durably into IndexedDB
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
      fireEvent.click(screen.getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Save Offline Order & Continue/i })
        ).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: /Save Offline Order & Continue/i }));

      await waitFor(async () => {
        const idbRecords = (await getAllOfflineTransactionRecords()).data || [];
        expect(idbRecords).toHaveLength(1);
      });

      // Order B is in IndexedDB, but Order A is still unrecovered in localStorage
      const idbRecords = (await getAllOfflineTransactionRecords()).data!;
      expect(idbRecords.some((r) => r.localId === orderAId)).toBe(false);
      expect(loadOrderHistory()).toHaveLength(2);
      expect(loadOrderHistory().some((o) => o.id === orderAId)).toBe(true);

      // Degraded status and warning MUST remain visible until Order A is recovered!
      expect(screen.getByText(/Offline Mode \(Degraded Local Storage\)/i)).toBeInTheDocument();
      expect(
        screen.getByText(/Order saved locally only \(IndexedDB unavailable\)/i)
      ).toBeInTheDocument();
    });

    it('8. R-1 Scenario B: Reloading Staff POS while IndexedDB remains unavailable detects unrecovered localStorage-only orders and shows degraded warning', async () => {
      const orderA = buildSampleCompletedOrder('#015', {
        id: '11111111-1111-4111-8111-111111111515',
        syncStatus: 'PENDING_SYNC',
        lifecycleState: 'PENDING_SYNC',
      });
      addOrderToHistory(orderA);
      setGlobalIndexedDB(undefined);

      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);
      fireEvent(window, new Event('offline'));

      await waitFor(() => {
        expect(
          screen.getByText(/Order saved locally only \(IndexedDB unavailable\)/i)
        ).toBeInTheDocument();
      });
      expect(screen.getByText(/Offline Mode \(Degraded Local Storage\)/i)).toBeInTheDocument();
      expect(screen.queryByText(/Offline Mode \(Local IndexedDB\)/i)).not.toBeInTheDocument();
    });

    it('9. R-2: Failed IndexedDB read on mount pauses recovery and preserves existing IDB retry metadata and lastError', async () => {
      const factoryOpts: { failGetAllError: Error | null } = { failGetAllError: null };
      const idbFactory = createInMemoryIDBFactory(factoryOpts);
      setGlobalIndexedDB(idbFactory);

      const orderXId = '11111111-1111-4111-8111-111111111520';
      const orderX = buildSampleCompletedOrder('#020', {
        id: orderXId,
        syncStatus: 'SYNC_FAILED',
        lifecycleState: 'RETRYABLE_FAILURE',
        syncError: 'Network timeout',
        syncErrorKind: 'network',
      });
      const idbRecX = buildOfflineTransactionRecord({
        order: orderX,
        state: 'RETRYABLE_FAILURE',
        storeId: STORE_ID,
        cashierId: null,
        authType: 'staff_pin',
      });
      idbRecX.retryMetadata.attemptCount = 5;
      idbRecX.lastError = 'Network timeout';
      const saved = await saveOfflineTransactionRecord(idbRecX);
      expect(saved.ok).toBe(true);

      // Seed localStorage with an older PENDING_SYNC snapshot of Order X
      addOrderToHistory({
        ...orderX,
        syncStatus: 'PENDING_SYNC',
        lifecycleState: 'PENDING_SYNC',
        syncRetryCount: 0,
        syncError: null,
      });

      // Inject transient getAll failure so getAllOfflineTransactionRecords returns { ok: false }
      factoryOpts.failGetAllError = new Error('Transient IndexedDB read failure');

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);

      await waitFor(() => {
        expect(
          screen.getByText(
            /Unable to read offline IndexedDB store.*Local storage recovery paused to protect existing records/i
          )
        ).toBeInTheDocument();
      });

      // Restore IDB readability and verify Order X was NOT overwritten in IndexedDB
      factoryOpts.failGetAllError = null;
      const preserved = (await getOfflineTransactionRecord(orderXId)).data!;
      expect(preserved.state).toBe('RETRYABLE_FAILURE');
      expect(preserved.retryMetadata.attemptCount).toBe(5);
      expect(preserved.lastError).toBe('Network timeout');
    });

    it('10. R-3.1: Legacy non-IDB fallback sync never substitutes current actor store/authType for orders missing attribution (fails closed)', async () => {
      setGlobalIndexedDB(undefined);

      const unattributedOrderId = '11111111-1111-4111-8111-111111111530';
      const unattributedOrder = buildSampleCompletedOrder('#030', {
        id: unattributedOrderId,
        storeId: null,
        cashierId: null,
        staffMemberId: null,
        staffMemberName: null,
        cashierAuthType: null,
        syncStatus: 'PENDING_SYNC',
        lifecycleState: 'PENDING_SYNC',
      });
      addOrderToHistory(unattributedOrder);

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);
      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      const retryBtn = await screen.findByRole('button', { name: /Retry Sync \(1\)/i });
      fireEvent.click(retryBtn);

      await waitFor(() => {
        const stored = loadOrderHistory().find((o) => o.id === unattributedOrderId);
        expect(stored?.lifecycleState).toBe('MANUAL_REVIEW');
        expect(stored?.requiresCashierSwitch).toBe(true);
        expect(stored?.syncError).toMatch(/Store attribution is missing/i);
      });

      // Never submitted to Supabase under the current actor's store/identity
      expect(mockPushOrderToDatabase).not.toHaveBeenCalled();
      expect(mockSyncOfflineOrderToDatabase).not.toHaveBeenCalled();
    });

    it('11. R-3.2: Delayed-review live checkout transitions validly (LOCAL_PERSISTED -> SYNCING -> PENDING_OWNER_REVIEW) and preserves Owner review & financials', async () => {
      setGlobalIndexedDB(createInMemoryIDBFactory());

      mockPushOrderToDatabase.mockImplementationOnce(async (order: PosOrder) => ({
        success: true,
        orderId: order.id,
        delayedReview: true,
        reviewStatus: 'PENDING_REVIEW',
        data: {
          order_id: order.id,
          status: 'PENDING_OWNER_REVIEW',
          review_status: 'PENDING_REVIEW',
          delayed_review: true,
          business_date: '2026-12-09',
          server_received_at: '2026-12-09T10:45:00.000Z',
        },
      }));

      render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);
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
      fireEvent.click(screen.getByRole('button', { name: /Confirm Payment Received/i }));

      await waitFor(async () => {
        const idbRecords = (await getAllOfflineTransactionRecords()).data || [];
        expect(idbRecords).toHaveLength(1);
        expect(idbRecords[0].state).toBe('PENDING_OWNER_REVIEW');
      });

      const idbRec = (await getAllOfflineTransactionRecords()).data![0];
      expect(idbRec.idempotencyKey).toBe(idbRec.localId);
      expect(idbRec.paymentConfirmationStatus).toBe('AWAITING_OWNER_REVIEW');
      expect(idbRec.serverReviewStatus).toBe('PENDING_REVIEW');
      expect(isAutoSyncEligibleState(idbRec.state)).toBe(false);
      expect(idbRec.pricingSnapshot.subtotalPaise).toBe(14900);
      expect(idbRec.pricingSnapshot.taxPaise).toBe(745);
      expect(idbRec.pricingSnapshot.cgstPaise).toBe(373);
      expect(idbRec.pricingSnapshot.sgstPaise).toBe(372);
      expect(idbRec.pricingSnapshot.totalPaise).toBe(15645);

      const historyOrder = loadOrderHistory().find((o) => o.id === idbRec.localId);
      expect(historyOrder?.syncStatus).toBe('PENDING_OWNER_REVIEW');
      expect(historyOrder?.delayedReviewStatus).toBe('PENDING_REVIEW');
    });

    it('12. R-4: Mount-time history mirror failure surfaces visible non-fatal warning while preserving durable IndexedDB records and auth/billing', async () => {
      setGlobalIndexedDB(createInMemoryIDBFactory());

      const orderId = '11111111-1111-4111-8111-111111111540';
      const durableOrder = buildSampleCompletedOrder('#040', {
        id: orderId,
        syncStatus: 'PENDING_SYNC',
        lifecycleState: 'PENDING_SYNC',
      });
      const rec = buildOfflineTransactionRecord({
        order: durableOrder,
        state: 'PENDING_SYNC',
        storeId: STORE_ID,
        cashierId: null,
        authType: 'staff_pin',
      });
      await saveOfflineTransactionRecord(rec);

      // Fail localStorage mirror writes during StaffPOSWorkspace mount
      const setItemSpy = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation((key: string) => {
          if (key === ORDER_HISTORY_STORAGE_KEY) {
            const err = new Error('QuotaExceededError');
            err.name = 'QuotaExceededError';
            throw err;
          }
        });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { unmount } = render(<StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />);

      await waitFor(() => {
        expect(
          screen.getByText(
            /localStorage order history mirror storage is full\. Durable IndexedDB records are preserved/i
          )
        ).toBeInTheDocument();
      });

      // Billing remains ON and durable IndexedDB copy is untouched
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect((await getOfflineTransactionRecord(orderId)).data?.state).toBe('PENDING_SYNC');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Staff POS mount order-history mirror refresh failed'),
        expect.stringContaining('localStorage order history mirror storage is full')
      );

      // When localStorage becomes writable again and POS remounts, mirror refreshes and warning clears
      setItemSpy.mockRestore();
      warnSpy.mockRestore();
      unmount();
      await drainPendingTestAsyncWork();

      const { unmount: unmountRemount } = render(
        <StaffPOSWorkspace authenticatedActor={STAFF_ACTOR} />
      );
      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        expect(loadOrderHistory().some((o) => o.id === orderId)).toBe(true);
      });
      expect(
        screen.queryByText(/localStorage order history mirror storage is full/i)
      ).not.toBeInTheDocument();
      unmountRemount();
      await drainPendingTestAsyncWork();
    });
  });

  // =========================================================================
  // M-2: History Cache Mutability Protection
  // =========================================================================
  describe('M-2 — Order history cache mutability protection', () => {
    it('1. Mutating the array returned by loadOrderHistory() does not mutate the internal cache and preserves cache hit', () => {
      const orderA = buildSampleCompletedOrder('#101', {
        id: '11111111-1111-4111-8111-111111111601',
      });
      const orderB = buildSampleCompletedOrder('#102', {
        id: '11111111-1111-4111-8111-111111111602',
      });
      saveOrderHistoryWithStatus([orderA, orderB]);

      const parseSpy = vi.spyOn(JSON, 'parse');
      const first = loadOrderHistory();
      expect(first).toHaveLength(2);
      expect(parseSpy).not.toHaveBeenCalled();

      // Mutate returned array in multiple ways
      first.reverse();
      first.pop();
      first.push(
        buildSampleCompletedOrder('#999', {
          id: '11111111-1111-4111-8111-111111111699',
        })
      );

      // Next loadOrderHistory() still returns exact original ordering and contents without re-parsing
      const second = loadOrderHistory();
      expect(second).not.toBe(first);
      expect(second.map((o) => o.id)).toEqual([orderA.id, orderB.id]);
      expect(parseSpy).not.toHaveBeenCalled();
      parseSpy.mockRestore();
    });

    it('2. Mutating an array passed into saveOrderHistoryWithStatus() does not corrupt the cache', () => {
      const orderA = buildSampleCompletedOrder('#103', {
        id: '11111111-1111-4111-8111-111111111603',
      });
      const callerArray = [orderA];
      const saveRes = saveOrderHistoryWithStatus(callerArray);
      expect(saveRes.ok).toBe(true);

      callerArray.push(
        buildSampleCompletedOrder('#998', {
          id: '11111111-1111-4111-8111-111111111698',
        })
      );

      const loaded = loadOrderHistory();
      expect(loaded).toHaveLength(1);
      expect(loaded[0].id).toBe(orderA.id);
    });

    it('3. Failed storage writes roll back and do not leave stale cache data', () => {
      const orderA = buildSampleCompletedOrder('#104', {
        id: '11111111-1111-4111-8111-111111111604',
      });
      const orderB = buildSampleCompletedOrder('#105', {
        id: '11111111-1111-4111-8111-111111111605',
      });
      expect(addOrderToHistoryWithStatus(orderA).ok).toBe(true);

      const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        const err = new Error('quota full');
        err.name = 'QuotaExceededError';
        throw err;
      });
      const failedRes = addOrderToHistoryWithStatus(orderB);
      expect(failedRes.ok).toBe(false);
      expect(failedRes.quotaExceeded).toBe(true);
      spy.mockRestore();

      const afterFailure = loadOrderHistory();
      expect(afterFailure.map((o) => o.id)).toEqual([orderA.id]);
    });

    it('4. Add, update, remove, and synchronous consumers reflect accurate cache state', () => {
      const orderA = buildSampleCompletedOrder('#106', {
        id: '11111111-1111-4111-8111-111111111606',
        syncStatus: 'PENDING_SYNC',
      });
      const orderB = buildSampleCompletedOrder('#107', {
        id: '11111111-1111-4111-8111-111111111607',
        syncStatus: 'PENDING_SYNC',
      });

      expect(addOrderToHistoryWithStatus(orderA).ok).toBe(true);
      expect(addOrderToHistoryWithStatus(orderB).ok).toBe(true);
      expect(loadOrderHistory()).toHaveLength(2);

      // Update
      markOrderSyncedInHistory(orderA.id, {
        token_terminal: 'T01',
        token_seq: 1,
        business_date: '2026-12-09',
      });
      const afterUpdate = loadOrderHistory();
      expect(afterUpdate.find((o) => o.id === orderA.id)?.syncStatus).toBe('SYNCED');
      expect(calculateHistoryRevenuePaise(afterUpdate)).toBe(orderA.totalPaise);

      // Synchronous consumers work without mutating cache
      const filtered = filterAndSortOrderHistory(loadOrderHistory(), {
        searchQuery: 'T01-001',
      });
      expect(filtered).toHaveLength(1);
      const merged = mergeDatabaseAndLocalOrders([], loadOrderHistory(), {
        dbFetchSucceeded: false,
      });
      expect(merged).toHaveLength(2);

      // Remove one entry via saveOrderHistoryWithStatus
      expect(saveOrderHistoryWithStatus([afterUpdate[0]]).ok).toBe(true);
      expect(loadOrderHistory()).toHaveLength(1);

      // Clear
      clearOrderHistory();
      expect(loadOrderHistory()).toHaveLength(0);
    });
  });

  // =========================================================================
  // L-1: LoginPortal Mirror-Write Result Handling
  // =========================================================================
  describe('L-1 — LoginPortal mirror-write result handling', () => {
    const L1_STORE_ID = '00000000-0000-4000-8000-000000000071';
    const L1_STAFF_ID = '44444444-4444-4444-8444-444444444471';
    const L1_STAFF_ACTOR = {
      ...STAFF_ACTOR,
      actorId: L1_STAFF_ID,
      staffMemberId: L1_STAFF_ID,
      storeId: L1_STORE_ID,
      fullName: 'Meera Nair',
      employeeCode: 'MEERA-01',
    };

    function makeStaleAuthRecord(id: string): OfflineTransactionRecord {
      const order = buildSampleCompletedOrder('#201', {
        id,
        storeId: L1_STORE_ID,
        staffMemberId: L1_STAFF_ID,
        staffMemberName: 'Meera Nair',
        syncStatus: 'SYNC_FAILED',
        lifecycleState: 'RETRYABLE_FAILURE',
        syncError: 'Authentication required. Session expired.',
        syncErrorKind: 'auth_expired',
        syncRequiresAuth: true,
      });
      return buildOfflineTransactionRecord({
        order,
        state: 'RETRYABLE_FAILURE',
        storeId: L1_STORE_ID,
        cashierId: null,
        authType: 'staff_pin',
      });
    }

    it('1. Successful Staff PIN login succeeds cleanly with zero mirror warnings when mirror write succeeds', async () => {
      setGlobalIndexedDB(createInMemoryIDBFactory());
      const orderId = '11111111-1111-4111-8111-111111111701';
      const rec = makeStaleAuthRecord(orderId);
      await saveOfflineTransactionRecord(rec);
      addOrderToHistory(offlineRecordToPosOrder(rec));

      mockLoginStaffPinAction.mockResolvedValueOnce({
        success: true,
        staff: {
          id: L1_STAFF_ID,
          fullName: 'Meera Nair',
          employeeCode: 'MEERA-01',
          storeId: L1_STORE_ID,
          role: 'staff',
        },
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      render(<LoginPortal defaultMode="staff" />);
      fireEvent.change(screen.getByLabelText(/Employee Code/i), {
        target: { value: 'MEERA-01' },
      });
      fireEvent.change(screen.getByLabelText(/Personal PIN/i), {
        target: { value: '1234' },
      });
      fireEvent.submit(screen.getByRole('form', { name: /Staff Login Form/i }));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/staff');
      });

      expect(screen.getByText(/PIN verified! Opening Staff POS Terminal/i)).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(
        screen.queryByRole('status', { name: /Order history mirror warning/i })
      ).not.toBeInTheDocument();
      expect(warnSpy).not.toHaveBeenCalled();

      // Both IndexedDB and localStorage mirror cleared cleanly
      expect((await getOfflineTransactionRecord(orderId)).data?.requiresAuth).toBe(false);
      expect(loadOrderHistory().find((o) => o.id === orderId)?.syncRequiresAuth).toBe(false);
      warnSpy.mockRestore();
    });

    it('2. Successful Staff PIN login stays successful when mirror write fails, surfaces observable warning, preserves IDB clear, and allows StaffPOSWorkspace rehydration', async () => {
      const idbFactory = createInMemoryIDBFactory();
      setGlobalIndexedDB(idbFactory);
      const orderId = '11111111-1111-4111-8111-111111111702';
      const rec = makeStaleAuthRecord(orderId);
      await saveOfflineTransactionRecord(rec);
      addOrderToHistory(offlineRecordToPosOrder(rec));

      mockLoginStaffPinAction.mockResolvedValueOnce({
        success: true,
        staff: {
          id: L1_STAFF_ID,
          fullName: 'Meera Nair',
          employeeCode: 'MEERA-01',
          storeId: L1_STORE_ID,
          role: 'staff',
        },
      });
      mockGetCurrentBillingSessionAction.mockResolvedValue({
        ...ACTIVE_BILLING_RESPONSE,
        data: {
          ...ACTIVE_BILLING_RESPONSE.data,
          store: { id: L1_STORE_ID, name: 'Everytime Creamery' },
          actor: {
            id: L1_STAFF_ID,
            full_name: 'Meera Nair',
            role: 'staff',
            cashier_code: 'MEERA-01',
          },
          active_session: {
            ...ACTIVE_BILLING_RESPONSE.data.active_session,
            store_id: L1_STORE_ID,
            staff_member_id: L1_STAFF_ID,
            staff_member_name: 'Meera Nair',
            cashier_code: 'MEERA-01',
          },
        },
      });

      // Fail localStorage mirror writes during login
      const setItemSpy = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation((key: string) => {
          if (key === ORDER_HISTORY_STORAGE_KEY) {
            const err = new Error('QuotaExceededError');
            err.name = 'QuotaExceededError';
            throw err;
          }
        });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { unmount } = render(<LoginPortal defaultMode="staff" />);
      fireEvent.change(screen.getByLabelText(/Employee Code/i), {
        target: { value: 'MEERA-01' },
      });
      fireEvent.change(screen.getByLabelText(/Personal PIN/i), {
        target: { value: '1234' },
      });
      fireEvent.submit(screen.getByRole('form', { name: /Staff Login Form/i }));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/staff');
      });

      // Login succeeded without showing a login failure alert
      expect(screen.getByText(/PIN verified! Opening Staff POS Terminal/i)).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // Mirror failure is observable in UI warning and console.warn
      const warningEl = screen.getByRole('status', {
        name: /Order history mirror warning/i,
      });
      expect(warningEl).toHaveTextContent(/Local order history mirror storage is full/i);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Staff login order-history mirror write failed'),
        expect.stringContaining('Local order history mirror storage is full')
      );

      // Durable IndexedDB record was NOT undone (auth requirement cleared in IndexedDB)
      const idbRecAfterLogin = (await getOfflineTransactionRecord(orderId)).data!;
      expect(idbRecAfterLogin.state).toBe('PENDING_SYNC');
      expect(idbRecAfterLogin.requiresAuth).toBe(false);

      // Mirror still has stale state because localStorage write failed
      expect(loadOrderHistory().find((o) => o.id === orderId)?.syncRequiresAuth).toBe(true);

      // Restore writable localStorage and verify StaffPOSWorkspace rehydration retries mirror cleanly
      setItemSpy.mockRestore();
      warnSpy.mockRestore();
      unmount();

      render(<StaffPOSWorkspace authenticatedActor={L1_STAFF_ACTOR} />);
      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        const refreshed = loadOrderHistory().find((o) => o.id === orderId);
        expect(refreshed?.syncRequiresAuth).toBe(false);
        expect(refreshed?.lifecycleState).toBe('PENDING_SYNC');
      });
    });
  });

  // =========================================================================
  // Finding 2 — Owner rejection must reach the local history mirror
  // =========================================================================
  describe('Owner rejection mirroring', () => {
    const REJECTED_ID = '11111111-1111-4111-8111-111111111801';

    function buildPendingOwnerReviewOrder(): PosOrder {
      return buildSampleCompletedOrder('#110', {
        id: REJECTED_ID,
        syncStatus: 'PENDING_OWNER_REVIEW',
        lifecycleState: 'PENDING_OWNER_REVIEW',
        delayedReviewStatus: 'PENDING_REVIEW',
        rejectionReason: null,
      });
    }

    function buildRejectedOrder(overrides: Partial<PosOrder> = {}): PosOrder {
      return {
        ...buildPendingOwnerReviewOrder(),
        syncStatus: 'REJECTED',
        lifecycleState: 'MANUAL_REVIEW',
        delayedReviewStatus: 'REJECTED',
        rejectionReason: 'Business date could not be verified at review.',
        manualReviewAudit: [
          {
            timestamp: '2026-12-09T11:00:00.000Z',
            action: 'RECOVERY_DENIED',
            actorRole: 'owner',
            actorId: 'owner-1',
            staffMemberId: null,
            reasonCode: 'OWNER_REJECTED_OFFLINE_ORDER',
            outcome: 'REJECTED',
          },
        ],
        ...overrides,
      };
    }

    it('1. A valid Owner rejection replaces a stale PENDING_OWNER_REVIEW mirror entry and keeps the reason', () => {
      expect(saveOrderHistoryWithStatus([buildPendingOwnerReviewOrder()]).ok).toBe(true);

      const res = syncIndexedDbRecordsToHistoryMirror([buildRejectedOrder()]);
      expect(res.ok).toBe(true);
      expect(res.mergedCount).toBe(1);

      const mirrored = loadOrderHistory().find((o) => o.id === REJECTED_ID)!;
      expect(mirrored.syncStatus).toBe('REJECTED');
      expect(mirrored.lifecycleState).toBe('MANUAL_REVIEW');
      expect(mirrored.delayedReviewStatus).toBe('REJECTED');
      expect(mirrored.rejectionReason).toBe(
        'Business date could not be verified at review.'
      );
      expect(mirrored.manualReviewAudit?.[0]?.reasonCode).toBe(
        'OWNER_REJECTED_OFFLINE_ORDER'
      );
      // Totals stay untouched by the rejection
      expect(mirrored.totalPaise).toBe(15645);
    });

    it('2. A stale PENDING_OWNER_REVIEW snapshot cannot overwrite a rejected mirror entry', () => {
      expect(saveOrderHistoryWithStatus([buildRejectedOrder()]).ok).toBe(true);

      const res = syncIndexedDbRecordsToHistoryMirror([buildPendingOwnerReviewOrder()]);
      expect(res.mergedCount).toBe(0);
      expect(loadOrderHistory()[0].syncStatus).toBe('REJECTED');
      expect(loadOrderHistory()[0].rejectionReason).toBe(
        'Business date could not be verified at review.'
      );
    });

    it('3. A finalized order is never regressed to a rejected state', () => {
      const finalized = buildSampleCompletedOrder('#111', {
        id: REJECTED_ID,
        syncStatus: 'SYNCED',
        lifecycleState: 'COMPLETED',
        delayedReviewStatus: 'APPROVED',
      });
      expect(saveOrderHistoryWithStatus([finalized]).ok).toBe(true);

      const res = syncIndexedDbRecordsToHistoryMirror([buildRejectedOrder()]);
      expect(res.mergedCount).toBe(0);
      expect(loadOrderHistory()[0].syncStatus).toBe('SYNCED');
      expect(loadOrderHistory()[0].lifecycleState).toBe('COMPLETED');
    });

    it('4. A rejected order is never promoted to a finalized state', () => {
      expect(saveOrderHistoryWithStatus([buildRejectedOrder()]).ok).toBe(true);

      const res = syncIndexedDbRecordsToHistoryMirror([
        buildRejectedOrder({
          syncStatus: 'SYNCED',
          lifecycleState: 'COMPLETED',
          delayedReviewStatus: undefined,
          rejectionReason: null,
        }),
      ]);
      expect(res.mergedCount).toBe(0);
      expect(loadOrderHistory()[0].syncStatus).toBe('REJECTED');
    });
  });

  // =========================================================================
  // Finding 1 — Token sequence watermark persistence
  // =========================================================================
  describe('Token sequence watermark', () => {
    it('persists the issued sequence and restores it monotonically after a reload reset', async () => {
      setGlobalIndexedDB(createInMemoryIDBFactory());
      resetSessionTokenCounter(1);

      expect(await persistTokenSeqWatermark(3)).toBe(true);

      resetSessionTokenCounter(1);
      expect(await restoreTokenSeqWatermark()).toBe(3);
      expect(getNextToken().tokenNumber).toBe(4);
    });

    it('never decreases an already higher in-memory counter', () => {
      resetSessionTokenCounter(10);
      applyTokenSeqWatermark(5);
      expect(getNextToken().tokenNumber).toBe(10);
    });
  });
});
