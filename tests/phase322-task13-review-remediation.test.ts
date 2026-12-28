/**
 * Phase 3.2.2 Task 1.3 — Independent Review Remediation Regressions
 *
 * Covers:
 * - H1: no synchronization entry point may submit an auth-required order.
 * - M1/M2: IndexedDB/localStorage mirror consistency on clear failures.
 * - M3: stale-auth clearing must not silently skip on a busy sync lock.
 * - M4: missing ownership identity fails closed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildOfflineTransactionRecord,
  offlineRecordToPosOrder,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import {
  assertValidTransactionTransition,
  type TransactionLifecycleState,
} from '@/lib/offline/stateMachine';
import {
  clearStaleAuthRequirementsAfterStaffRelogin,
  recoverManualReviewTransaction,
  runOfflineSyncBatch,
  type SyncActorContext,
  type SyncEngineDependencies,
} from '@/lib/offline/syncEngine';
import {
  addOrderToHistory,
  clearOrderHistory,
  clearStaleAuthRequirementsInOrderHistory,
  loadOrderHistory,
} from '@/lib/pos/orderHistory';
import type { PosOrder } from '@/lib/pos/order';
import type { PushOrderResult } from '@/lib/supabase/orders';

const STORE_A_ID = '00000000-0000-0000-0000-000000000001';
const STORE_B_ID = '00000000-0000-0000-0000-000000000002';
const STAFF_A_ID = '44444444-4444-4444-8444-444444444444';
const STAFF_B_ID = '66666666-6666-4666-8666-666666666666';
const SUPABASE_STAFF_A_UID = '77777777-7777-4777-8777-777777777777';

const PIN_STAFF_A_ACTOR: SyncActorContext = {
  storeId: STORE_A_ID,
  authType: 'staff_pin',
  staffMemberId: STAFF_A_ID,
  actorId: STAFF_A_ID,
  role: 'staff',
};

function makeOrder(overrides: Partial<PosOrder> = {}): PosOrder {
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    token: 'OFF-501',
    status: 'COMPLETED',
    items: [
      {
        lineId: 'item-1',
        productId: '22222222-2222-4222-8222-222222222222',
        productName: 'Belgian Dark Scoop',
        unitPricePaise: 15000,
        quantity: 1,
        lineTotalPaise: 15000,
      },
    ],
    subtotalPaise: 15000,
    discountPaise: 0,
    taxPreviewPaise: 750,
    taxConfig: { ratePercent: 5, isProvisional: true },
    cgstPaise: 375,
    sgstPaise: 375,
    totalPaise: 15750,
    totalPayablePaise: 15750,
    totalQuantity: 1,
    discount: { type: 'none', percent: 0 },
    paymentStatus: 'PAID',
    paymentMethod: 'CASH',
    tenderedPaise: 20000,
    changePaise: 4250,
    createdAt: '2026-12-09T09:00:00.000Z',
    updatedAt: '2026-12-09T09:01:00.000Z',
    completedAt: '2026-12-09T09:01:00.000Z',
    businessDate: '2026-12-09',
    storeId: STORE_A_ID,
    terminalId: '00000000-0000-0000-0000-000000000009',
    billingSessionId: '88888888-8888-4888-8888-888888888888',
    staffMemberId: STAFF_A_ID,
    staffMemberName: 'Asha',
    syncStatus: 'SYNC_FAILED',
    lifecycleState: 'MANUAL_REVIEW',
    syncRequiresAuth: false,
    ...overrides,
  };
}

function makeRecord(params: {
  id: string;
  state?: TransactionLifecycleState;
  requiresAuth?: boolean;
  lastErrorKind?: OfflineTransactionRecord['lastErrorKind'];
  cashierId?: string | null;
  staffMemberId?: string | null;
  authType?: 'supabase' | 'staff_pin' | null;
  storeId?: string | null;
  requiresCashierSwitch?: boolean;
}): OfflineTransactionRecord {
  const base = buildOfflineTransactionRecord({
    order: makeOrder({
      id: params.id,
      storeId: params.storeId !== undefined ? params.storeId : STORE_A_ID,
      cashierId: params.cashierId !== undefined ? params.cashierId : null,
      staffMemberId:
        params.staffMemberId !== undefined ? params.staffMemberId : STAFF_A_ID,
    }),
    state: params.state ?? 'RETRYABLE_FAILURE',
    storeId: params.storeId !== undefined ? params.storeId : STORE_A_ID,
    cashierId: params.cashierId !== undefined ? params.cashierId : null,
    authType:
      params.authType !== undefined
        ? params.authType
        : params.cashierId
          ? 'supabase'
          : 'staff_pin',
  });

  return {
    ...base,
    requiresAuth: params.requiresAuth ?? false,
    requiresCashierSwitch: params.requiresCashierSwitch ?? false,
    lastError: params.requiresAuth ? 'Authentication required. Session expired.' : null,
    lastErrorKind: params.lastErrorKind ?? (params.requiresAuth ? 'auth_expired' : null),
  };
}

type RecordPatch = Partial<
  Omit<OfflineTransactionRecord, 'localId' | 'idempotencyKey' | 'schemaVersion' | 'state'>
>;

function createHarness(initial: OfflineTransactionRecord[]) {
  const store = new Map(initial.map((rec) => [rec.localId, rec]));
  const transitions: Array<{ id: string; from: string; to: string }> = [];

  const deps = {
    loadTransactions: async () => Array.from(store.values()),
    transitionTransaction: async (
      id: string,
      nextState: TransactionLifecycleState,
      patch?: RecordPatch
    ): Promise<OfflineTransactionRecord | null> => {
      const current = store.get(id);
      if (!current) return null;
      assertValidTransactionTransition(current.state, nextState, id);
      transitions.push({ id, from: current.state, to: nextState });
      const updated = { ...current, ...patch, state: nextState };
      store.set(id, updated);
      return updated;
    },
  };

  return { store, transitions, deps };
}

function pendingOwnerReviewResult(orderId: string): PushOrderResult {
  return {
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
      server_received_at: '2026-12-09T10:00:00.000Z',
    },
  };
}

describe('Phase 3.2.2 Task 1.3 review remediation', () => {
  beforeEach(() => {
    clearOrderHistory();
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).indexedDB;
  });

  // -------------------------------------------------------------------------
  // H1 — authentication restrictions apply to EVERY synchronization entry point
  // -------------------------------------------------------------------------
  describe('H1: auth-required orders are never submitted by any entry point', () => {
    it('forced specific-order retry never submits a requiresAuth record', async () => {
      const orderId = '11111111-1111-4111-8111-111111111601';
      const harness = createHarness([
        makeRecord({ id: orderId, requiresAuth: true }),
      ]);
      const submitMock = vi.fn<NonNullable<SyncEngineDependencies['submitOfflineOrder']>>(
        async () => pendingOwnerReviewResult(orderId)
      );
      const lookupMock = vi.fn();

      const batch = await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        specificOrderId: orderId,
        force: true,
        deps: {
          ...harness.deps,
          submitOfflineOrder: submitMock,
          lookupOrderStatus: lookupMock,
        },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(lookupMock).not.toHaveBeenCalled();
      expect(batch.totalEligible).toBe(0);
      expect(batch.syncedCount).toBe(0);
      expect(batch.authExpired).toBe(true);
      expect(batch.results[0]?.outcome).toBe('AUTH_REQUIRED');
      expect(harness.store.get(orderId)?.state).toBe('RETRYABLE_FAILURE');
      expect(harness.store.get(orderId)?.requiresAuth).toBe(true);
    });

    it('forced batch retry skips a record whose lastErrorKind is auth_expired even without requiresAuth', async () => {
      const orderId = '11111111-1111-4111-8111-111111111602';
      const harness = createHarness([
        makeRecord({
          id: orderId,
          requiresAuth: false,
          lastErrorKind: 'auth_expired',
        }),
      ]);
      const submitMock = vi.fn<NonNullable<SyncEngineDependencies['submitOfflineOrder']>>(
        async () => pendingOwnerReviewResult(orderId)
      );

      const batch = await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(batch.totalEligible).toBe(0);
      expect(batch.syncedCount).toBe(0);
    });

    it('manual-review recovery never submits a MANUAL_REVIEW record that still requires auth', async () => {
      const orderId = '11111111-1111-4111-8111-111111111603';
      const harness = createHarness([
        makeRecord({
          id: orderId,
          state: 'MANUAL_REVIEW',
          requiresAuth: true,
          requiresCashierSwitch: true,
        }),
      ]);
      const submitMock = vi.fn();
      const lookupMock = vi.fn();
      const recoverMock = vi.fn();

      const batch = await recoverManualReviewTransaction({
        orderId,
        actor: PIN_STAFF_A_ACTOR,
        deps: {
          ...harness.deps,
          submitOfflineOrder: submitMock,
          recoverManualReviewOrder: recoverMock,
          lookupOrderStatus: lookupMock,
        },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(recoverMock).not.toHaveBeenCalled();
      expect(lookupMock).not.toHaveBeenCalled();
      expect(batch.authExpired).toBe(true);
      expect(harness.store.get(orderId)?.state).toBe('MANUAL_REVIEW');
    });

    it('background retry never submits auth-required records', async () => {
      const orderId = '11111111-1111-4111-8111-111111111604';
      const harness = createHarness([
        makeRecord({ id: orderId, requiresAuth: true }),
      ]);
      const submitMock = vi.fn();

      const batch = await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: false,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(batch.totalEligible).toBe(0);
    });

    it('after the authorized stale-auth clear the same UUID is submitted exactly once (idempotency preserved)', async () => {
      const orderId = '11111111-1111-4111-8111-111111111605';
      const record = makeRecord({ id: orderId, requiresAuth: true });
      const harness = createHarness([record]);
      const submitMock = vi.fn<NonNullable<SyncEngineDependencies['submitOfflineOrder']>>(
        async () => pendingOwnerReviewResult(orderId)
      );

      // Authorized clearing (server-verified Staff actor, matching ownership)
      const clearRes = await clearStaleAuthRequirementsAfterStaffRelogin({
        actor: PIN_STAFF_A_ACTOR,
        serverVerified: true,
        deps: harness.deps,
      });
      expect(clearRes.executed).toBe(true);
      expect(clearRes.failed).toBe(false);
      expect(clearRes.clearedIds).toContain(orderId);
      expect(harness.store.get(orderId)?.idempotencyKey).toBe(record.idempotencyKey);

      const batch = await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).toHaveBeenCalledTimes(1);
      expect(submitMock.mock.calls[0][0].id).toBe(orderId);
      expect(batch.pendingOwnerReviewCount).toBe(1);
      // Owner review is still mandatory: never finalized automatically
      expect(harness.store.get(orderId)?.state).toBe('PENDING_OWNER_REVIEW');
    });

    it('an unauthenticated actor submits nothing even with force=true', async () => {
      const orderId = '11111111-1111-4111-8111-111111111606';
      const harness = createHarness([makeRecord({ id: orderId })]);
      const submitMock = vi.fn();

      const batch = await runOfflineSyncBatch({
        actor: {
          storeId: null,
          authType: null,
          staffMemberId: null,
          actorId: null,
          role: null,
        },
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(batch.totalEligible).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // M4 — missing ownership identity fails closed
  // -------------------------------------------------------------------------
  describe('M4: missing ownership identity fails closed', () => {
    it('a record with no cashier id and no staff member id is never submitted', async () => {
      const orderId = '11111111-1111-4111-8111-111111111611';
      const harness = createHarness([
        makeRecord({
          id: orderId,
          state: 'PENDING_SYNC',
          cashierId: null,
          staffMemberId: null,
          authType: 'staff_pin',
        }),
      ]);
      const submitMock = vi.fn();

      const batch = await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(batch.results[0]?.outcome).toBe('SKIPPED_ACTOR_MISMATCH');
      const stored = harness.store.get(orderId)!;
      expect(stored.state).toBe('MANUAL_REVIEW');
      expect(stored.requiresCashierSwitch).toBe(true);
    });

    it('a record with a missing auth type is never submitted', async () => {
      const orderId = '11111111-1111-4111-8111-111111111612';
      const harness = createHarness([
        makeRecord({
          id: orderId,
          state: 'PENDING_SYNC',
          staffMemberId: STAFF_A_ID,
          authType: null,
        }),
      ]);
      const submitMock = vi.fn();

      await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(harness.store.get(orderId)?.state).toBe('MANUAL_REVIEW');
    });

    it('a PIN actor without a staff member id cannot authorize a PIN-owned record', async () => {
      const orderId = '11111111-1111-4111-8111-111111111613';
      const harness = createHarness([
        makeRecord({ id: orderId, state: 'PENDING_SYNC' }),
      ]);
      const submitMock = vi.fn();

      await runOfflineSyncBatch({
        actor: {
          storeId: STORE_A_ID,
          authType: 'staff_pin',
          staffMemberId: null,
          role: 'staff',
        },
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(harness.store.get(orderId)?.state).toBe('MANUAL_REVIEW');
    });

    it('a record with missing store attribution is never submitted', async () => {
      const orderId = '11111111-1111-4111-8111-111111111614';
      const harness = createHarness([
        makeRecord({ id: orderId, state: 'PENDING_SYNC', storeId: null }),
      ]);
      const submitMock = vi.fn();

      await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(harness.store.get(orderId)?.state).toBe('MANUAL_REVIEW');
    });

    it('cross-store identity is never authorized', async () => {
      const orderId = '11111111-1111-4111-8111-111111111615';
      const harness = createHarness([
        makeRecord({ id: orderId, state: 'PENDING_SYNC', storeId: STORE_B_ID }),
      ]);
      const submitMock = vi.fn();

      await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(harness.store.get(orderId)?.state).toBe('MANUAL_REVIEW');
    });

    it('a mismatched Staff member is never authorized', async () => {
      const orderId = '11111111-1111-4111-8111-111111111616';
      const harness = createHarness([
        makeRecord({ id: orderId, state: 'PENDING_SYNC', staffMemberId: STAFF_B_ID }),
      ]);
      const submitMock = vi.fn<NonNullable<SyncEngineDependencies['submitOfflineOrder']>>(
        async () => pendingOwnerReviewResult(orderId)
      );

      const wrongStaff = await runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });
      expect(submitMock).not.toHaveBeenCalled();
      expect(wrongStaff.results[0]?.outcome).toBe('SKIPPED_ACTOR_MISMATCH');
      expect(harness.store.get(orderId)?.requiresCashierSwitch).toBe(true);
    });

    it('the legitimate owning Staff member is still authorized', async () => {
      const orderId = '11111111-1111-4111-8111-111111111618';
      const harness = createHarness([
        makeRecord({ id: orderId, state: 'PENDING_SYNC', staffMemberId: STAFF_B_ID }),
      ]);
      const submitMock = vi.fn<NonNullable<SyncEngineDependencies['submitOfflineOrder']>>(
        async () => pendingOwnerReviewResult(orderId)
      );

      const matchingStaff = await runOfflineSyncBatch({
        actor: { ...PIN_STAFF_A_ACTOR, staffMemberId: STAFF_B_ID, actorId: STAFF_B_ID },
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).toHaveBeenCalledTimes(1);
      expect(matchingStaff.pendingOwnerReviewCount).toBe(1);
      expect(harness.store.get(orderId)?.state).toBe('PENDING_OWNER_REVIEW');
    });

    it('legitimate Supabase Staff matching by cashier id still succeeds', async () => {
      const orderId = '11111111-1111-4111-8111-111111111617';
      const harness = createHarness([
        makeRecord({
          id: orderId,
          state: 'PENDING_SYNC',
          cashierId: SUPABASE_STAFF_A_UID,
          authType: 'supabase',
        }),
      ]);
      const submitMock = vi.fn<NonNullable<SyncEngineDependencies['submitOfflineOrder']>>(
        async () => pendingOwnerReviewResult(orderId)
      );

      await runOfflineSyncBatch({
        actor: {
          storeId: STORE_A_ID,
          authType: 'supabase',
          staffMemberId: null,
          actorId: SUPABASE_STAFF_A_UID,
          role: 'staff',
        },
        force: true,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      expect(submitMock).toHaveBeenCalledTimes(1);
      expect(submitMock.mock.calls[0][0].id).toBe(orderId);
    });
  });

  // -------------------------------------------------------------------------
  // M3 — a busy sync lock must not cause a silent skip
  // -------------------------------------------------------------------------
  describe('M3: stale-auth clearing waits for a busy sync lock', () => {
    it('waits for the in-flight sync batch to finish, then clears', async () => {
      const pendingId = '11111111-1111-4111-8111-111111111621';
      const staleId = '11111111-1111-4111-8111-111111111622';
      const harness = createHarness([
        makeRecord({ id: pendingId, state: 'PENDING_SYNC' }),
        makeRecord({ id: staleId, requiresAuth: true }),
      ]);

      let releaseSubmit!: (value: PushOrderResult) => void;
      const submitMock = vi.fn(
        () =>
          new Promise<PushOrderResult>((resolve) => {
            releaseSubmit = resolve;
          })
      );

      const batchPromise = runOfflineSyncBatch({
        actor: PIN_STAFF_A_ACTOR,
        force: false,
        deps: { ...harness.deps, submitOfflineOrder: submitMock },
      });

      await vi.waitFor(() => {
        expect(submitMock).toHaveBeenCalledTimes(1);
      });

      const clearPromise = clearStaleAuthRequirementsAfterStaffRelogin({
        actor: PIN_STAFF_A_ACTOR,
        serverVerified: true,
        deps: harness.deps,
      });

      // Let the clear attempt the lock while the batch still holds it.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(harness.store.get(staleId)?.state).toBe('RETRYABLE_FAILURE');

      releaseSubmit(pendingOwnerReviewResult(pendingId));

      const [batch, clearRes] = await Promise.all([batchPromise, clearPromise]);

      expect(batch.pendingOwnerReviewCount).toBe(1);
      expect(clearRes.executed).toBe(true);
      expect(clearRes.lockAcquired).toBe(true);
      expect(clearRes.clearedIds).toContain(staleId);
      expect(harness.store.get(staleId)?.state).toBe('PENDING_SYNC');
      expect(harness.store.get(staleId)?.requiresAuth).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // M1/M2 — IndexedDB and localStorage mirror consistency
  // -------------------------------------------------------------------------
  describe('M1/M2: mirror clearing follows the durable store and reports real status', () => {
    it('clears only the ids the durable store cleared, preserving all others', () => {
      const clearedRec = makeRecord({ id: '11111111-1111-4111-8111-111111111631', requiresAuth: true });
      const manualRec = makeRecord({
        id: '11111111-1111-4111-8111-111111111632',
        state: 'MANUAL_REVIEW',
        requiresAuth: true,
        requiresCashierSwitch: true,
      });
      const otherStaffRec = makeRecord({
        id: '11111111-1111-4111-8111-111111111633',
        requiresAuth: true,
        staffMemberId: STAFF_B_ID,
      });

      for (const rec of [clearedRec, manualRec, otherStaffRec]) {
        addOrderToHistory(offlineRecordToPosOrder(rec));
      }

      const res = clearStaleAuthRequirementsInOrderHistory(PIN_STAFF_A_ACTOR, {
        serverVerified: true,
        onlyOrderIds: [clearedRec.localId],
      });

      expect(res.ok).toBe(true);
      expect(res.clearedIds).toEqual([clearedRec.localId]);

      const history = loadOrderHistory();
      const cleared = history.find((o) => o.id === clearedRec.localId)!;
      expect(cleared.syncStatus).toBe('PENDING_SYNC');
      expect(cleared.syncRequiresAuth).toBe(false);

      const manual = history.find((o) => o.id === manualRec.localId)!;
      expect(manual.lifecycleState).toBe('MANUAL_REVIEW');
      expect(manual.syncRequiresAuth).toBe(true);

      const otherStaff = history.find((o) => o.id === otherStaffRec.localId)!;
      expect(otherStaff.syncRequiresAuth).toBe(true);
    });

    it('does not clear the mirror when the durable store cleared nothing', () => {
      const rec = makeRecord({
        id: '11111111-1111-4111-8111-111111111634',
        requiresAuth: true,
      });
      addOrderToHistory(offlineRecordToPosOrder(rec));

      const res = clearStaleAuthRequirementsInOrderHistory(PIN_STAFF_A_ACTOR, {
        serverVerified: true,
        onlyOrderIds: [],
      });

      expect(res.ok).toBe(true);
      expect(res.clearedIds).toEqual([]);
      expect(loadOrderHistory()[0]?.syncRequiresAuth).toBe(true);
    });

    it('reports failure and preserves records when the mirror write hits the storage quota', () => {
      const rec = makeRecord({
        id: '11111111-1111-4111-8111-111111111635',
        requiresAuth: true,
      });
      addOrderToHistory(offlineRecordToPosOrder(rec));

      const setItemSpy = vi
        .spyOn(window.Storage.prototype, 'setItem')
        .mockImplementation(() => {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        });

      try {
        const res = clearStaleAuthRequirementsInOrderHistory(PIN_STAFF_A_ACTOR, {
          serverVerified: true,
          onlyOrderIds: [rec.localId],
        });

        expect(res.ok).toBe(false);
        expect(res.quotaExceeded).toBe(true);
        expect(res.clearedIds).toEqual([]);
        expect(loadOrderHistory()[0]?.syncRequiresAuth).toBe(true);
      } finally {
        setItemSpy.mockRestore();
      }
    });

    it('reports a durable IndexedDB failure instead of a successful clear', async () => {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: {
          open: () => {
            throw new DOMException('IndexedDB blocked', 'SecurityError');
          },
        },
        configurable: true,
        writable: true,
      });

      const res = await clearStaleAuthRequirementsAfterStaffRelogin({
        actor: PIN_STAFF_A_ACTOR,
        serverVerified: true,
      });

      expect(res.failed).toBe(true);
      expect(res.clearedIds).toEqual([]);
      expect(res.error).toMatch(/storage|unavailable|blocked/i);
    });

    it('fails closed without a server-verified actor', async () => {
      const rec = makeRecord({
        id: '11111111-1111-4111-8111-111111111636',
        requiresAuth: true,
      });
      addOrderToHistory(offlineRecordToPosOrder(rec));

      const unverified = await clearStaleAuthRequirementsAfterStaffRelogin({
        actor: PIN_STAFF_A_ACTOR,
        serverVerified: false,
      });
      expect(unverified.executed).toBe(false);

      const mirrorRes = clearStaleAuthRequirementsInOrderHistory(PIN_STAFF_A_ACTOR, {
        serverVerified: false,
      });
      expect(mirrorRes.clearedIds).toEqual([]);
      expect(loadOrderHistory()[0]?.syncRequiresAuth).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // L1 — the mirror must use the recorded authentication type, not inference
  // -------------------------------------------------------------------------
  describe('L1: authentication-type mirror parity', () => {
    it('clears a Supabase Staff record with no cashier id by using its stored auth type', () => {
      const rec = makeRecord({
        id: '11111111-1111-4111-8111-111111111641',
        cashierId: null,
        staffMemberId: STAFF_A_ID,
        authType: 'supabase',
        requiresAuth: true,
      });

      const mirrorOrder = offlineRecordToPosOrder(rec);
      expect(mirrorOrder.cashierAuthType).toBe('supabase');
      expect(mirrorOrder.cashierId).toBeNull();
      addOrderToHistory(mirrorOrder);

      const res = clearStaleAuthRequirementsInOrderHistory(
        {
          storeId: STORE_A_ID,
          authType: 'supabase',
          actorId: SUPABASE_STAFF_A_UID,
          staffMemberId: STAFF_A_ID,
          role: 'staff',
        },
        { serverVerified: true }
      );

      expect(res.ok).toBe(true);
      expect(res.clearedIds).toEqual([rec.localId]);
      const stored = loadOrderHistory()[0]!;
      expect(stored.syncRequiresAuth).toBe(false);
      expect(stored.syncStatus).toBe('PENDING_SYNC');
      // Identity snapshot is preserved, never rewritten.
      expect(stored.cashierId).toBeNull();
      expect(stored.staffMemberId).toBe(STAFF_A_ID);
    });

    it('a legacy record without a stored auth type never gains Supabase ownership by inference', () => {
      const rec = makeRecord({
        id: '11111111-1111-4111-8111-111111111642',
        cashierId: null,
        staffMemberId: STAFF_A_ID,
        authType: 'staff_pin',
        requiresAuth: true,
      });
      // Legacy shape: stored before `cashierAuthType` existed.
      const legacyMirror = offlineRecordToPosOrder(rec);
      delete (legacyMirror as { cashierAuthType?: unknown }).cashierAuthType;
      addOrderToHistory(legacyMirror);
      expect(loadOrderHistory()[0]?.cashierAuthType).toBeUndefined();

      const res = clearStaleAuthRequirementsInOrderHistory(
        {
          storeId: STORE_A_ID,
          authType: 'supabase',
          actorId: SUPABASE_STAFF_A_UID,
          staffMemberId: STAFF_A_ID,
          role: 'staff',
        },
        { serverVerified: true }
      );

      expect(res.clearedIds).toEqual([]);
      expect(loadOrderHistory()[0]?.syncRequiresAuth).toBe(true);
    });

    it('the round trip keeps the recorded auth type when rebuilding a durable record', () => {
      const rec = makeRecord({
        id: '11111111-1111-4111-8111-111111111643',
        cashierId: null,
        staffMemberId: STAFF_A_ID,
        authType: 'supabase',
      });
      const mirrorOrder = offlineRecordToPosOrder(rec);
      const rebuilt = buildOfflineTransactionRecord({
        order: mirrorOrder,
        state: rec.state,
        storeId: STORE_A_ID,
        cashierId: rec.cashierRef.cashierId,
      });
      expect(rebuilt.cashierRef.authType).toBe('supabase');
      expect(rebuilt.idempotencyKey).toBe(rec.idempotencyKey);
      expect(rebuilt.localId).toBe(rec.localId);
      expect(rebuilt.localToken).toBe(rec.localToken);
      expect(rebuilt.cashierRef.cashierId).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // L2 — a null transition is never reported as a cleared id
  // -------------------------------------------------------------------------
  describe('L2: custom-dependency clearing never reports a false success', () => {
    it('does not report an id as cleared when the injected transition returns null', async () => {
      const rec = makeRecord({
        id: '11111111-1111-4111-8111-111111111644',
        requiresAuth: true,
      });

      const deps: Pick<
        SyncEngineDependencies,
        'loadTransactions' | 'transitionTransaction'
      > = {
        loadTransactions: async () => [rec],
        transitionTransaction: async () => null,
      };

      const res = await clearStaleAuthRequirementsAfterStaffRelogin({
        actor: PIN_STAFF_A_ACTOR,
        serverVerified: true,
        deps,
      });

      expect(res.executed).toBe(true);
      expect(res.failed).toBe(false);
      expect(res.clearedIds).toEqual([]);
      expect(res.skippedIds).toEqual([rec.localId]);
      expect(res.updatedRecords).toEqual([]);
    });

    it('reports an id as cleared only after a persisted transition', async () => {
      const rec = makeRecord({
        id: '11111111-1111-4111-8111-111111111645',
        requiresAuth: true,
      });
      const transitions: string[] = [];

      const deps: Pick<
        SyncEngineDependencies,
        'loadTransactions' | 'transitionTransaction'
      > = {
        loadTransactions: async () => [rec],
        transitionTransaction: async (id, nextState, patch) => {
          transitions.push(`${id}:${nextState}`);
          return { ...rec, ...patch, state: nextState };
        },
      };

      const res = await clearStaleAuthRequirementsAfterStaffRelogin({
        actor: PIN_STAFF_A_ACTOR,
        serverVerified: true,
        deps,
      });

      expect(transitions).toEqual([`${rec.localId}:PENDING_SYNC`]);
      expect(res.clearedIds).toEqual([rec.localId]);
      expect(res.skippedIds).toEqual([]);
      expect(res.updatedRecords[0]?.requiresAuth).toBe(false);
    });
  });
});
