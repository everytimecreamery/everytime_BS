import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Server-action mocks for testing real `recoverManualReviewOrderAction` and
// `lookupOrderSyncStatusAction`
// ---------------------------------------------------------------------------
const mockRequireStaff = vi.fn();
const mockAdminFrom = vi.fn();
const mockAdminRpc = vi.fn();
const mockSupabaseFrom = vi.fn();
const mockSupabaseRpc = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    getAll: () => [],
    get: () => undefined,
  })),
}));

vi.mock('@/lib/auth/rbac', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/rbac')>(
    '@/lib/auth/rbac'
  );
  return {
    ...actual,
    requireStaff: (...args: unknown[]) => mockRequireStaff(...args),
  };
});

vi.mock('@/lib/supabase/server', () => ({
  createServerAdminClient: vi.fn(() => ({
    from: (...args: unknown[]) => mockAdminFrom(...args),
    rpc: (...args: unknown[]) => mockAdminRpc(...args),
  })),
}));

vi.mock('@/utils/supabase/server', () => ({
  createClient: vi.fn(() => ({
    from: (...args: unknown[]) => mockSupabaseFrom(...args),
    rpc: (...args: unknown[]) => mockSupabaseRpc(...args),
  })),
}));

import {
  AuthenticationRequiredError,
  ForbiddenRoleError,
} from '@/lib/auth/rbac';
import {
  lookupOrderSyncStatusAction,
  recoverManualReviewOrderAction,
} from '@/app/actions/orders';
import { classifySyncError } from '@/lib/supabase/orders';
import {
  buildOfflineTransactionRecord,
  getOfflineTransactionRecord,
  mergeManualReviewAuditEntries,
  offlineRecordToPosOrder,
  recoverInterruptedSyncingTransactions,
  saveOfflineTransactionRecord,
  transitionOfflineTransactionRecord,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import {
  assertValidTransactionTransition,
  canActorRecoverManualReviewOrder,
  isAutoSyncEligibleState,
} from '@/lib/offline/stateMachine';
import {
  recoverManualReviewTransaction,
  runOfflineSyncBatch,
  SYNC_LEASE_STORAGE_KEY,
  type SyncActorContext,
} from '@/lib/offline/syncEngine';
import {
  addOrderToHistory,
  clearOrderHistory,
  loadOrderHistory,
  shouldSyncIndexedDbOrderToHistoryMirror,
} from '@/lib/pos/orderHistory';
import type { PosOrder } from '@/lib/pos/order';

const STORE_A_ID = '00000000-0000-4000-8000-000000000001';
const STORE_B_ID = '00000000-0000-4000-8000-000000000099';
const TERMINAL_ID = '00000000-0000-4000-8000-000000000002';
const BILLING_SESSION_ID = '55555555-5555-4555-8555-555555555551';
const STAFF_A_ID = '44444444-4444-4444-8444-444444444441';
const STAFF_B_ID = '44444444-4444-4444-8444-444444444442';
const SUPABASE_STAFF_A_UID = '77777777-7777-4777-8777-777777777701';
const SUPABASE_STAFF_B_UID = '77777777-7777-4777-8777-777777777702';
const OWNER_USER_ID = '99999999-9999-4999-8999-999999999901';
const ORDER_UUID = '11111111-1111-4111-8111-111111111301';

// ---------------------------------------------------------------------------
// Real IndexedDB harness (in-memory IDBFactory shim matching Phase 3 suite)
// ---------------------------------------------------------------------------
function createInMemoryIDBFactory() {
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

  function fireAsync(fn: () => void) {
    queueMicrotask(fn);
  }

  function makeRequest<T = unknown>() {
    return {
      result: undefined as T,
      error: null as unknown,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
    };
  }

  function buildStoreWrapper(storeMeta: {
    keyPath: string;
    rows: Map<string, unknown>;
    indexes: Set<string>;
  }) {
    return {
      keyPath: storeMeta.keyPath,
      indexNames: {
        contains: (name: string) => storeMeta.indexes.has(name),
      },
      createIndex: (name: string) => {
        storeMeta.indexes.add(name);
        return {};
      },
      put: (value: Record<string, unknown>) => {
        const req = makeRequest();
        fireAsync(() => {
          const key = String(value[storeMeta.keyPath]);
          storeMeta.rows.set(key, structuredClone(value));
          req.result = key;
          req.onsuccess?.(new Event('success'));
        });
        return req;
      },
      get: (key: string) => {
        const req = makeRequest();
        fireAsync(() => {
          const val = storeMeta.rows.get(String(key));
          req.result = val === undefined ? undefined : structuredClone(val);
          req.onsuccess?.(new Event('success'));
        });
        return req;
      },
      getAll: () => {
        const req = makeRequest<unknown[]>();
        fireAsync(() => {
          req.result = Array.from(storeMeta.rows.values()).map((v) =>
            structuredClone(v)
          );
          req.onsuccess?.(new Event('success'));
        });
        return req;
      },
      delete: (key: string) => {
        const req = makeRequest();
        fireAsync(() => {
          storeMeta.rows.delete(String(key));
          req.onsuccess?.(new Event('success'));
        });
        return req;
      },
      clear: () => {
        const req = makeRequest();
        fireAsync(() => {
          storeMeta.rows.clear();
          req.onsuccess?.(new Event('success'));
        });
        return req;
      },
    };
  }

  return {
    open: (name: string, version = 1) => {
      const req = makeRequest<Record<string, unknown>>();
      fireAsync(() => {
        let dbMeta = databases.get(name);
        const oldVersion = dbMeta?.version ?? 0;
        if (!dbMeta) {
          dbMeta = { version, stores: new Map() };
          databases.set(name, dbMeta);
        }

        const dbProxy: Record<string, unknown> = {
          name,
          version,
          objectStoreNames: {
            contains: (storeName: string) => dbMeta!.stores.has(storeName),
          },
          createObjectStore: (
            storeName: string,
            opts?: { keyPath?: string }
          ) => {
            const meta = {
              keyPath: opts?.keyPath || 'id',
              rows: new Map<string, unknown>(),
              indexes: new Set<string>(),
            };
            dbMeta!.stores.set(storeName, meta);
            return buildStoreWrapper(meta);
          },
          transaction: (storeNames: string | string[]) => {
            const names = Array.isArray(storeNames)
              ? storeNames
              : [storeNames];
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null as ((ev: Event) => void) | null,
              onerror: null as ((ev: Event) => void) | null,
              onabort: null as ((ev: Event) => void) | null,
              objectStore: (storeName: string) => {
                if (!names.includes(storeName)) {
                  throw new Error(`Store ${storeName} not in transaction`);
                }
                const meta = dbMeta!.stores.get(storeName);
                if (!meta) throw new Error(`Missing store ${storeName}`);
                return buildStoreWrapper(meta);
              },
            };
            setTimeout(() => {
              (tx.oncomplete as ((ev: Event) => void) | null)?.(
                new Event('complete')
              );
            }, 0);
            return tx;
          },
          close: () => { },
        };

        req.result = dbProxy;
        if (oldVersion < version) {
          dbMeta.version = version;
          const upgradeTx = (dbProxy.transaction as (s: string[]) => unknown)(
            Array.from(dbMeta.stores.keys())
          );
          (req as Record<string, unknown>).transaction = upgradeTx;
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

function makeOrder(overrides: Partial<PosOrder> = {}): PosOrder {
  return {
    id: overrides.id ?? ORDER_UUID,
    token: 'OFF-301',
    status: 'COMPLETED',
    items: [
      {
        lineId: 'item-1',
        productId: '22222222-2222-4222-8222-222222222222',
        productName: 'Belgian Dark Scoop',
        unitPricePaise: 15000,
        quantity: 2,
        lineTotalPaise: 30000,
      },
    ],
    subtotalPaise: 30000,
    discountPaise: 0,
    taxPreviewPaise: 1500,
    cgstPaise: 750,
    sgstPaise: 750,
    totalPaise: 31500,
    totalPayablePaise: 31500,
    totalQuantity: 2,
    discount: { type: 'none', percent: 0 },
    taxConfig: { ratePercent: 5, isProvisional: true },
    paymentStatus: 'PAID',
    paymentMethod: 'CASH',
    tenderedPaise: 35000,
    changePaise: 3500,
    createdAt: '2026-12-09T09:00:00.000Z',
    updatedAt: '2026-12-09T09:01:00.000Z',
    completedAt: '2026-12-09T09:01:00.000Z',
    businessDate: '2026-12-09',
    storeId: STORE_A_ID,
    terminalId: TERMINAL_ID,
    billingSessionId: BILLING_SESSION_ID,
    staffMemberId: STAFF_A_ID,
    staffMemberName: 'Asha',
    syncStatus: 'SYNC_FAILED',
    lifecycleState: 'MANUAL_REVIEW',
    requiresCashierSwitch: true,
    syncError:
      'Pending offline order OFF-301 was created by Asha. Sign in as Asha or Store Owner to synchronize it.',
    syncErrorKind: 'validation',
    syncRequiresAuth: false,
    ...overrides,
  };
}

function makeManualReviewRecord(
  overrides: Partial<OfflineTransactionRecord> = {},
  orderOverrides: Partial<PosOrder> = {}
): OfflineTransactionRecord {
  const order = makeOrder(orderOverrides);
  const base = buildOfflineTransactionRecord({
    order,
    state: 'MANUAL_REVIEW',
    storeId: order.storeId ?? STORE_A_ID,
    cashierId: order.cashierId ?? null,
    authType: order.cashierId ? 'supabase' : 'staff_pin',
  });
  return {
    ...base,
    ...overrides,
  };
}

function createMemoryHarness(initial: OfflineTransactionRecord[]) {
  const store = new Map(initial.map((r) => [r.localId, structuredClone(r)]));
  const transitions: Array<{ id: string; from: string; to: string }> = [];
  const transitionSpy = vi.fn(
    async (
      id: string,
      nextState: OfflineTransactionRecord['state'],
      patch?: Partial<
        Omit<
          OfflineTransactionRecord,
          'localId' | 'idempotencyKey' | 'schemaVersion' | 'state'
        >
      >
    ) => {
      const cur = store.get(id)!;
      assertValidTransactionTransition(cur.state, nextState, id);
      transitions.push({ id, from: cur.state, to: nextState });
      const mergedAudit = mergeManualReviewAuditEntries(
        cur.manualReviewAudit,
        patch?.manualReviewAudit
      );
      const updated: OfflineTransactionRecord = {
        ...cur,
        ...patch,
        ...(mergedAudit ? { manualReviewAudit: mergedAudit } : {}),
        localId: cur.localId,
        idempotencyKey: cur.idempotencyKey,
        state: nextState,
      };
      store.set(id, updated);
      return updated;
    }
  );

  return {
    store,
    transitions,
    transitionSpy,
    deps: {
      loadTransactions: async () =>
        Array.from(store.values()).map((r) => structuredClone(r)),
      transitionTransaction: transitionSpy,
      recordLastSyncAt: async () => { },
      broadcastUpdate: () => { },
    },
  };
}

interface RecordedTableQuery {
  table: string;
  eqFilters: Array<[string, unknown]>;
}

function mockAdminTablesWithSpy(tables: {
  orders?: { data?: Record<string, unknown> | null; error?: { message: string; code?: string } | null };
  delayed_offline_orders?: {
    data?: Record<string, unknown> | null;
    error?: { message: string; code?: string } | null;
  };
  billing_sessions?: {
    data?: Record<string, unknown> | null;
    error?: { message: string; code?: string } | null;
  };
}) {
  const recordedQueries: RecordedTableQuery[] = [];
  mockAdminFrom.mockImplementation((table: string) => {
    const queryRecord: RecordedTableQuery = { table, eqFilters: [] };
    recordedQueries.push(queryRecord);
    const chain = {
      eq: vi.fn((col: string, val: unknown) => {
        queryRecord.eqFilters.push([col, val]);
        return chain;
      }),
      is: vi.fn(() => chain),
      maybeSingle: vi.fn(async () => {
        const entry =
          table === 'orders'
            ? tables.orders
            : table === 'delayed_offline_orders'
              ? tables.delayed_offline_orders
              : table === 'billing_sessions'
                ? tables.billing_sessions
                : undefined;
        if (entry?.error) {
          return { data: null, error: entry.error };
        }
        const row = entry?.data ?? null;
        if (!row) return { data: null, error: null };
        for (const [col, val] of queryRecord.eqFilters) {
          if (row[col] !== val) {
            return { data: null, error: null };
          }
        }
        return { data: row, error: null };
      }),
    };
    return {
      select: vi.fn().mockReturnValue(chain),
    };
  });
  return recordedQueries;
}

describe('Phase 3.2.2 Task 1.2 Remediation — H-1, L-1, M-1, L-3: Server Store Isolation, Error Hygiene & Attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('H-1: enforces .eq(store_id, storeId) in all 3 privileged queries when payload.storeId is omitted and never leaks cross-store orders/delayed/billing_sessions existence', async () => {
    mockRequireStaff.mockResolvedValue({
      authType: 'supabase',
      user: { id: OWNER_USER_ID },
      profile: {
        id: OWNER_USER_ID,
        store_id: STORE_A_ID,
        role: 'owner',
        full_name: 'Store A Owner',
      },
    });

    // 1. Cross-store orders row + cross-store billing session (payload.storeId OMITTED)
    const queries1 = mockAdminTablesWithSpy({
      orders: {
        data: {
          id: ORDER_UUID,
          store_id: STORE_B_ID,
          status: 'COMPLETED',
          total_paise: 31500,
        },
      },
      delayed_offline_orders: { data: null },
      billing_sessions: {
        data: {
          id: BILLING_SESSION_ID,
          store_id: STORE_B_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: STAFF_A_ID,
          started_by: null,
          status: 'ACTIVE',
        },
      },
    });

    const resCrossStoreOrder = await recoverManualReviewOrderAction({
      order: makeOrder({ storeId: undefined }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(resCrossStoreOrder.success).toBe(false);
    expect(resCrossStoreOrder.errorCode).toBe('AUTHZ_DENIED');
    expect(resCrossStoreOrder.error).not.toMatch(/another store|store_b|exists/i);
    // Verify store_id filter was applied directly in ALL 3 database queries!
    expect(queries1.map((q) => q.table)).toEqual([
      'orders',
      'delayed_offline_orders',
      'billing_sessions',
    ]);
    for (const q of queries1) {
      expect(q.eqFilters).toContainEqual(['store_id', STORE_A_ID]);
    }
    expect(mockAdminRpc).not.toHaveBeenCalled();
    expect(mockSupabaseRpc).not.toHaveBeenCalled();

    // 2. Cross-store delayed_offline_orders row (payload.storeId OMITTED)
    const queries2 = mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: {
        data: {
          id: ORDER_UUID,
          store_id: STORE_B_ID,
          review_status: 'PENDING_REVIEW',
        },
      },
      billing_sessions: {
        data: {
          id: BILLING_SESSION_ID,
          store_id: STORE_B_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: STAFF_A_ID,
          started_by: null,
          status: 'ACTIVE',
        },
      },
    });

    const resCrossStoreDelayed = await recoverManualReviewOrderAction({
      order: makeOrder({ storeId: undefined }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(resCrossStoreDelayed.success).toBe(false);
    expect(resCrossStoreDelayed.errorCode).toBe('AUTHZ_DENIED');
    expect(queries2[1]?.eqFilters).toContainEqual(['store_id', STORE_A_ID]);

    // 3. Record genuinely not found in any store
    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: { data: null },
      billing_sessions: { data: null },
    });

    const resNotFound = await recoverManualReviewOrderAction({
      order: makeOrder({ storeId: undefined }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    // External error for cross-store order, cross-store delayed order, and not-found MUST be identical!
    expect(resNotFound.success).toBe(false);
    expect(resNotFound.errorCode).toBe('AUTHZ_DENIED');
    expect(resCrossStoreOrder.error).toBe(resNotFound.error);
    expect(resCrossStoreDelayed.error).toBe(resNotFound.error);
  });

  it('H-1: fails closed when authenticated server session has missing store assignment', async () => {
    mockRequireStaff.mockResolvedValue({
      authType: 'supabase',
      user: { id: OWNER_USER_ID },
      profile: {
        id: OWNER_USER_ID,
        store_id: null,
        role: 'owner',
        full_name: 'Owner Without Store',
      },
    });

    const res = await recoverManualReviewOrderAction({
      order: makeOrder(),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('AUTHZ_DENIED');
    expect(mockAdminFrom).not.toHaveBeenCalled();
  });

  it('L-1: sanitizes raw PostgREST and SQL errors on privileged queries without leaking internal DB details', async () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => { });
    mockRequireStaff.mockResolvedValue({
      authType: 'supabase',
      user: { id: OWNER_USER_ID },
      profile: {
        id: OWNER_USER_ID,
        store_id: STORE_A_ID,
        role: 'owner',
        full_name: 'Store Owner',
      },
    });

    // 1. orders query PostgREST error
    mockAdminTablesWithSpy({
      orders: {
        error: {
          code: 'PGRST204',
          message: 'column "public.orders.secret_col" does not exist in schema "public"',
        },
      },
    });

    const res1 = await recoverManualReviewOrderAction({
      order: makeOrder(),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(res1.success).toBe(false);
    expect(res1.errorCode).toBe('INTERNAL_ERROR');
    expect(res1.error).not.toMatch(/PGRST204|secret_col|public\.orders|schema/i);

    // 2. billing_sessions query SQL error
    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: { data: null },
      billing_sessions: {
        error: {
          code: '42501',
          message: 'permission denied for relation "billing_sessions"',
        },
      },
    });

    const res2 = await recoverManualReviewOrderAction({
      order: makeOrder(),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(res2.success).toBe(false);
    expect(res2.errorCode).toBe('INTERNAL_ERROR');
    expect(res2.error).not.toMatch(/permission denied|relation|billing_sessions/i);

    // 3. lookupOrderSyncStatusAction sanitizes raw DB errors too
    mockSupabaseFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: null,
              error: {
                code: '42P01',
                message: 'relation "public.orders" does not exist',
              },
            }),
          }),
        }),
      }),
    });

    const res3 = await lookupOrderSyncStatusAction(ORDER_UUID);
    expect(res3.success).toBe(false);
    expect(res3.errorCode).toBe('INTERNAL_ERROR');
    expect(res3.error).not.toMatch(/42P01|public\.orders|relation/i);

    expect(consoleErrSpy).toHaveBeenCalled();
    consoleErrSpy.mockRestore();
  });

  it('L-3: rejects Owner recovery when client-provided staffMemberId conflicts with non-null server billing_sessions.staff_member_id, and preserves authoritative server value when omitted', async () => {
    mockRequireStaff.mockResolvedValue({
      authType: 'supabase',
      user: { id: OWNER_USER_ID },
      profile: {
        id: OWNER_USER_ID,
        store_id: STORE_A_ID,
        role: 'owner',
        full_name: 'Store Owner',
      },
    });

    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: { data: null },
      billing_sessions: {
        data: {
          id: BILLING_SESSION_ID,
          store_id: STORE_A_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: STAFF_A_ID, // Server truth
          started_by: null,
          status: 'STOPPED',
        },
      },
    });

    // Conflicting client staffMemberId (STAFF_B_ID !== STAFF_A_ID) MUST fail closed even for Owner!
    const conflictRes = await recoverManualReviewOrderAction({
      order: makeOrder({ staffMemberId: STAFF_B_ID }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      staffMemberId: STAFF_B_ID,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(conflictRes.success).toBe(false);
    expect(conflictRes.errorCode).toBe('AUTHZ_DENIED');
    expect(mockSupabaseRpc).not.toHaveBeenCalled();

    // Legitimate Owner recovery when client omits staffMemberId -> uses authoritative billing_sessions.staff_member_id
    mockSupabaseRpc.mockResolvedValueOnce({
      data: {
        order_id: ORDER_UUID,
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
      },
      error: null,
    });

    const validOwnerRes = await recoverManualReviewOrderAction({
      order: makeOrder({ staffMemberId: null }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(validOwnerRes.success).toBe(true);
    expect(validOwnerRes.data?.recovery_reason_source).toBe('client_advisory');
    expect(validOwnerRes.data?.recovery_reason_server_verified).toBe(false);
    expect(mockSupabaseRpc).toHaveBeenCalledWith(
      'complete_pos_checkout',
      expect.objectContaining({
        p_staff_member_id: STAFF_A_ID,
        p_submission_mode: 'OFFLINE_SYNC',
        p_live_checkout_token: null,
      })
    );
  });

  it('M-1: untrusted client recoveryContext cannot override server REJECTED delayed order or non-completed orders row', async () => {
    mockRequireStaff.mockResolvedValue({
      authType: 'supabase',
      user: { id: OWNER_USER_ID },
      profile: {
        id: OWNER_USER_ID,
        store_id: STORE_A_ID,
        role: 'owner',
        full_name: 'Store Owner',
      },
    });

    // Server truth: delayed order was REJECTED by Owner, even though client claims requiresCashierSwitch=true
    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: {
        data: {
          id: ORDER_UUID,
          store_id: STORE_A_ID,
          review_status: 'REJECTED',
          rejection_reason: 'Duplicate cash entry',
        },
      },
    });

    const rejectedRes = await recoverManualReviewOrderAction({
      order: makeOrder(),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(rejectedRes.success).toBe(false);
    expect(rejectedRes.errorCode).toBe('OWNER_REJECTED');
    expect(rejectedRes.error).toMatch(/Owner Rejected: Duplicate cash entry/i);

    // Server truth: orders row exists with VOID status
    mockAdminTablesWithSpy({
      orders: {
        data: {
          id: ORDER_UUID,
          store_id: STORE_A_ID,
          status: 'VOID',
        },
      },
    });

    const voidRes = await recoverManualReviewOrderAction({
      order: makeOrder(),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(voidRes.success).toBe(false);
    expect(voidRes.errorCode).toBe('ORDER_NOT_COMPLETED');
    expect(voidRes.error).toMatch(/non-completed status \(VOID\)/i);
    expect(mockSupabaseRpc).not.toHaveBeenCalled();
  });
});

describe('Phase 3.2.2 Task 1.2 Remediation — M-3: Supabase Staff Recovery Support', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows correct Supabase Staff to recover their own eligible order via server billing_sessions.started_by', async () => {
    mockRequireStaff.mockResolvedValue({
      authType: 'supabase',
      user: { id: SUPABASE_STAFF_A_UID },
      profile: {
        id: SUPABASE_STAFF_A_UID,
        store_id: STORE_A_ID,
        role: 'staff',
        full_name: 'Maya',
      },
    });
    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: { data: null },
      billing_sessions: {
        data: {
          id: BILLING_SESSION_ID,
          store_id: STORE_A_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: null,
          started_by: SUPABASE_STAFF_A_UID,
          status: 'STOPPED',
        },
      },
    });
    mockSupabaseRpc.mockResolvedValueOnce({
      data: {
        order_id: ORDER_UUID,
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
      },
      error: null,
    });

    const order = makeOrder({
      cashierId: SUPABASE_STAFF_A_UID,
      staffMemberId: null,
      staffMemberName: 'Maya',
    });

    const res = await recoverManualReviewOrderAction({
      order,
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      cashierId: SUPABASE_STAFF_A_UID,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(res.success).toBe(true);
    expect(res.data?.review_status).toBe('PENDING_REVIEW');
    expect(mockSupabaseRpc).toHaveBeenCalledWith(
      'complete_pos_checkout',
      expect.objectContaining({
        p_order_id: ORDER_UUID,
        p_cashier_id: SUPABASE_STAFF_A_UID,
        p_submission_mode: 'OFFLINE_SYNC',
        p_live_checkout_token: null,
      })
    );
  });

  it('denies a different Supabase Staff user, missing started_by, and client-forged cashierId', async () => {
    // 1. Different Supabase Staff (started_by belongs to Staff A, caller is Staff B)
    mockRequireStaff.mockResolvedValue({
      authType: 'supabase',
      user: { id: SUPABASE_STAFF_B_UID },
      profile: {
        id: SUPABASE_STAFF_B_UID,
        store_id: STORE_A_ID,
        role: 'staff',
        full_name: 'Kiran',
      },
    });
    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: { data: null },
      billing_sessions: {
        data: {
          id: BILLING_SESSION_ID,
          store_id: STORE_A_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: null,
          started_by: SUPABASE_STAFF_A_UID,
          status: 'STOPPED',
        },
      },
    });

    const diffStaffRes = await recoverManualReviewOrderAction({
      order: makeOrder({ cashierId: null, staffMemberId: null }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });
    expect(diffStaffRes.success).toBe(false);
    expect(diffStaffRes.errorCode).toBe('AUTHZ_DENIED');

    // 2. Missing started_by on billing_sessions -> fails closed
    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: { data: null },
      billing_sessions: {
        data: {
          id: BILLING_SESSION_ID,
          store_id: STORE_A_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: null,
          started_by: null,
          status: 'STOPPED',
        },
      },
    });
    const missingStartedByRes = await recoverManualReviewOrderAction({
      order: makeOrder({ cashierId: null, staffMemberId: null }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });
    expect(missingStartedByRes.success).toBe(false);
    expect(missingStartedByRes.errorCode).toBe('AUTHZ_DENIED');

    // 3. Client-forged cashierId impersonation
    const forgedCashierRes = await recoverManualReviewOrderAction({
      order: makeOrder({ cashierId: SUPABASE_STAFF_A_UID, staffMemberId: null }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      cashierId: SUPABASE_STAFF_A_UID,
      recoveryContext: { requiresCashierSwitch: true },
    });
    expect(forgedCashierRes.success).toBe(false);
    expect(forgedCashierRes.errorCode).toBe('AUTHZ_DENIED');
    expect(mockSupabaseRpc).not.toHaveBeenCalled();

    // 4. ForbiddenRoleError from requireStaff -> AUTHZ_DENIED (not AUTH_REQUIRED)
    mockRequireStaff.mockRejectedValueOnce(new ForbiddenRoleError());
    const forbiddenRes = await recoverManualReviewOrderAction({
      order: makeOrder(),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });
    expect(forbiddenRes.success).toBe(false);
    expect(forbiddenRes.errorCode).toBe('AUTHZ_DENIED');
  });

  it('preserves cashierId through buildOfflineTransactionRecord -> offlineRecordToPosOrder and canActorRecoverManualReviewOrder', () => {
    const order = makeOrder({
      cashierId: SUPABASE_STAFF_A_UID,
      staffMemberId: null,
    });
    const record = buildOfflineTransactionRecord({
      order,
      state: 'MANUAL_REVIEW',
      storeId: STORE_A_ID,
      authType: 'supabase',
    });
    expect(record.cashierRef.cashierId).toBe(SUPABASE_STAFF_A_UID);

    const roundTripped = offlineRecordToPosOrder(record);
    expect(roundTripped.cashierId).toBe(SUPABASE_STAFF_A_UID);
    expect(roundTripped.storeId).toBe(STORE_A_ID);

    expect(
      canActorRecoverManualReviewOrder(roundTripped, {
        role: 'staff',
        authType: 'supabase',
        storeId: STORE_A_ID,
        actorId: SUPABASE_STAFF_A_UID,
      }).allowed
    ).toBe(true);

    expect(
      canActorRecoverManualReviewOrder(roundTripped, {
        role: 'staff',
        authType: 'supabase',
        storeId: STORE_A_ID,
        actorId: SUPABASE_STAFF_B_UID,
      }).allowed
    ).toBe(false);
  });
});

describe('Phase 3.2.2 Task 1.2 Remediation — H-2 & M-2: Authorization Denial vs Session Expiry & Manual Recovery Failure Safety', () => {
  const staffAActor: SyncActorContext = {
    storeId: STORE_A_ID,
    authType: 'staff_pin',
    staffMemberId: STAFF_A_ID,
    role: 'staff',
  };

  it('H-2: distinguishes authorization denials from genuine session expiration in classifySyncError and manual-review recovery', async () => {
    // 1. Authorization denial messages NEVER classify as auth_expired
    const authzMessages = [
      'Unauthorized: Only the original cashier or Store Owner can recover this order.',
      'Unauthorized: Order belongs to another store.',
      'Unauthorized: Original billing session does not exist on server.',
      'Unauthorized: Original billing session not found.',
      'Unauthorized: Store assignment missing.',
      'Unauthorized: Order cashier attribution does not match original billing session.',
      'Ineligible: Order cannot be recovered from manual review.',
      'Manual-review recovery denied: Only the original cashier or Store Owner can recover an eligible order with a verified store billing session.',
    ];
    for (const msg of authzMessages) {
      expect(classifySyncError(msg), msg).toBe('validation');
    }

    // 2. Genuine session expiration messages STILL classify as auth_expired
    const sessionExpiryMessages = [
      'Unauthorized',
      'Unauthorized: Session expired',
      'Authentication required. Please sign in to continue.',
      'Invalid staff session',
      'JWT expired',
    ];
    for (const msg of sessionExpiryMessages) {
      expect(classifySyncError(msg), msg).toBe('auth_expired');
    }

    // 3. Server action returning authorization denial (both with errorCode and message-only fallback)
    //    keeps order in MANUAL_REVIEW, authExpired=false, requiresAuth=false, preserves metadata
    for (const [idx, errMsg] of authzMessages.entries()) {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({ success: true, found: false }),
          recoverManualReviewOrder: vi.fn().mockResolvedValue({
            success: false,
            // Test both structured errorCode (even indices) and message-only classification (odd indices)
            ...(idx % 2 === 0 ? { errorCode: 'AUTHZ_DENIED' as const } : {}),
            error: errMsg,
          }),
        },
      });

      const stored = harness.store.get(ORDER_UUID)!;
      expect(batch.authExpired, errMsg).toBe(false);
      expect(batch.retryableFailureCount, errMsg).toBe(0);
      expect(stored.state, errMsg).toBe('MANUAL_REVIEW');
      expect(stored.requiresAuth, errMsg).toBe(false);
      expect(stored.retryMetadata.nextRetryAt, errMsg).toBeNull();
      expect(stored.requiresCashierSwitch, errMsg).toBe(true);
    }

    // 4. Genuine session expiration during manual-review recovery sets authExpired=true & requiresAuth=true,
    //    while STILL preserving MANUAL_REVIEW and nextRetryAt=null (never becoming auto-retryable)
    const expRec = makeManualReviewRecord();
    const expHarness = createMemoryHarness([expRec]);
    const expBatch = await recoverManualReviewTransaction({
      orderId: ORDER_UUID,
      actor: staffAActor,
      deps: {
        ...expHarness.deps,
        lookupOrderStatus: vi.fn().mockResolvedValue({ success: true, found: false }),
        recoverManualReviewOrder: vi.fn().mockResolvedValue({
          success: false,
          errorCode: 'AUTH_REQUIRED',
          error: 'Authentication required. Please sign in to continue.',
        }),
      },
    });

    const expStored = expHarness.store.get(ORDER_UUID)!;
    expect(expBatch.authExpired).toBe(true);
    expect(expBatch.retryableFailureCount).toBe(0);
    expect(expBatch.results[0]?.outcome).toBe('AUTH_REQUIRED');
    expect(expStored.state).toBe('MANUAL_REVIEW');
    expect(expStored.requiresAuth).toBe(true);
    expect(expStored.retryMetadata.nextRetryAt).toBeNull();
    expect(expStored.requiresCashierSwitch).toBe(true);

    // Confirm background sync does NOT auto-retry it
    const bgSubmit = vi.fn();
    const bgBatch = await runOfflineSyncBatch({
      actor: staffAActor,
      force: true,
      deps: {
        ...expHarness.deps,
        submitOfflineOrder: bgSubmit,
      },
    });
    expect(bgBatch.totalEligible).toBe(0);
    expect(bgSubmit).not.toHaveBeenCalled();
  });

  it('M-2: keeps MANUAL_REVIEW (never RETRYABLE_FAILURE) on failed lookup, thrown lookup, transient network error, and failed recovery submission', async () => {
    // Case A: Pre-flight lookup returns success: false
    {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const recoverMock = vi.fn();

      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({
            success: false,
            found: false,
            error: 'Temporary server connection error while verifying order status. Please retry.',
          }),
          recoverManualReviewOrder: recoverMock,
        },
      });

      const stored = harness.store.get(ORDER_UUID)!;
      expect(recoverMock).not.toHaveBeenCalled();
      expect(batch.retryableFailureCount).toBe(0);
      expect(batch.manualReviewCount).toBe(1);
      expect(stored.state).toBe('MANUAL_REVIEW');
      expect(stored.requiresCashierSwitch).toBe(true);
      expect(stored.retryMetadata.lastTimeoutUncertain).toBe(true);
      expect(stored.retryMetadata.nextRetryAt).toBeNull();
      expect(stored.idempotencyKey).toBe(ORDER_UUID);
      expect(stored.pricingSnapshot.totalPaise).toBe(31500);
      expect(stored.manualReviewAudit?.map((e) => e.action)).toEqual([
        'RECOVERY_ATTEMPT',
        'RECOVERY_DENIED',
      ]);

      // Background sync MUST NOT pick it up
      const bgBatch = await runOfflineSyncBatch({
        actor: staffAActor,
        force: true,
        deps: { ...harness.deps, recoverManualReviewOrder: recoverMock },
      });
      expect(bgBatch.totalEligible).toBe(0);
    }

    // Case B: Pre-flight lookup throws exception
    {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const recoverMock = vi.fn();

      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockRejectedValue(new Error('Failed to fetch')),
          recoverManualReviewOrder: recoverMock,
        },
      });

      const stored = harness.store.get(ORDER_UUID)!;
      expect(recoverMock).not.toHaveBeenCalled();
      expect(batch.retryableFailureCount).toBe(0);
      expect(stored.state).toBe('MANUAL_REVIEW');
      expect(stored.requiresCashierSwitch).toBe(true);
      expect(stored.retryMetadata.lastTimeoutUncertain).toBe(true);
      expect(stored.retryMetadata.nextRetryAt).toBeNull();
    }

    // Case C: Recovery submission returns transient network error on RETRY_LIMIT_EXHAUSTED order
    {
      const rec = makeManualReviewRecord(
        {
          requiresCashierSwitch: false,
          lastError: 'Max automatic retries (10) reached: ETIMEDOUT',
          lastErrorKind: 'network',
        },
        {
          requiresCashierSwitch: false,
          syncError: 'Max automatic retries (10) reached: ETIMEDOUT',
          syncErrorKind: 'network',
        }
      );
      const harness = createMemoryHarness([rec]);

      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({ success: true, found: false }),
          recoverManualReviewOrder: vi.fn().mockResolvedValue({
            success: false,
            error: '503 Service Unavailable',
          }),
        },
      });

      const stored = harness.store.get(ORDER_UUID)!;
      expect(batch.retryableFailureCount).toBe(0);
      expect(stored.state).toBe('MANUAL_REVIEW');
      expect(stored.retryMetadata.nextRetryAt).toBeNull();
      expect(stored.retryMetadata.lastTimeoutUncertain).toBe(true);
      // Preserves RETRY_LIMIT_EXHAUSTED eligibility prefix for a later explicit operator retry
      expect(stored.lastError).toMatch(/^Max automatic retries \(\d+\) reached:/i);
      expect(stored.lastErrorKind).toBe('network');

      // Background sync still does NOT retry it
      const bgSubmit = vi.fn();
      const bgBatch = await runOfflineSyncBatch({
        actor: staffAActor,
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: bgSubmit },
      });
      expect(bgBatch.totalEligible).toBe(0);
      expect(bgSubmit).not.toHaveBeenCalled();
    }
  });

  it('handles all recovery outcomes: RETRY_LIMIT_EXHAUSTED, APPROVED delayed, REJECTED delayed, PENDING_REVIEW delayed, and non-completed existing order', async () => {
    // 1. RETRY_LIMIT_EXHAUSTED recovery -> PENDING_OWNER_REVIEW + RECOVERY_RESOLVED
    {
      const rec = makeManualReviewRecord(
        {
          requiresCashierSwitch: false,
          lastError: 'Max automatic retries (10) reached: Failed to fetch',
          lastErrorKind: 'network',
        },
        {
          requiresCashierSwitch: false,
          syncError: 'Max automatic retries (10) reached: Failed to fetch',
          syncErrorKind: 'network',
        }
      );
      const harness = createMemoryHarness([rec]);
      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({ success: true, found: false }),
          recoverManualReviewOrder: vi.fn().mockResolvedValue({
            success: true,
            orderId: ORDER_UUID,
            delayedReview: true,
            reviewStatus: 'PENDING_REVIEW',
            data: {
              order_id: ORDER_UUID,
              status: 'PENDING_OWNER_REVIEW',
              review_status: 'PENDING_REVIEW',
              delayed_review: true,
              server_received_at: '2026-12-09T11:00:00.000Z',
            },
          }),
        },
      });
      const stored = harness.store.get(ORDER_UUID)!;
      expect(batch.pendingOwnerReviewCount).toBe(1);
      expect(stored.state).toBe('PENDING_OWNER_REVIEW');
      expect(stored.manualReviewAudit?.map((e) => e.action)).toEqual([
        'RECOVERY_ATTEMPT',
        'RECOVERY_RESOLVED',
      ]);
    }

    // 2. APPROVED delayed order via pre-flight lookup -> COMPLETED + RECOVERY_RESOLVED
    {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const recoverMock = vi.fn();
      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({
            success: true,
            found: true,
            location: 'delayed_offline_orders',
            reviewStatus: 'APPROVED',
            data: {
              token_terminal: 'T1',
              token_seq: 42,
              business_date: '2026-12-09',
              reviewed_at: '2026-12-09T11:05:00.000Z',
            },
          }),
          recoverManualReviewOrder: recoverMock,
        },
      });
      const stored = harness.store.get(ORDER_UUID)!;
      expect(recoverMock).not.toHaveBeenCalled();
      expect(batch.syncedCount).toBe(1);
      expect(stored.state).toBe('COMPLETED');
      expect(stored.serverReviewStatus).toBe('APPROVED');
      expect(stored.manualReviewAudit?.some((e) => e.action === 'RECOVERY_RESOLVED')).toBe(true);
    }

    // 3. REJECTED delayed order via pre-flight lookup -> MANUAL_REVIEW + serverReviewStatus=REJECTED
    {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const recoverMock = vi.fn();
      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({
            success: true,
            found: true,
            location: 'delayed_offline_orders',
            reviewStatus: 'REJECTED',
            rejectionReason: 'Cash mismatch',
            data: { rejection_reason: 'Cash mismatch' },
          }),
          recoverManualReviewOrder: recoverMock,
        },
      });
      const stored = harness.store.get(ORDER_UUID)!;
      expect(recoverMock).not.toHaveBeenCalled();
      expect(batch.manualReviewCount).toBe(1);
      expect(stored.state).toBe('MANUAL_REVIEW');
      expect(stored.serverReviewStatus).toBe('REJECTED');
      expect(stored.requiresCashierSwitch).toBe(false);
    }

    // 4. PENDING_REVIEW delayed order via pre-flight lookup -> PENDING_OWNER_REVIEW + RECOVERY_RESOLVED
    {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const recoverMock = vi.fn();
      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({
            success: true,
            found: true,
            location: 'delayed_offline_orders',
            reviewStatus: 'PENDING_REVIEW',
            data: { server_received_at: '2026-12-09T11:10:00.000Z' },
          }),
          recoverManualReviewOrder: recoverMock,
        },
      });
      const stored = harness.store.get(ORDER_UUID)!;
      expect(recoverMock).not.toHaveBeenCalled();
      expect(batch.pendingOwnerReviewCount).toBe(1);
      expect(stored.state).toBe('PENDING_OWNER_REVIEW');
      expect(stored.serverReviewStatus).toBe('PENDING_REVIEW');
      expect(stored.manualReviewAudit?.some((e) => e.action === 'RECOVERY_RESOLVED')).toBe(true);
    }

    // 5. Non-completed existing order in public.orders -> MANUAL_REVIEW, no resubmission
    {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const recoverMock = vi.fn();
      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: staffAActor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({
            success: true,
            found: true,
            location: 'orders',
            status: 'CANCELLED',
            data: { status: 'CANCELLED' },
          }),
          recoverManualReviewOrder: recoverMock,
        },
      });
      const stored = harness.store.get(ORDER_UUID)!;
      expect(recoverMock).not.toHaveBeenCalled();
      expect(batch.manualReviewCount).toBe(1);
      expect(stored.state).toBe('MANUAL_REVIEW');
      expect(stored.lastError).toMatch(/non-completed status \(CANCELLED\)/i);
      expect(stored.requiresCashierSwitch).toBe(false);
    }
  });
});

describe('Phase 3.2.2 Task 1.2 Remediation — L-2, M-4 & Concurrency: Real IndexedDB Audit Persistence, Rehydration Mirror & Locking', () => {
  const originalIdb = (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB;

  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB =
      createInMemoryIDBFactory();
  });

  afterEach(() => {
    (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB = originalIdb;
    localStorage.clear();
  });

  it('L-2: preserves existing audit entries in saveOfflineTransactionRecord, deduplicates actor-aware in real IndexedDB, and appends RECOVERY_RESOLVED on real recovery', async () => {
    const initial = makeManualReviewRecord({
      manualReviewAudit: [
        {
          timestamp: '2026-12-09T09:10:00.000Z',
          action: 'RECOVERY_DENIED',
          actorRole: 'staff',
          actorId: null,
          staffMemberId: STAFF_B_ID,
          outcome: 'Denied',
        },
      ],
    });

    const save1 = await saveOfflineTransactionRecord(initial);
    expect(save1.ok).toBe(true);

    // Actor-aware deduplication: same timestamp/action/outcome by DIFFERENT actor MUST be kept
    const trans1 = await transitionOfflineTransactionRecord(
      ORDER_UUID,
      'MANUAL_REVIEW',
      {
        manualReviewAudit: [
          {
            timestamp: '2026-12-09T09:10:00.000Z',
            action: 'RECOVERY_DENIED',
            actorRole: 'staff',
            actorId: SUPABASE_STAFF_B_UID,
            staffMemberId: null,
            outcome: 'Denied',
          },
          // Exact duplicate of first entry (same actor) MUST be deduplicated
          {
            timestamp: '2026-12-09T09:10:00.000Z',
            action: 'RECOVERY_DENIED',
            actorRole: 'staff',
            actorId: null,
            staffMemberId: STAFF_B_ID,
            outcome: 'Denied',
          },
        ],
      }
    );
    expect(trans1.ok).toBe(true);
    expect(trans1.data?.manualReviewAudit).toHaveLength(2);

    // Calling saveOfflineTransactionRecord with NO audit array MUST preserve existing 2 entries
    const withoutAudit = { ...initial, manualReviewAudit: undefined };
    const save2 = await saveOfflineTransactionRecord(withoutAudit);
    expect(save2.ok).toBe(true);
    expect(save2.data?.manualReviewAudit).toHaveLength(2);

    // Run real recoverManualReviewTransaction backed by real IndexedDB functions (no memory harness!)
    const batch = await recoverManualReviewTransaction({
      orderId: ORDER_UUID,
      actor: {
        storeId: STORE_A_ID,
        authType: 'staff_pin',
        staffMemberId: STAFF_A_ID,
        role: 'staff',
      },
      deps: {
        lookupOrderStatus: vi.fn().mockResolvedValue({ success: true, found: false }),
        recoverManualReviewOrder: vi.fn().mockResolvedValue({
          success: true,
          orderId: ORDER_UUID,
          delayedReview: true,
          reviewStatus: 'PENDING_REVIEW',
          data: {
            order_id: ORDER_UUID,
            status: 'PENDING_OWNER_REVIEW',
            review_status: 'PENDING_REVIEW',
            delayed_review: true,
            server_received_at: '2026-12-09T11:30:00.000Z',
          },
        }),
      },
    });

    expect(batch.pendingOwnerReviewCount).toBe(1);
    const persisted = await getOfflineTransactionRecord(ORDER_UUID);
    expect(persisted.ok).toBe(true);
    expect(persisted.data?.state).toBe('PENDING_OWNER_REVIEW');
    expect(persisted.data?.manualReviewAudit?.map((e) => e.action)).toEqual([
      'RECOVERY_DENIED',
      'RECOVERY_DENIED',
      'RECOVERY_ATTEMPT',
      'RECOVERY_RESOLVED',
    ]);
    expect(persisted.data?.manualReviewAudit?.[3]?.staffMemberId).toBe(STAFF_A_ID);

    // localStorage orderHistory mirror preserves audit entries across addOrderToHistory calls
    const asPosOrder = offlineRecordToPosOrder(persisted.data!);
    addOrderToHistory(asPosOrder);
    addOrderToHistory({ ...asPosOrder, manualReviewAudit: undefined });
    expect(loadOrderHistory()[0]?.manualReviewAudit).toHaveLength(4);
  });

  it('M-4: shouldSyncIndexedDbOrderToHistoryMirror detects lifecycleState and requiresCashierSwitch changes even when both have syncStatus=SYNC_FAILED', () => {
    const staleLocal = makeOrder({
      syncStatus: 'SYNC_FAILED',
      lifecycleState: 'RETRYABLE_FAILURE',
      requiresCashierSwitch: false,
      syncErrorKind: 'network',
    });
    const idbManualReview = makeOrder({
      syncStatus: 'SYNC_FAILED',
      lifecycleState: 'MANUAL_REVIEW',
      requiresCashierSwitch: true,
      syncErrorKind: 'validation',
    });

    expect(
      shouldSyncIndexedDbOrderToHistoryMirror(staleLocal, idbManualReview)
    ).toBe(true);

    // Never downgrades a confirmed SYNCED order to unsynced
    const confirmedLocal = makeOrder({
      syncStatus: 'SYNCED',
      lifecycleState: 'COMPLETED',
    });
    expect(
      shouldSyncIndexedDbOrderToHistoryMirror(confirmedLocal, idbManualReview)
    ).toBe(false);
  });

  it('Concurrency: concurrent recoverManualReviewTransaction calls and multi-tab lease lock prevent duplicate submissions', async () => {
    const rec = makeManualReviewRecord();
    await saveOfflineTransactionRecord(rec);

    let resolveLookup!: (value: { success: boolean; found: boolean }) => void;
    const lookupPromise = new Promise<{ success: boolean; found: boolean }>((r) => {
      resolveLookup = r;
    });

    const lookupMock = vi.fn().mockImplementation(() => lookupPromise);
    const recoverMock = vi.fn().mockResolvedValue({
      success: true,
      orderId: ORDER_UUID,
      delayedReview: true,
      reviewStatus: 'PENDING_REVIEW',
      data: {
        order_id: ORDER_UUID,
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
        server_received_at: '2026-12-09T12:00:00.000Z',
      },
    });

    const actor: SyncActorContext = {
      storeId: STORE_A_ID,
      authType: 'staff_pin',
      staffMemberId: STAFF_A_ID,
      role: 'staff',
    };

    // Launch two concurrent recovery calls simultaneously
    const p1 = recoverManualReviewTransaction({
      orderId: ORDER_UUID,
      actor,
      deps: {
        lookupOrderStatus: lookupMock,
        recoverManualReviewOrder: recoverMock,
      },
    });
    const p2 = recoverManualReviewTransaction({
      orderId: ORDER_UUID,
      actor,
      deps: {
        lookupOrderStatus: lookupMock,
        recoverManualReviewOrder: recoverMock,
      },
    });

    resolveLookup({ success: true, found: false });
    const [r1, r2] = await Promise.all([p1, p2]);

    // Exactly one call acquired the lock and submitted; the second returned lockAcquired=false
    expect([r1.lockAcquired, r2.lockAcquired].sort()).toEqual([false, true]);
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(recoverMock).toHaveBeenCalledTimes(1);

    // Multi-tab lease lock held by another tab blocks recovery cleanly
    const rec2Id = '11111111-1111-4111-8111-111111111302';
    const rec2 = makeManualReviewRecord({}, { id: rec2Id });
    await saveOfflineTransactionRecord(rec2);
    localStorage.setItem(
      SYNC_LEASE_STORAGE_KEY,
      JSON.stringify({ tabId: 'other_tab_xyz', expiresAt: Date.now() + 60_000 })
    );

    const lockedRes = await recoverManualReviewTransaction({
      orderId: rec2Id,
      actor,
      deps: {
        lookupOrderStatus: lookupMock,
        recoverManualReviewOrder: recoverMock,
      },
    });
    expect(lockedRes.lockAcquired).toBe(false);
    expect(lockedRes.executed).toBe(false);
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(recoverMock).toHaveBeenCalledTimes(1);
  });

  it('AuthenticationRequiredError in recoverManualReviewOrderAction returns AUTH_REQUIRED errorCode', async () => {
    mockRequireStaff.mockRejectedValueOnce(new AuthenticationRequiredError());
    const res = await recoverManualReviewOrderAction({
      order: makeOrder(),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      recoveryContext: { requiresCashierSwitch: true },
    });
    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('AUTH_REQUIRED');
  });

  it('Fix 1 (Real IndexedDB): interrupted manual-review recovery in SYNCING returns to MANUAL_REVIEW (never PENDING_SYNC), preserves metadata/audit, and is excluded from auto-sync while ordinary PENDING_SYNC still recovers', async () => {
    const manualMismatchId = '11111111-1111-4111-8111-111111111401';
    const manualRetryLimitId = '11111111-1111-4111-8111-111111111402';
    const ordinaryPendingId = '11111111-1111-4111-8111-111111111403';

    const manualMismatchRec = makeManualReviewRecord(
      {
        manualReviewAudit: [
          {
            timestamp: '2026-12-09T09:05:00.000Z',
            action: 'RECOVERY_DENIED',
            actorRole: 'staff',
            actorId: null,
            staffMemberId: STAFF_B_ID,
            outcome: 'Wrong cashier',
          },
        ],
      },
      { id: manualMismatchId, requiresCashierSwitch: true }
    );
    const manualRetryLimitRec = makeManualReviewRecord(
      {
        requiresCashierSwitch: false,
        lastError: 'Max automatic retries (10) reached: ETIMEDOUT',
        lastErrorKind: 'network',
      },
      {
        id: manualRetryLimitId,
        requiresCashierSwitch: false,
        syncError: 'Max automatic retries (10) reached: ETIMEDOUT',
        syncErrorKind: 'network',
      }
    );
    const ordinaryPendingRec = buildOfflineTransactionRecord({
      order: makeOrder({
        id: ordinaryPendingId,
        syncStatus: 'PENDING_SYNC',
        lifecycleState: 'PENDING_SYNC',
        requiresCashierSwitch: false,
        syncError: null,
        syncErrorKind: undefined,
      }),
      state: 'PENDING_SYNC',
      storeId: STORE_A_ID,
      authType: 'staff_pin',
    });

    await saveOfflineTransactionRecord(manualMismatchRec);
    await saveOfflineTransactionRecord(manualRetryLimitRec);
    await saveOfflineTransactionRecord(ordinaryPendingRec);

    // Simulate explicit manual-review recovery starting and persisting SYNCING before a tab crash/reload
    const t1 = await transitionOfflineTransactionRecord(manualMismatchId, 'SYNCING', {
      syncOriginState: 'MANUAL_REVIEW',
      requiresCashierSwitch: true,
      manualReviewAudit: [
        {
          timestamp: '2026-12-09T10:00:00.000Z',
          action: 'RECOVERY_ATTEMPT',
          actorRole: 'staff',
          actorId: null,
          staffMemberId: STAFF_A_ID,
          reasonCode: 'CASHIER_MISMATCH',
        },
      ],
    });
    expect(t1.ok).toBe(true);
    expect(t1.data?.state).toBe('SYNCING');
    expect(t1.data?.syncOriginState).toBe('MANUAL_REVIEW');

    // Even without explicitly passing syncOriginState in patch, transitionOfflineTransactionRecord records it from existing.state
    const t2 = await transitionOfflineTransactionRecord(manualRetryLimitId, 'SYNCING', {
      manualReviewAudit: [
        {
          timestamp: '2026-12-09T10:01:00.000Z',
          action: 'RECOVERY_ATTEMPT',
          actorRole: 'staff',
          actorId: null,
          staffMemberId: STAFF_A_ID,
          reasonCode: 'RETRY_LIMIT_EXHAUSTED',
        },
      ],
    });
    expect(t2.ok).toBe(true);
    expect(t2.data?.syncOriginState).toBe('MANUAL_REVIEW');

    const t3 = await transitionOfflineTransactionRecord(ordinaryPendingId, 'SYNCING');
    expect(t3.ok).toBe(true);
    expect(t3.data?.syncOriginState).toBe('OUTBOX');

    // Simulate browser reload / crash recovery
    const recoveryRes = await recoverInterruptedSyncingTransactions();
    expect(recoveryRes.ok).toBe(true);
    expect(recoveryRes.data).toHaveLength(3);

    // 1. CASHIER_MISMATCH manual-review order returned to MANUAL_REVIEW (never PENDING_SYNC)
    const afterMismatch = (await getOfflineTransactionRecord(manualMismatchId)).data!;
    expect(afterMismatch.state).toBe('MANUAL_REVIEW');
    expect(afterMismatch.syncOriginState).toBeNull();
    expect(afterMismatch.idempotencyKey).toBe(manualMismatchId);
    expect(afterMismatch.pricingSnapshot.totalPaise).toBe(31500);
    expect(afterMismatch.requiresCashierSwitch).toBe(true);
    expect(afterMismatch.retryMetadata.nextRetryAt).toBeNull();
    expect(afterMismatch.retryMetadata.lastTimeoutUncertain).toBe(true);
    expect(afterMismatch.manualReviewAudit?.map((e) => e.action)).toEqual([
      'RECOVERY_DENIED',
      'RECOVERY_ATTEMPT',
      'RECOVERY_DENIED',
    ]);
    expect(isAutoSyncEligibleState(afterMismatch.state)).toBe(false);

    // 2. RETRY_LIMIT_EXHAUSTED manual-review order returned to MANUAL_REVIEW and preserved eligibility prefix
    const afterRetryLimit = (await getOfflineTransactionRecord(manualRetryLimitId)).data!;
    expect(afterRetryLimit.state).toBe('MANUAL_REVIEW');
    expect(afterRetryLimit.syncOriginState).toBeNull();
    expect(afterRetryLimit.retryMetadata.nextRetryAt).toBeNull();
    expect(afterRetryLimit.retryMetadata.lastTimeoutUncertain).toBe(true);
    expect(afterRetryLimit.lastError).toMatch(/^Max automatic retries \(\d+\) reached:/i);
    expect(isAutoSyncEligibleState(afterRetryLimit.state)).toBe(false);

    // 3. Ordinary interrupted PENDING_SYNC order still returned to PENDING_SYNC
    const afterOrdinary = (await getOfflineTransactionRecord(ordinaryPendingId)).data!;
    expect(afterOrdinary.state).toBe('PENDING_SYNC');
    expect(afterOrdinary.retryMetadata.lastTimeoutUncertain).toBe(true);
    expect(isAutoSyncEligibleState(afterOrdinary.state)).toBe(true);

    // 4. Background sync MUST NOT automatically submit either interrupted MANUAL_REVIEW record
    const lookupMock = vi.fn().mockResolvedValue({ success: true, found: false });
    const submitMock = vi.fn().mockResolvedValue({
      success: true,
      orderId: ordinaryPendingId,
      delayedReview: true,
      reviewStatus: 'PENDING_REVIEW',
      data: {
        order_id: ordinaryPendingId,
        status: 'PENDING_OWNER_REVIEW',
        review_status: 'PENDING_REVIEW',
        delayed_review: true,
        server_received_at: '2026-12-09T12:15:00.000Z',
      },
    });
    const bgBatch = await runOfflineSyncBatch({
      actor: {
        storeId: STORE_A_ID,
        authType: 'staff_pin',
        staffMemberId: STAFF_A_ID,
        role: 'staff',
      },
      force: true,
      deps: {
        lookupOrderStatus: lookupMock,
        submitOfflineOrder: submitMock,
      },
    });
    expect(bgBatch.totalEligible).toBe(1);
    expect(bgBatch.results.map((r) => r.localId)).toEqual([ordinaryPendingId]);
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect((await getOfflineTransactionRecord(manualMismatchId)).data?.state).toBe(
      'MANUAL_REVIEW'
    );
    expect((await getOfflineTransactionRecord(manualRetryLimitId)).data?.state).toBe(
      'MANUAL_REVIEW'
    );
  });
});

describe('Phase 3.2.2 Task 1.2 Final Remediation — Fix 2 & Fix 3: RPC Authz Classification, Sanitization & PIN Staff started_by Check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Fix 2: classifies all Migration 18 delegated RPC authorization errors as AUTHZ_DENIED (never AUTH_REQUIRED/auth_expired), keeps genuine session expiry distinct, and sanitizes unknown PostgreSQL errors', async () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    mockRequireStaff.mockResolvedValue({
      authType: 'supabase',
      user: { id: OWNER_USER_ID },
      profile: {
        id: OWNER_USER_ID,
        store_id: STORE_A_ID,
        role: 'owner',
        full_name: 'Store Owner',
      },
    });
    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: { data: null },
      billing_sessions: {
        data: {
          id: BILLING_SESSION_ID,
          store_id: STORE_A_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: null,
          started_by: null,
          status: 'STOPPED',
        },
      },
    });

    // 1. All Migration 18 RPC authorization/scope errors MUST return AUTHZ_DENIED + uniform message
    const rpcAuthzMessages = [
      'Unauthorized: Cashier profile is not assigned to a store.',
      'Unauthorized: Submitted staff_member_id does not match existing completed order attribution.',
      'Unauthorized: Submitted staff_member_id does not match existing delayed order attribution.',
      `Unauthorized: Terminal ${TERMINAL_ID} does not belong to cashier's assigned store.`,
      'Unauthorized: Selected staff member does not belong to this store.',
      'Unauthorized: Staff member does not belong to this store.',
    ];

    for (const rpcMsg of rpcAuthzMessages) {
      // Client fallback classifier must also classify as 'validation' (never 'auth_expired')
      expect(classifySyncError(rpcMsg), rpcMsg).toBe('validation');

      mockSupabaseRpc.mockResolvedValueOnce({
        data: null,
        error: { message: rpcMsg },
      });

      const res = await recoverManualReviewOrderAction({
        order: makeOrder({ staffMemberId: null }),
        method: 'CASH',
        tenderedPaise: 35000,
        changePaise: 3500,
        recoveryContext: { requiresCashierSwitch: true },
      });

      expect(res.success, rpcMsg).toBe(false);
      expect(res.errorCode, rpcMsg).toBe('AUTHZ_DENIED');
      expect(res.error, rpcMsg).toMatch(/Manual-review recovery denied/i);
      expect(res.error, rpcMsg).not.toContain(TERMINAL_ID);

      // Verify syncEngine treats even message-only fallback as authz denial (authExpired=false, MANUAL_REVIEW)
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: {
          storeId: STORE_A_ID,
          authType: 'staff_pin',
          staffMemberId: STAFF_A_ID,
          role: 'staff',
        },
        deps: {
          ...harness.deps,
          lookupOrderStatus: vi.fn().mockResolvedValue({ success: true, found: false }),
          recoverManualReviewOrder: vi.fn().mockResolvedValue({
            success: false,
            error: rpcMsg,
          }),
        },
      });
      expect(batch.authExpired, rpcMsg).toBe(false);
      expect(harness.store.get(ORDER_UUID)?.state, rpcMsg).toBe('MANUAL_REVIEW');
      expect(harness.store.get(ORDER_UUID)?.requiresAuth, rpcMsg).toBe(false);
    }

    // 2. Genuine session expiration from RPC MUST remain AUTH_REQUIRED / auth_expired
    const rpcSessionExpiredMessages = [
      'Unauthorized: POS checkout requires a valid authenticated cashier session.',
      'Unauthorized',
      'JWT expired',
    ];
    for (const expMsg of rpcSessionExpiredMessages) {
      expect(classifySyncError(expMsg), expMsg).toBe('auth_expired');
      mockSupabaseRpc.mockResolvedValueOnce({
        data: null,
        error: { message: expMsg },
      });
      const res = await recoverManualReviewOrderAction({
        order: makeOrder({ staffMemberId: null }),
        method: 'CASH',
        tenderedPaise: 35000,
        changePaise: 3500,
        recoveryContext: { requiresCashierSwitch: true },
      });
      expect(res.success, expMsg).toBe(false);
      expect(res.errorCode, expMsg).toBe('AUTH_REQUIRED');
    }

    // 3. Unknown / unlisted PostgreSQL & PostgREST internal errors MUST be sanitized (allowlist-based)
    const unknownPgErrors = [
      'deadlock detected',
      'could not serialize access due to concurrent update',
      'null value in column "cashier_id" of relation "delayed_offline_orders" violates not-null constraint',
      'invalid input value for enum public.order_status: "BOGUS"',
      'function public.complete_pos_checkout(uuid) does not exist',
      'PGRST116: JSON object requested, multiple (or no) rows returned',
      'unexpected internal pg error referencing secret_schema.internal_table',
    ];
    for (const pgErr of unknownPgErrors) {
      mockSupabaseRpc.mockResolvedValueOnce({
        data: null,
        error: { message: pgErr },
      });
      const res = await recoverManualReviewOrderAction({
        order: makeOrder({ staffMemberId: null }),
        method: 'CASH',
        tenderedPaise: 35000,
        changePaise: 3500,
        recoveryContext: { requiresCashierSwitch: true },
      });
      expect(res.success, pgErr).toBe(false);
      expect(res.errorCode, pgErr).toBe('INTERNAL_ERROR');
      expect(res.error, pgErr).not.toMatch(
        /deadlock|serialize|cashier_id|delayed_offline_orders|order_status|complete_pos_checkout|PGRST116|secret_schema|internal_table|relation|column|enum/i
      );
    }

    consoleErrSpy.mockRestore();
  });

  it('Fix 3: fails closed for PIN Staff when billing_sessions has matching staff_member_id but non-null started_by', async () => {
    mockRequireStaff.mockResolvedValue({
      authType: 'staff_pin',
      user: { id: STAFF_A_ID },
      profile: {
        id: STAFF_A_ID,
        store_id: STORE_A_ID,
        role: 'staff',
        full_name: 'Asha',
      },
      staffSession: {
        sessionId: 'sess-a',
        tokenHash: 'hash-a',
        staffMemberId: STAFF_A_ID,
        storeId: STORE_A_ID,
        fullName: 'Asha',
        employeeCode: 'ASHA-01',
        role: 'staff',
        expiresAt: '2026-12-09T23:00:00.000Z',
      },
    });

    mockAdminTablesWithSpy({
      orders: { data: null },
      delayed_offline_orders: { data: null },
      billing_sessions: {
        data: {
          id: BILLING_SESSION_ID,
          store_id: STORE_A_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: STAFF_A_ID, // Matches PIN Staff A
          started_by: SUPABASE_STAFF_A_UID, // Non-null: session was started by Supabase user!
          status: 'STOPPED',
        },
      },
    });

    const res = await recoverManualReviewOrderAction({
      order: makeOrder({ cashierId: null, staffMemberId: STAFF_A_ID }),
      method: 'CASH',
      tenderedPaise: 35000,
      changePaise: 3500,
      staffMemberId: STAFF_A_ID,
      recoveryContext: { requiresCashierSwitch: true },
    });

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('AUTHZ_DENIED');
    expect(res.error).toMatch(/Manual-review recovery denied/i);
    expect(mockAdminRpc).not.toHaveBeenCalled();
    expect(mockSupabaseRpc).not.toHaveBeenCalled();
  });
});
