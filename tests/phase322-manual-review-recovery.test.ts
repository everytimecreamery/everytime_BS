import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Server-action mocks for testing real `recoverManualReviewOrderAction` RBAC
// ---------------------------------------------------------------------------
const mockRequireStaff = vi.fn();
const mockAdminFrom = vi.fn();
const mockAdminRpc = vi.fn();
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
    rpc: (...args: unknown[]) => mockSupabaseRpc(...args),
  })),
}));

import { AuthenticationRequiredError } from '@/lib/auth/rbac';
import { recoverManualReviewOrderAction } from '@/app/actions/orders';
import {
  assertValidTransactionTransition,
  canActorRecoverManualReviewOrder,
  canTransitionTransactionState,
  classifyManualReviewRecoveryEligibility,
  isAutoSyncEligibleState,
  mapOrderToLifecycleState,
  summarizeOrderLifecycleCounts,
} from '@/lib/offline/stateMachine';
import {
  buildOfflineTransactionRecord,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import {
  recoverManualReviewTransaction,
  runOfflineSyncBatch,
  type SyncActorContext,
} from '@/lib/offline/syncEngine';
import { isAutoRetryableOfflineOrder } from '@/lib/pos/orderHistory';
import type { PosOrder } from '@/lib/pos/order';

const STORE_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_STORE_ID = '00000000-0000-4000-8000-000000000099';
const TERMINAL_ID = '00000000-0000-4000-8000-000000000002';
const BILLING_SESSION_ID = '55555555-5555-4555-8555-555555555551';
const STAFF_A_ID = '44444444-4444-4444-8444-444444444441';
const STAFF_B_ID = '44444444-4444-4444-8444-444444444442';
const OWNER_USER_ID = '99999999-9999-4999-8999-999999999901';
const ORDER_UUID = '11111111-1111-4111-8111-111111111101';

function makeOrder(overrides: Partial<PosOrder> = {}): PosOrder {
  return {
    id: overrides.id ?? ORDER_UUID,
    token: 'OFF-201',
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
    discountPaise: 3000,
    taxPreviewPaise: 1350,
    cgstPaise: 675,
    sgstPaise: 675,
    totalPaise: 28350,
    totalPayablePaise: 28350,
    totalQuantity: 2,
    discount: { type: 'percent_10', percent: 10 },
    taxConfig: { ratePercent: 5, isProvisional: true },
    paymentStatus: 'PAID',
    paymentMethod: 'UPI',
    upiUtr: '412345678901',
    payments: [
      { method: 'cash', amountPaise: 10000, upiUtr: null },
      { method: 'upi', amountPaise: 18350, upiUtr: '412345678901' },
    ],
    tenderedPaise: 10000,
    changePaise: 0,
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

function makeManualReviewRecord(
  overrides: Partial<OfflineTransactionRecord> = {},
  orderOverrides: Partial<PosOrder> = {}
): OfflineTransactionRecord {
  const base = buildOfflineTransactionRecord({
    order: makeOrder(orderOverrides),
    state: 'MANUAL_REVIEW',
    storeId: STORE_ID,
    authType: 'staff_pin',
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
      const updated: OfflineTransactionRecord = {
        ...cur,
        ...patch,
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
      recordLastSyncAt: async () => {},
      broadcastUpdate: () => {},
    },
  };
}

function mockAdminTables(tables: {
  orders?: Record<string, unknown> | null;
  delayed_offline_orders?: Record<string, unknown> | null;
  billing_sessions?: Record<string, unknown> | null;
}) {
  mockAdminFrom.mockImplementation((table: string) => {
    const filters: Record<string, unknown> = {};
    const chain = {
      eq: vi.fn((col: string, val: unknown) => {
        filters[col] = val;
        return chain;
      }),
      maybeSingle: vi.fn(async () => {
        const row =
          table === 'orders'
            ? tables.orders ?? null
            : table === 'delayed_offline_orders'
              ? tables.delayed_offline_orders ?? null
              : table === 'billing_sessions'
                ? tables.billing_sessions ?? null
                : null;
        if (!row) return { data: null, error: null };
        for (const [col, val] of Object.entries(filters)) {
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
}

describe('Phase 3.2.2 Task 1.2 — A2: Lifecycle-State Mapping & Counter Correctness', () => {
  it('A2.1: preserves explicit MANUAL_REVIEW regardless of syncStatus or network syncErrorKind', () => {
    const maxRetryOrder = makeOrder({
      syncStatus: 'SYNC_FAILED',
      syncErrorKind: 'network',
      lifecycleState: 'MANUAL_REVIEW',
      requiresCashierSwitch: false,
      syncError: 'Max automatic retries (10) reached: Failed to fetch',
    });
    expect(mapOrderToLifecycleState(maxRetryOrder)).toBe('MANUAL_REVIEW');

    const rejectedManualOrder = makeOrder({
      syncStatus: 'REJECTED',
      syncErrorKind: 'rejected',
      lifecycleState: 'MANUAL_REVIEW',
      delayedReviewStatus: 'REJECTED',
    });
    expect(mapOrderToLifecycleState(rejectedManualOrder)).toBe('MANUAL_REVIEW');

    const pendingStatusManualOrder = makeOrder({
      syncStatus: 'PENDING_SYNC',
      lifecycleState: 'MANUAL_REVIEW',
    });
    expect(mapOrderToLifecycleState(pendingStatusManualOrder)).toBe(
      'MANUAL_REVIEW'
    );
  });

  it('A2.2, A2.3, A2.4: preserves explicit PENDING_OWNER_REVIEW, COMPLETED, and SERVER_CONFIRMED', () => {
    expect(
      mapOrderToLifecycleState(
        makeOrder({
          syncStatus: 'PENDING_OWNER_REVIEW',
          lifecycleState: 'PENDING_OWNER_REVIEW',
        })
      )
    ).toBe('PENDING_OWNER_REVIEW');

    expect(
      mapOrderToLifecycleState(
        makeOrder({
          syncStatus: 'SYNCED',
          lifecycleState: 'COMPLETED',
        })
      )
    ).toBe('COMPLETED');

    expect(
      mapOrderToLifecycleState(
        makeOrder({
          syncStatus: 'SYNCED',
          lifecycleState: 'SERVER_CONFIRMED',
        })
      )
    ).toBe('SERVER_CONFIRMED');
  });

  it('A2.5: maps legacy records without lifecycleState safely without inferring permissive states', () => {
    // Unambiguous legacy mappings
    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: undefined,
          syncStatus: 'SYNCED',
          requiresCashierSwitch: false,
        })
      )
    ).toBe('COMPLETED');

    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: undefined,
          syncStatus: 'PENDING_OWNER_REVIEW',
          requiresCashierSwitch: false,
        })
      )
    ).toBe('PENDING_OWNER_REVIEW');

    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: undefined,
          syncStatus: 'REJECTED',
          requiresCashierSwitch: false,
        })
      )
    ).toBe('SERVER_REJECTED');

    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: undefined,
          syncStatus: 'PENDING_SYNC',
          requiresCashierSwitch: false,
        })
      )
    ).toBe('PENDING_SYNC');

    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: undefined,
          syncStatus: 'SYNC_FAILED',
          syncErrorKind: 'network',
          requiresCashierSwitch: false,
        })
      )
    ).toBe('RETRYABLE_FAILURE');

    // Missing/unknown error metadata on SYNC_FAILED must NOT infer permissive RETRYABLE_FAILURE
    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: undefined,
          syncStatus: 'SYNC_FAILED',
          syncErrorKind: undefined,
          requiresCashierSwitch: false,
        })
      )
    ).toBe('MANUAL_REVIEW');

    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: undefined,
          syncStatus: 'SYNC_FAILED',
          syncErrorKind: 'unknown',
          requiresCashierSwitch: false,
        })
      )
    ).toBe('MANUAL_REVIEW');

    // Missing syncStatus and lifecycleState falls back to LOCAL_PERSISTED (never blindly PENDING_SYNC)
    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: undefined,
          syncStatus: undefined,
          requiresCashierSwitch: false,
        })
      )
    ).toBe('LOCAL_PERSISTED');

    // Invalid/corrupted lifecycleState falls back safely
    expect(
      mapOrderToLifecycleState(
        makeOrder({
          lifecycleState: 'BOGUS_STATE',
          syncStatus: 'SYNC_FAILED',
          syncErrorKind: 'validation',
          requiresCashierSwitch: false,
        })
      )
    ).toBe('MANUAL_REVIEW');
  });

  it('A2.6, A2.7, A2.8: counts every mutually exclusive lifecycle category accurately with zero double-counting', () => {
    const orders: PosOrder[] = [
      makeOrder({
        id: '11111111-1111-4111-8111-000000000001',
        syncStatus: 'LOCAL_ONLY',
        lifecycleState: 'LOCAL_PERSISTED',
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000002',
        syncStatus: 'PENDING_SYNC',
        lifecycleState: 'PENDING_SYNC',
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000003',
        syncStatus: 'PENDING_SYNC',
        lifecycleState: 'SYNCING',
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000004',
        syncStatus: 'SYNC_FAILED',
        syncErrorKind: 'network',
        lifecycleState: 'RETRYABLE_FAILURE',
        syncRequiresAuth: false,
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000005',
        syncStatus: 'SYNC_FAILED',
        syncErrorKind: 'auth_expired',
        lifecycleState: 'RETRYABLE_FAILURE',
        syncRequiresAuth: true,
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000006',
        syncStatus: 'PENDING_OWNER_REVIEW',
        lifecycleState: 'PENDING_OWNER_REVIEW',
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000007',
        syncStatus: 'SYNC_FAILED',
        syncErrorKind: 'network',
        lifecycleState: 'MANUAL_REVIEW',
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000008',
        syncStatus: 'SYNCED',
        lifecycleState: 'SERVER_CONFIRMED',
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000009',
        syncStatus: 'SYNCED',
        lifecycleState: 'COMPLETED',
        requiresCashierSwitch: false,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000010',
        syncStatus: 'REJECTED',
        lifecycleState: 'SERVER_REJECTED',
        requiresCashierSwitch: false,
      }),
      // Excluded: legacy non-UUID and PROCESSING draft
      makeOrder({
        id: 'ord_legacy_1',
        syncStatus: 'LEGACY_LOCAL_ONLY',
        lifecycleState: undefined,
      }),
      makeOrder({
        id: '11111111-1111-4111-8111-000000000011',
        status: 'PROCESSING',
        lifecycleState: 'DRAFT',
      }),
    ];

    const counts = summarizeOrderLifecycleCounts(orders);

    expect(counts.localPersisted).toBe(1);
    expect(counts.pendingSync).toBe(1);
    expect(counts.syncing).toBe(1);
    expect(counts.retryableFailure).toBe(1); // Strictly excludes authRequired
    expect(counts.authRequired).toBe(1); // Strictly separate from retryableFailure
    expect(counts.pendingOwnerReview).toBe(1);
    expect(counts.manualReview).toBe(1);
    expect(counts.serverConfirmed).toBe(1);
    expect(counts.completed).toBe(1);
    expect(counts.serverRejected).toBe(1);

    // Sync outbox excludes manualReview, serverRejected, pendingOwnerReview, finalized
    expect(counts.outboxPendingTotal).toBe(5);
    expect(counts.manualAttentionTotal).toBe(2); // manualReview + serverRejected
    expect(counts.finalizedTotal).toBe(2); // serverConfirmed + completed

    // Mutual exclusivity invariant: sum across all top-level rollups === 10 operational orders
    expect(
      counts.outboxPendingTotal +
        counts.manualAttentionTotal +
        counts.pendingOwnerReview +
        counts.finalizedTotal
    ).toBe(10);
  });

  it('A2.9: strictly excludes MANUAL_REVIEW from automatic sync even when syncErrorKind is network', async () => {
    const order = makeOrder({
      syncStatus: 'SYNC_FAILED',
      syncErrorKind: 'network',
      lifecycleState: 'MANUAL_REVIEW',
      requiresCashierSwitch: false,
      syncError: 'Max automatic retries (10) reached: ETIMEDOUT',
    });

    expect(isAutoSyncEligibleState(mapOrderToLifecycleState(order))).toBe(false);
    expect(isAutoRetryableOfflineOrder(order)).toBe(false);

    const rec = makeManualReviewRecord(
      {
        lastError: 'Max automatic retries (10) reached: ETIMEDOUT',
        lastErrorKind: 'network',
        requiresCashierSwitch: false,
      },
      order
    );
    const harness = createMemoryHarness([rec]);
    const submitMock = vi.fn();
    const lookupMock = vi.fn();

    const batch = await runOfflineSyncBatch({
      actor: {
        storeId: STORE_ID,
        authType: 'staff_pin',
        staffMemberId: STAFF_A_ID,
        role: 'staff',
      },
      force: true,
      deps: {
        ...harness.deps,
        submitOfflineOrder: submitMock,
        lookupOrderStatus: lookupMock,
      },
    });

    expect(batch.totalEligible).toBe(0);
    expect(submitMock).not.toHaveBeenCalled();
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('A2.10: repeated mapOrderToLifecycleState calls never mutate the input order', () => {
    const frozenOrder = Object.freeze(
      makeOrder({
        syncStatus: 'SYNC_FAILED',
        syncErrorKind: 'network',
        lifecycleState: 'MANUAL_REVIEW',
      })
    );
    const snapshot = structuredClone(frozenOrder);

    expect(mapOrderToLifecycleState(frozenOrder)).toBe('MANUAL_REVIEW');
    expect(mapOrderToLifecycleState(frozenOrder)).toBe('MANUAL_REVIEW');
    expect(frozenOrder).toEqual(snapshot);
  });

  it('State-transition safety: strictly forbids direct MANUAL_REVIEW -> COMPLETED and MANUAL_REVIEW -> SERVER_CONFIRMED shortcuts', () => {
    expect(canTransitionTransactionState('MANUAL_REVIEW', 'COMPLETED')).toBe(
      false
    );
    expect(
      canTransitionTransactionState('MANUAL_REVIEW', 'SERVER_CONFIRMED')
    ).toBe(false);
    expect(canTransitionTransactionState('MANUAL_REVIEW', 'SYNCING')).toBe(
      true
    );
    expect(canTransitionTransactionState('MANUAL_REVIEW', 'PENDING_SYNC')).toBe(
      true
    );
    expect(() =>
      assertValidTransactionTransition('MANUAL_REVIEW', 'COMPLETED', ORDER_UUID)
    ).toThrow(/Invalid transaction state transition/i);
    expect(() =>
      assertValidTransactionTransition(
        'MANUAL_REVIEW',
        'SERVER_CONFIRMED',
        ORDER_UUID
      )
    ).toThrow(/Invalid transaction state transition/i);
  });
});

describe('Phase 3.2.2 Task 1.2 — A3: Server-Side Authorization & Cashier-Aware Recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Server Action: recoverManualReviewOrderAction', () => {
    it('A3.1, A3.9, A3.10, A3.11, A3.12: original authenticated Staff PIN member recovers eligible order via pre-flight lookup and preserves UUID, amounts, payments, businessDate, and billingSessionId', async () => {
      const order = makeOrder();
      mockRequireStaff.mockResolvedValue({
        authType: 'staff_pin',
        user: { id: STAFF_A_ID },
        profile: {
          id: STAFF_A_ID,
          store_id: STORE_ID,
          role: 'staff',
          full_name: 'Asha',
        },
        staffSession: {
          sessionId: 'sess-a',
          tokenHash: 'hash-a',
          staffMemberId: STAFF_A_ID,
          storeId: STORE_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
          role: 'staff',
          expiresAt: '2026-12-09T23:00:00.000Z',
        },
      });
      mockAdminTables({
        orders: null,
        delayed_offline_orders: null,
        billing_sessions: {
          id: BILLING_SESSION_ID,
          store_id: STORE_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: STAFF_A_ID,
          started_by: null,
          status: 'ACTIVE',
        },
      });
      mockAdminRpc.mockResolvedValueOnce({
        data: {
          order_id: ORDER_UUID,
          billing_session_id: BILLING_SESSION_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: STAFF_A_ID,
          business_date: '2026-12-09',
          status: 'PENDING_OWNER_REVIEW',
          review_status: 'PENDING_REVIEW',
          delayed_review: true,
          server_received_at: '2026-12-09T10:15:00.000Z',
        },
        error: null,
      });

      const res = await recoverManualReviewOrderAction({
        order,
        method: 'UPI',
        tenderedPaise: 10000,
        changePaise: 0,
        payments: order.payments,
        upiUtr: order.upiUtr,
        terminalId: TERMINAL_ID,
        billingSessionId: BILLING_SESSION_ID,
        storeId: STORE_ID,
        staffMemberId: STAFF_A_ID,
        recoveryContext: {
          lastError: order.syncError,
          lastErrorKind: 'validation',
          requiresCashierSwitch: true,
        },
      });

      expect(res.success).toBe(true);
      expect(res.data?.order_id).toBe(ORDER_UUID);
      expect(res.data?.review_status).toBe('PENDING_REVIEW');
      expect(res.data?.recovery_reason_code).toBe('CASHIER_MISMATCH');

      // Pre-flight lookup queried orders, delayed_offline_orders, and billing_sessions
      const queriedTables = mockAdminFrom.mock.calls.map((c) => c[0]);
      expect(queriedTables).toEqual([
        'orders',
        'delayed_offline_orders',
        'billing_sessions',
      ]);

      // Delegated to complete_pos_checkout_as_staff with exact UUID, amounts, payments, session & OFFLINE_SYNC
      expect(mockAdminRpc).toHaveBeenCalledTimes(1);
      expect(mockAdminRpc).toHaveBeenCalledWith(
        'complete_pos_checkout_as_staff',
        expect.objectContaining({
          p_order_id: ORDER_UUID,
          p_terminal_id: TERMINAL_ID,
          p_billing_session_id: BILLING_SESSION_ID,
          p_staff_member_id: STAFF_A_ID,
          p_expected_subtotal_paise: 30000,
          p_expected_total_paise: 28350,
          p_discount_percent: 10,
          p_client_completed_at: '2026-12-09T09:01:00.000Z',
          p_live_checkout_token: null,
          p_submission_mode: 'OFFLINE_SYNC',
          p_payments: [
            { method: 'cash', amount_paise: 10000, upi_utr: null },
            { method: 'upi', amount_paise: 18350, upi_utr: '412345678901' },
          ],
        })
      );
    });

    it('A3.2: rejects recovery by a different Staff member', async () => {
      const order = makeOrder();
      mockRequireStaff.mockResolvedValue({
        authType: 'staff_pin',
        user: { id: STAFF_B_ID },
        profile: {
          id: STAFF_B_ID,
          store_id: STORE_ID,
          role: 'staff',
          full_name: 'Ravi',
        },
        staffSession: {
          sessionId: 'sess-b',
          tokenHash: 'hash-b',
          staffMemberId: STAFF_B_ID,
          storeId: STORE_ID,
          fullName: 'Ravi',
          employeeCode: 'RAVI-02',
          role: 'staff',
          expiresAt: '2026-12-09T23:00:00.000Z',
        },
      });

      const res = await recoverManualReviewOrderAction({
        order,
        method: 'UPI',
        payments: order.payments,
        recoveryContext: { requiresCashierSwitch: true },
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/original cashier|owner/i);
      expect(mockAdminRpc).not.toHaveBeenCalled();
      expect(mockSupabaseRpc).not.toHaveBeenCalled();
    });

    it('A3.3: allows authorized Store Owner to recover via permitted OFFLINE_SYNC workflow without bypassing Owner review', async () => {
      const order = makeOrder();
      mockRequireStaff.mockResolvedValue({
        authType: 'supabase',
        user: { id: OWNER_USER_ID },
        profile: {
          id: OWNER_USER_ID,
          store_id: STORE_ID,
          role: 'owner',
          full_name: 'Store Owner',
        },
      });
      mockAdminTables({
        orders: null,
        delayed_offline_orders: null,
        billing_sessions: {
          id: BILLING_SESSION_ID,
          store_id: STORE_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: STAFF_A_ID,
          started_by: null,
          status: 'STOPPED',
        },
      });
      mockSupabaseRpc.mockResolvedValueOnce({
        data: {
          order_id: ORDER_UUID,
          billing_session_id: BILLING_SESSION_ID,
          staff_member_id: STAFF_A_ID,
          status: 'PENDING_OWNER_REVIEW',
          review_status: 'PENDING_REVIEW',
          delayed_review: true,
        },
        error: null,
      });

      const res = await recoverManualReviewOrderAction({
        order,
        method: 'UPI',
        payments: order.payments,
        storeId: STORE_ID,
        recoveryContext: { requiresCashierSwitch: true },
      });

      expect(res.success).toBe(true);
      expect(res.data?.status).toBe('PENDING_OWNER_REVIEW');
      expect(res.data?.delayed_review).toBe(true);
      expect(mockSupabaseRpc).toHaveBeenCalledWith(
        'complete_pos_checkout',
        expect.objectContaining({
          p_order_id: ORDER_UUID,
          p_cashier_id: OWNER_USER_ID,
          p_staff_member_id: STAFF_A_ID,
          p_billing_session_id: BILLING_SESSION_ID,
          p_live_checkout_token: null,
          p_submission_mode: 'OFFLINE_SYNC',
        })
      );
    });

    it('A3.4: rejects unauthenticated recovery attempts', async () => {
      mockRequireStaff.mockRejectedValueOnce(new AuthenticationRequiredError());

      const res = await recoverManualReviewOrderAction({
        order: makeOrder(),
        method: 'UPI',
        recoveryContext: { requiresCashierSwitch: true },
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/authentication required/i);
      expect(mockAdminRpc).not.toHaveBeenCalled();
    });

    it('A3.5: rejects client-forged Staff identity against server billing_sessions ownership', async () => {
      // Attacker Staff B tampers with order.staffMemberId to match their own ID,
      // while PostgreSQL billing_sessions belongs to Staff A.
      const forgedOrder = makeOrder({ staffMemberId: STAFF_B_ID });
      mockRequireStaff.mockResolvedValue({
        authType: 'staff_pin',
        user: { id: STAFF_B_ID },
        profile: {
          id: STAFF_B_ID,
          store_id: STORE_ID,
          role: 'staff',
          full_name: 'Ravi',
        },
        staffSession: {
          sessionId: 'sess-b',
          tokenHash: 'hash-b',
          staffMemberId: STAFF_B_ID,
          storeId: STORE_ID,
          fullName: 'Ravi',
          employeeCode: 'RAVI-02',
          role: 'staff',
          expiresAt: '2026-12-09T23:00:00.000Z',
        },
      });
      mockAdminTables({
        orders: null,
        delayed_offline_orders: null,
        billing_sessions: {
          id: BILLING_SESSION_ID,
          store_id: STORE_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: STAFF_A_ID, // Server truth: Staff A!
          started_by: null,
          status: 'ACTIVE',
        },
      });

      const res = await recoverManualReviewOrderAction({
        order: forgedOrder,
        method: 'UPI',
        payments: forgedOrder.payments,
        staffMemberId: STAFF_B_ID,
        recoveryContext: { requiresCashierSwitch: true },
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/only the original cashier or store owner/i);
      expect(mockAdminRpc).not.toHaveBeenCalled();
    });

    it('A3.6: rejects client-forged Owner role supplied in payload', async () => {
      const order = makeOrder();
      mockRequireStaff.mockResolvedValue({
        authType: 'staff_pin',
        user: { id: STAFF_B_ID },
        profile: {
          id: STAFF_B_ID,
          store_id: STORE_ID,
          role: 'staff', // Real server role is staff
          full_name: 'Ravi',
        },
        staffSession: {
          sessionId: 'sess-b',
          tokenHash: 'hash-b',
          staffMemberId: STAFF_B_ID,
          storeId: STORE_ID,
          fullName: 'Ravi',
          employeeCode: 'RAVI-02',
          role: 'staff',
          expiresAt: '2026-12-09T23:00:00.000Z',
        },
      });

      const forgedPayload = {
        order,
        method: 'UPI' as const,
        payments: order.payments,
        recoveryContext: { requiresCashierSwitch: true },
        // Forged client privilege escalation fields
        role: 'owner',
        actorRole: 'owner',
        isOwner: true,
      };

      const res = await recoverManualReviewOrderAction(forgedPayload);

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/unauthorized|original cashier/i);
      expect(mockAdminRpc).not.toHaveBeenCalled();
      expect(mockSupabaseRpc).not.toHaveBeenCalled();
    });

    it('A3.7: fails closed when original ownership or billing session attribution is missing', async () => {
      mockRequireStaff.mockResolvedValue({
        authType: 'staff_pin',
        user: { id: STAFF_A_ID },
        profile: {
          id: STAFF_A_ID,
          store_id: STORE_ID,
          role: 'staff',
          full_name: 'Asha',
        },
        staffSession: {
          sessionId: 'sess-a',
          tokenHash: 'hash-a',
          staffMemberId: STAFF_A_ID,
          storeId: STORE_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
          role: 'staff',
          expiresAt: '2026-12-09T23:00:00.000Z',
        },
      });

      // Case 1: Missing order.staffMemberId
      mockAdminTables({
        orders: null,
        delayed_offline_orders: null,
        billing_sessions: {
          id: BILLING_SESSION_ID,
          store_id: STORE_ID,
          terminal_id: TERMINAL_ID,
          staff_member_id: null, // Unassigned session
          started_by: null,
          status: 'ACTIVE',
        },
      });
      const missingStaffOrder = makeOrder({ staffMemberId: null });
      const resMissingStaff = await recoverManualReviewOrderAction({
        order: missingStaffOrder,
        method: 'UPI',
        payments: missingStaffOrder.payments,
        recoveryContext: { requiresCashierSwitch: true },
      });
      expect(resMissingStaff.success).toBe(false);
      expect(resMissingStaff.error).toMatch(/ownership.*missing|owner/i);

      // Case 2: Missing billingSessionId
      const missingSessionOrder = makeOrder({ billingSessionId: null });
      const resMissingSession = await recoverManualReviewOrderAction({
        order: missingSessionOrder,
        method: 'UPI',
        payments: missingSessionOrder.payments,
        recoveryContext: { requiresCashierSwitch: true },
      });
      expect(resMissingSession.success).toBe(false);
      expect(resMissingSession.error).toMatch(/billing session/i);
      expect(mockAdminRpc).not.toHaveBeenCalled();
    });

    it('A3.8: rejects ineligible manual-review reasons (validation, rejected, unknown server status, pending review, cross-store)', async () => {
      mockRequireStaff.mockResolvedValue({
        authType: 'supabase',
        user: { id: OWNER_USER_ID },
        profile: {
          id: OWNER_USER_ID,
          store_id: STORE_ID,
          role: 'owner',
          full_name: 'Store Owner',
        },
      });

      const ineligibleCases = [
        {
          label: 'permanent validation error',
          recoveryContext: {
            lastError: 'Price changed after payment for "Gelato".',
            lastErrorKind: 'validation' as const,
            requiresCashierSwitch: false,
          },
        },
        {
          label: 'owner rejected order',
          recoveryContext: {
            lastError: 'Owner Rejected: Cash shortage',
            lastErrorKind: 'rejected' as const,
            serverReviewStatus: 'REJECTED' as const,
            requiresCashierSwitch: false,
          },
        },
        {
          label: 'unknown server status',
          recoveryContext: {
            lastError:
              'Server confirmed an existing order with an unrecognized location/status; requires manual review.',
            lastErrorKind: 'unknown' as const,
            requiresCashierSwitch: false,
          },
        },
        {
          label: 'already awaiting owner review',
          recoveryContext: {
            lastError: 'Awaiting Owner Review',
            lastErrorKind: 'delayed_review' as const,
            serverReviewStatus: 'PENDING_REVIEW' as const,
            requiresCashierSwitch: false,
          },
        },
        {
          label: 'already approved',
          recoveryContext: {
            lastError: null,
            lastErrorKind: null,
            serverReviewStatus: 'APPROVED' as const,
            requiresCashierSwitch: false,
          },
        },
      ];

      for (const testCase of ineligibleCases) {
        const res = await recoverManualReviewOrderAction({
          order: makeOrder({
            requiresCashierSwitch: false,
            syncError: testCase.recoveryContext.lastError,
            syncErrorKind: testCase.recoveryContext.lastErrorKind ?? undefined,
          }),
          method: 'UPI',
          payments: makeOrder().payments,
          recoveryContext: testCase.recoveryContext,
        });
        expect(res.success, testCase.label).toBe(false);
      }

      // Cross-store request rejected
      const crossStoreRes = await recoverManualReviewOrderAction({
        order: makeOrder(),
        method: 'UPI',
        payments: makeOrder().payments,
        storeId: OTHER_STORE_ID,
        recoveryContext: { requiresCashierSwitch: true },
      });
      expect(crossStoreRes.success).toBe(false);
      expect(crossStoreRes.error).toMatch(/cross-store/i);

      expect(mockAdminRpc).not.toHaveBeenCalled();
      expect(mockSupabaseRpc).not.toHaveBeenCalled();
    });

    it('A3.13: pre-flight lookup resolves already-committed server order without duplicate submission', async () => {
      const order = makeOrder();
      mockRequireStaff.mockResolvedValue({
        authType: 'staff_pin',
        user: { id: STAFF_A_ID },
        profile: {
          id: STAFF_A_ID,
          store_id: STORE_ID,
          role: 'staff',
          full_name: 'Asha',
        },
        staffSession: {
          sessionId: 'sess-a',
          tokenHash: 'hash-a',
          staffMemberId: STAFF_A_ID,
          storeId: STORE_ID,
          fullName: 'Asha',
          employeeCode: 'ASHA-01',
          role: 'staff',
          expiresAt: '2026-12-09T23:00:00.000Z',
        },
      });
      mockAdminTables({
        orders: {
          id: ORDER_UUID,
          store_id: STORE_ID,
          terminal_id: TERMINAL_ID,
          billing_session_id: BILLING_SESSION_ID,
          cashier_id: null,
          staff_member_id: STAFF_A_ID,
          token_terminal: 'T1',
          token_seq: 55,
          business_date: '2026-12-09',
          status: 'COMPLETED',
          total_paise: 28350,
          server_received_at: '2026-12-09T09:05:00.000Z',
        },
      });

      const res = await recoverManualReviewOrderAction({
        order,
        method: 'UPI',
        payments: order.payments,
        recoveryContext: { requiresCashierSwitch: true },
      });

      expect(res.success).toBe(true);
      expect(res.data?.recovered_via_lookup).toBe(true);
      expect(res.data?.resolution).toBe('COMPLETED');
      expect(res.data?.order_id).toBe(ORDER_UUID);
      expect(mockAdminRpc).not.toHaveBeenCalled();
      expect(mockSupabaseRpc).not.toHaveBeenCalled();
    });

    it('A3.14: pre-flight lookup keeps existing delayed PENDING_REVIEW order under Owner review without resubmitting', async () => {
      const order = makeOrder();
      mockRequireStaff.mockResolvedValue({
        authType: 'supabase',
        user: { id: OWNER_USER_ID },
        profile: {
          id: OWNER_USER_ID,
          store_id: STORE_ID,
          role: 'owner',
          full_name: 'Store Owner',
        },
      });
      mockAdminTables({
        orders: null,
        delayed_offline_orders: {
          id: ORDER_UUID,
          store_id: STORE_ID,
          terminal_id: TERMINAL_ID,
          billing_session_id: BILLING_SESSION_ID,
          cashier_id: null,
          staff_member_id: STAFF_A_ID,
          business_date: '2026-12-09',
          review_status: 'PENDING_REVIEW',
          server_received_at: '2026-12-09T09:10:00.000Z',
        },
      });

      const res = await recoverManualReviewOrderAction({
        order,
        method: 'UPI',
        payments: order.payments,
        recoveryContext: { requiresCashierSwitch: true },
      });

      expect(res.success).toBe(true);
      expect(res.data?.recovered_via_lookup).toBe(true);
      expect(res.data?.resolution).toBe('PENDING_OWNER_REVIEW');
      expect(res.data?.review_status).toBe('PENDING_REVIEW');
      expect(mockAdminRpc).not.toHaveBeenCalled();
      expect(mockSupabaseRpc).not.toHaveBeenCalled();
    });
  });

  describe('SyncEngine: recoverManualReviewTransaction & runOfflineSyncBatch', () => {
    it('A3.12, A3.13, A3.16: invokes pre-flight lookup even when lastTimeoutUncertain=false, prevents duplicate commit, and preserves audit history', async () => {
      const rec = makeManualReviewRecord({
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
      });
      rec.retryMetadata.lastTimeoutUncertain = false;

      const harness = createMemoryHarness([rec]);
      const lookupMock = vi.fn().mockResolvedValueOnce({
        success: true,
        found: true,
        location: 'orders',
        status: 'COMPLETED',
        data: {
          id: ORDER_UUID,
          token_terminal: 'T1',
          token_seq: 91,
          business_date: '2026-12-09',
          server_received_at: '2026-12-09T09:20:00.000Z',
        },
      });
      const recoverMock = vi.fn();

      const batch = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: {
          storeId: STORE_ID,
          authType: 'staff_pin',
          staffMemberId: STAFF_A_ID,
          role: 'staff',
        },
        deps: {
          ...harness.deps,
          lookupOrderStatus: lookupMock,
          recoverManualReviewOrder: recoverMock,
        },
      });

      expect(lookupMock).toHaveBeenCalledWith(ORDER_UUID);
      expect(recoverMock).not.toHaveBeenCalled();
      expect(batch.syncedCount).toBe(1);

      const finalRec = harness.store.get(ORDER_UUID)!;
      expect(finalRec.state).toBe('COMPLETED');
      expect(finalRec.idempotencyKey).toBe(ORDER_UUID);
      expect(finalRec.serverToken).toBe('T1-091');
      // Transitioned safely through SYNCING -> SERVER_CONFIRMED -> COMPLETED (never direct shortcut)
      expect(harness.transitions.map((t) => t.to)).toEqual([
        'SYNCING',
        'SERVER_CONFIRMED',
        'COMPLETED',
      ]);
      // Historical audit entry preserved alongside the new recovery attempt and resolution
      expect(finalRec.manualReviewAudit).toHaveLength(3);
      expect(finalRec.manualReviewAudit?.[0]?.staffMemberId).toBe(STAFF_B_ID);
      expect(finalRec.manualReviewAudit?.[1]?.action).toBe('RECOVERY_ATTEMPT');
      expect(finalRec.manualReviewAudit?.[1]?.staffMemberId).toBe(STAFF_A_ID);
      expect(finalRec.manualReviewAudit?.[2]?.action).toBe('RECOVERY_RESOLVED');
      expect(finalRec.manualReviewAudit?.[2]?.staffMemberId).toBe(STAFF_A_ID);
    });

    it('A3.15: never auto-recovers MANUAL_REVIEW orders in background sync even when original cashier or Owner is signed in', async () => {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const lookupMock = vi.fn();
      const recoverMock = vi.fn();

      const actors: SyncActorContext[] = [
        {
          storeId: STORE_ID,
          authType: 'staff_pin',
          staffMemberId: STAFF_A_ID,
          role: 'staff',
        },
        {
          storeId: STORE_ID,
          authType: 'supabase',
          staffMemberId: null,
          actorId: OWNER_USER_ID,
          role: 'owner',
        },
      ];

      for (const actor of actors) {
        const batch = await runOfflineSyncBatch({
          actor,
          force: true,
          deps: {
            ...harness.deps,
            lookupOrderStatus: lookupMock,
            recoverManualReviewOrder: recoverMock,
          },
        });
        expect(batch.totalEligible).toBe(0);
      }

      expect(lookupMock).not.toHaveBeenCalled();
      expect(recoverMock).not.toHaveBeenCalled();
      expect(harness.transitionSpy).not.toHaveBeenCalled();
    });

    it('A3.17: unauthorized or ineligible recovery does NOT mutate the stored order', async () => {
      const rec = makeManualReviewRecord();
      const beforeSnapshot = structuredClone(rec);
      const harness = createMemoryHarness([rec]);
      const lookupMock = vi.fn();
      const recoverMock = vi.fn();

      // 1. Different Staff member
      const wrongStaffRes = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: {
          storeId: STORE_ID,
          authType: 'staff_pin',
          staffMemberId: STAFF_B_ID,
          role: 'staff',
        },
        deps: {
          ...harness.deps,
          lookupOrderStatus: lookupMock,
          recoverManualReviewOrder: recoverMock,
        },
      });
      expect(wrongStaffRes.results[0]?.outcome).toBe('SKIPPED_ACTOR_MISMATCH');

      // 2. Unauthenticated (no actor)
      const unauthRes = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor: undefined,
        deps: {
          ...harness.deps,
          lookupOrderStatus: lookupMock,
          recoverManualReviewOrder: recoverMock,
        },
      });
      expect(unauthRes.results[0]?.outcome).toBe('SKIPPED_ACTOR_MISMATCH');

      // 3. Missing ownership on record
      const unownedRec = makeManualReviewRecord({
        localId: '11111111-1111-4111-8111-111111111199',
        idempotencyKey: '11111111-1111-4111-8111-111111111199',
        cashierRef: {
          cashierId: null,
          staffMemberId: null,
          staffMemberName: null,
          authType: 'staff_pin',
        },
      });
      const unownedHarness = createMemoryHarness([unownedRec]);
      const unownedRes = await recoverManualReviewTransaction({
        orderId: unownedRec.localId,
        actor: {
          storeId: STORE_ID,
          authType: 'staff_pin',
          staffMemberId: STAFF_A_ID,
          role: 'staff',
        },
        deps: {
          ...unownedHarness.deps,
          lookupOrderStatus: lookupMock,
          recoverManualReviewOrder: recoverMock,
        },
      });
      expect(unownedRes.results[0]?.outcome).toBe('SKIPPED_ACTOR_MISMATCH');

      expect(harness.transitionSpy).not.toHaveBeenCalled();
      expect(unownedHarness.transitionSpy).not.toHaveBeenCalled();
      expect(lookupMock).not.toHaveBeenCalled();
      expect(recoverMock).not.toHaveBeenCalled();
      expect(harness.store.get(ORDER_UUID)).toEqual(beforeSnapshot);
    });

    it('A3.18: repeated recovery attempts do not create duplicate submissions', async () => {
      const rec = makeManualReviewRecord();
      const harness = createMemoryHarness([rec]);
      const lookupMock = vi.fn().mockResolvedValue({
        success: true,
        found: false,
      });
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
          business_date: '2026-12-09',
          server_received_at: '2026-12-09T10:30:00.000Z',
        },
      });

      const actor: SyncActorContext = {
        storeId: STORE_ID,
        authType: 'staff_pin',
        staffMemberId: STAFF_A_ID,
        role: 'staff',
      };

      const first = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: lookupMock,
          recoverManualReviewOrder: recoverMock,
        },
      });
      expect(first.pendingOwnerReviewCount).toBe(1);
      expect(harness.store.get(ORDER_UUID)?.state).toBe('PENDING_OWNER_REVIEW');

      // Second recovery attempt on the same order must NOT re-submit
      const second = await recoverManualReviewTransaction({
        orderId: ORDER_UUID,
        actor,
        deps: {
          ...harness.deps,
          lookupOrderStatus: lookupMock,
          recoverManualReviewOrder: recoverMock,
        },
      });
      expect(second.totalEligible).toBe(0);
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(lookupMock).toHaveBeenCalledTimes(1);
    });

    it('eligibility & UI helper checks fail closed for ineligible reasons and wrong cashiers', () => {
      expect(
        classifyManualReviewRecoveryEligibility({
          state: 'MANUAL_REVIEW',
          lastError: 'Max automatic retries (10) reached: Failed to fetch',
          lastErrorKind: 'network',
          requiresCashierSwitch: false,
        })
      ).toEqual({ eligible: true, reasonCode: 'RETRY_LIMIT_EXHAUSTED' });

      expect(
        classifyManualReviewRecoveryEligibility({
          state: 'MANUAL_REVIEW',
          lastError: 'Price changed after payment',
          lastErrorKind: 'validation',
          requiresCashierSwitch: false,
        }).eligible
      ).toBe(false);

      const mismatchOrder = makeOrder();
      expect(
        canActorRecoverManualReviewOrder(mismatchOrder, {
          role: 'staff',
          authType: 'staff_pin',
          storeId: STORE_ID,
          staffMemberId: STAFF_A_ID,
        }).allowed
      ).toBe(true);
      expect(
        canActorRecoverManualReviewOrder(mismatchOrder, {
          role: 'staff',
          authType: 'staff_pin',
          storeId: STORE_ID,
          staffMemberId: STAFF_B_ID,
        }).allowed
      ).toBe(false);
      expect(
        canActorRecoverManualReviewOrder(mismatchOrder, {
          role: 'owner',
          authType: 'supabase',
          storeId: STORE_ID,
          actorId: OWNER_USER_ID,
        }).allowed
      ).toBe(true);
    });
  });
});

