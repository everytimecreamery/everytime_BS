import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  canTransitionTransactionState,
  assertValidTransactionTransition,
  isAutoSyncEligibleState,
  isPendingOutboxState,
  requiresManualAttentionState,
  mapLifecycleStateToOrderSyncStatus,
  mapOrderToLifecycleState,
} from '@/lib/offline/stateMachine';
import {
  OFFLINE_DB_NAME,
  OFFLINE_DB_VERSION,
  STORE_TRANSACTIONS,
  STORE_DRAFT_TICKETS,
  STORE_SESSION_CONTEXT,
  STORE_SYNC_METADATA,
  upgradeOfflineDatabaseSchema,
  sanitizeForLocalPersistence,
  buildOfflineTransactionRecord,
  offlineRecordToPosOrder,
  saveOfflineTransactionRecord,
  transitionOfflineTransactionRecord,
  getOfflineTransactionRecord,
  recoverInterruptedSyncingTransactions,
  saveDraftTicketsToIndexedDB,
  loadDraftTicketsFromIndexedDB,
  saveCachedSessionContext,
  loadCachedSessionContext,
  clearCachedSessionContext,
} from '@/lib/offline/indexedDb';
import {
  computeClockSkewMs,
  deriveConnectivityState,
  probeBackendHealth,
} from '@/lib/offline/connectivity';
import {
  clearStaleAuthRequirementsAfterStaffRelogin,
  computeBackoffDelayMs,
  isUncertainTimeoutError,
  withMultiTabSyncLock,
  runOfflineSyncBatch,
  SYNC_LEASE_STORAGE_KEY,
} from '@/lib/offline/syncEngine';
import {
  saveOrderHistoryWithStatus,
  addOrderToHistoryWithStatus,
} from '@/lib/pos/orderHistory';
import type { PosOrder } from '@/lib/pos/order';
import type { MenuItem } from '@/lib/mock/menu';

// ---------------------------------------------------------------------------
// Minimal deterministic in-memory IDBFactory shim for testing real IDB codepaths
// ---------------------------------------------------------------------------
function createInMemoryIDBFactory(options?: { failPutWithQuota?: boolean }) {
  const databases = new Map<
    string,
    {
      version: number;
      stores: Map<string, { keyPath: string; rows: Map<string, unknown>; indexes: Set<string> }>;
    }
  >();

  function fireAsync(fn: () => void) {
    queueMicrotask(fn);
  }

  function makeRequest<T = unknown>() {
    const req: Record<string, unknown> = {
      result: undefined as T,
      error: null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
    };
    return req;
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
          if (options?.failPutWithQuota) {
            const err = new DOMException('Quota exceeded', 'QuotaExceededError');
            req.error = err;
            (req.onerror as ((ev: Event) => void) | null)?.(new Event('error'));
            return;
          }
          const key = String(value[storeMeta.keyPath]);
          storeMeta.rows.set(key, structuredClone(value));
          req.result = key;
          (req.onsuccess as ((ev: Event) => void) | null)?.(new Event('success'));
        });
        return req;
      },
      add: (value: Record<string, unknown>) => {
        const req = makeRequest();
        fireAsync(() => {
          if (options?.failPutWithQuota) {
            req.error = new DOMException('Quota exceeded', 'QuotaExceededError');
            (req.onerror as ((ev: Event) => void) | null)?.(new Event('error'));
            return;
          }
          const key = String(value[storeMeta.keyPath]);
          if (storeMeta.rows.has(key)) {
            req.error = new DOMException('ConstraintError', 'ConstraintError');
            (req.onerror as ((ev: Event) => void) | null)?.(new Event('error'));
            return;
          }
          storeMeta.rows.set(key, structuredClone(value));
          req.result = key;
          (req.onsuccess as ((ev: Event) => void) | null)?.(new Event('success'));
        });
        return req;
      },
      get: (key: string) => {
        const req = makeRequest();
        fireAsync(() => {
          const val = storeMeta.rows.get(String(key));
          req.result = val === undefined ? undefined : structuredClone(val);
          (req.onsuccess as ((ev: Event) => void) | null)?.(new Event('success'));
        });
        return req;
      },
      getAll: () => {
        const req = makeRequest<unknown[]>();
        fireAsync(() => {
          req.result = Array.from(storeMeta.rows.values()).map((v) => structuredClone(v));
          (req.onsuccess as ((ev: Event) => void) | null)?.(new Event('success'));
        });
        return req;
      },
      delete: (key: string) => {
        const req = makeRequest();
        fireAsync(() => {
          storeMeta.rows.delete(String(key));
          (req.onsuccess as ((ev: Event) => void) | null)?.(new Event('success'));
        });
        return req;
      },
      clear: () => {
        const req = makeRequest();
        fireAsync(() => {
          storeMeta.rows.clear();
          (req.onsuccess as ((ev: Event) => void) | null)?.(new Event('success'));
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
          createObjectStore: (storeName: string, opts?: { keyPath?: string }) => {
            const meta = {
              keyPath: opts?.keyPath || 'id',
              rows: new Map<string, unknown>(),
              indexes: new Set<string>(),
            };
            dbMeta!.stores.set(storeName, meta);
            return buildStoreWrapper(meta);
          },
          transaction: (storeNames: string | string[]) => {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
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
            // Trigger tx.oncomplete on subsequent macrotask after microtask requests finish
            setTimeout(() => {
              if (!options?.failPutWithQuota) {
                (tx.oncomplete as ((ev: Event) => void) | null)?.(new Event('complete'));
              } else {
                tx.error = new DOMException('Quota exceeded', 'QuotaExceededError');
                (tx.onerror as ((ev: Event) => void) | null)?.(new Event('error'));
              }
            }, 0);
            return tx;
          },
          close: () => {},
        };

        req.result = dbProxy;
        if (oldVersion < version) {
          dbMeta.version = version;
          const upgradeTx = (dbProxy.transaction as (s: string[]) => unknown)(
            Array.from(dbMeta.stores.keys())
          );
          req.transaction = upgradeTx;
          (req.onupgradeneeded as ((ev: IDBVersionChangeEvent) => void) | null)?.({
            oldVersion,
            newVersion: version,
            target: req,
          } as unknown as IDBVersionChangeEvent);
        }
        (req.onsuccess as ((ev: Event) => void) | null)?.(new Event('success'));
      });
      return req;
    },
  };
}

function makeOrder(overrides: Partial<PosOrder> = {}): PosOrder {
  const id = overrides.id ?? '11111111-1111-4111-8111-111111111111';
  return {
    id,
    token: 'OFF-101',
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
    discount: { type: 'none', percent: 0 },
    subtotalPaise: 15000,
    discountPaise: 0,
    taxPreviewPaise: 750,
    taxConfig: { ratePercent: 5, isProvisional: true },
    cgstPaise: 375,
    sgstPaise: 375,
    totalPaise: 15750,
    totalPayablePaise: 15750,
    totalQuantity: 1,
    paymentStatus: 'PAID',
    status: 'COMPLETED',
    paymentMethod: 'CASH',
    tenderedPaise: 20000,
    changePaise: 4250,
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:00.000Z',
    completedAt: '2026-12-05T10:01:00.000Z',
    businessDate: '2026-12-05',
    terminalId: '00000000-0000-0000-0000-000000000002',
    billingSessionId: '55555555-5555-4555-8555-555555555555',
    staffMemberId: '44444444-4444-4444-8444-444444444444',
    syncStatus: 'PENDING_SYNC',
    ...overrides,
  };
}

describe('Phase 3 — Offline-First POS Architecture Verification', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Restore global indexedDB cleanly
    delete (globalThis as Record<string, unknown>).indexedDB;
  });

  describe('1. Explicit Transaction State Machine', () => {
    it('allows only valid lifecycle transitions and rejects invalid shortcuts', () => {
      // Valid chain
      expect(canTransitionTransactionState('DRAFT', 'LOCAL_PERSISTED')).toBe(true);
      expect(canTransitionTransactionState('LOCAL_PERSISTED', 'PENDING_SYNC')).toBe(true);
      expect(canTransitionTransactionState('PENDING_SYNC', 'SYNCING')).toBe(true);
      expect(canTransitionTransactionState('SYNCING', 'SERVER_CONFIRMED')).toBe(true);
      expect(canTransitionTransactionState('SERVER_CONFIRMED', 'COMPLETED')).toBe(true);

      // Failure & recovery paths
      expect(canTransitionTransactionState('SYNCING', 'RETRYABLE_FAILURE')).toBe(true);
      expect(canTransitionTransactionState('RETRYABLE_FAILURE', 'PENDING_SYNC')).toBe(true);
      expect(canTransitionTransactionState('SYNCING', 'PENDING_SYNC')).toBe(true); // crash recovery
      expect(canTransitionTransactionState('SYNCING', 'SERVER_REJECTED')).toBe(true);
      expect(canTransitionTransactionState('SERVER_REJECTED', 'MANUAL_REVIEW')).toBe(true);
      expect(canTransitionTransactionState('SYNCING', 'PENDING_OWNER_REVIEW')).toBe(true);

      // Invalid transitions strictly forbidden
      expect(canTransitionTransactionState('DRAFT', 'COMPLETED')).toBe(false);
      expect(canTransitionTransactionState('DRAFT', 'SERVER_CONFIRMED')).toBe(false);
      expect(canTransitionTransactionState('SERVER_CONFIRMED', 'RETRYABLE_FAILURE')).toBe(false);
      expect(canTransitionTransactionState('SERVER_CONFIRMED', 'PENDING_SYNC')).toBe(false);
      expect(canTransitionTransactionState('COMPLETED', 'PENDING_SYNC')).toBe(false);
      expect(canTransitionTransactionState('COMPLETED', 'SERVER_REJECTED')).toBe(false);
      expect(canTransitionTransactionState('COMPLETED', 'MANUAL_REVIEW')).toBe(false);

      expect(() =>
        assertValidTransactionTransition('DRAFT', 'COMPLETED', 'tx-1')
      ).toThrow(/Invalid transaction state transition for transaction tx-1: DRAFT -> COMPLETED/);
      expect(() =>
        assertValidTransactionTransition('COMPLETED', 'PENDING_SYNC')
      ).toThrow(/Invalid transaction state transition: COMPLETED -> PENDING_SYNC/);
    });

    it('classifies auto-sync eligibility, outbox membership, and maps PosOrder statuses faithfully', () => {
      expect(isAutoSyncEligibleState('PENDING_SYNC')).toBe(true);
      expect(isAutoSyncEligibleState('RETRYABLE_FAILURE')).toBe(true);
      expect(isAutoSyncEligibleState('LOCAL_PERSISTED')).toBe(true);
      expect(isAutoSyncEligibleState('MANUAL_REVIEW')).toBe(false);
      expect(isAutoSyncEligibleState('PENDING_OWNER_REVIEW')).toBe(false);
      expect(isAutoSyncEligibleState('COMPLETED')).toBe(false);

      expect(isPendingOutboxState('COMPLETED')).toBe(false);
      expect(isPendingOutboxState('SYNCING')).toBe(true);
      expect(requiresManualAttentionState('MANUAL_REVIEW')).toBe(true);
      expect(requiresManualAttentionState('SERVER_REJECTED')).toBe(true);
      expect(requiresManualAttentionState('PENDING_OWNER_REVIEW')).toBe(false);

      expect(mapLifecycleStateToOrderSyncStatus('PENDING_OWNER_REVIEW')).toBe(
        'PENDING_OWNER_REVIEW'
      );
      expect(mapLifecycleStateToOrderSyncStatus('MANUAL_REVIEW', 'REJECTED')).toBe(
        'REJECTED'
      );
      expect(mapLifecycleStateToOrderSyncStatus('MANUAL_REVIEW')).toBe('SYNC_FAILED');
      expect(mapLifecycleStateToOrderSyncStatus('COMPLETED')).toBe('SYNCED');

      const rejectedOrder = makeOrder({ syncStatus: 'REJECTED' });
      expect(mapOrderToLifecycleState(rejectedOrder)).toBe('SERVER_REJECTED');
      const ownerReviewOrder = makeOrder({ syncStatus: 'PENDING_OWNER_REVIEW' });
      expect(mapOrderToLifecycleState(ownerReviewOrder)).toBe('PENDING_OWNER_REVIEW');
    });
  });

  describe('2. Versioned IndexedDB Persistence, Crash Recovery, Credential Sanitization & Quota Errors', () => {
    it('creates versioned object stores cleanly on schema upgrade', async () => {
      const idb = createInMemoryIDBFactory();
      const req = idb.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
      expect(req).toBeDefined();
      await new Promise<void>((resolve, reject) => {
        req.onupgradeneeded = () => {
          try {
            upgradeOfflineDatabaseSchema(
              req.result as unknown as IDBDatabase,
              0,
              OFFLINE_DB_VERSION,
              req.transaction as unknown as IDBTransaction
            );
            const db = req.result as unknown as {
              objectStoreNames: { contains: (s: string) => boolean };
            };
            expect(db.objectStoreNames.contains(STORE_TRANSACTIONS)).toBe(true);
            expect(db.objectStoreNames.contains(STORE_DRAFT_TICKETS)).toBe(true);
            expect(db.objectStoreNames.contains(STORE_SESSION_CONTEXT)).toBe(true);
            expect(db.objectStoreNames.contains(STORE_SYNC_METADATA)).toBe(true);
          } catch (err) {
            reject(err);
          }
        };
        req.onsuccess = () => resolve();
      });
    });

    it('persists records across simulated reload, recovers interrupted SYNCING states, and strips credentials', async () => {
      const idb = createInMemoryIDBFactory();
      (globalThis as Record<string, unknown>).indexedDB = idb;

      const order = makeOrder();
      const rec = buildOfflineTransactionRecord({
        order,
        state: 'LOCAL_PERSISTED',
        storeId: '00000000-0000-0000-0000-000000000001',
        cashierId: '22222222-2222-2222-2222-222222222222',
        authType: 'staff_pin',
      });

      const saved = await saveOfflineTransactionRecord(rec);
      expect(saved.ok).toBe(true);

      // Simulate restart/crash while SYNCING
      await transitionOfflineTransactionRecord(order.id, 'SYNCING');

      const recovery = await recoverInterruptedSyncingTransactions();
      expect(recovery.ok).toBe(true);
      expect(recovery.data).toHaveLength(1);

      const loaded = await getOfflineTransactionRecord(order.id);
      expect(loaded.ok).toBe(true);
      expect(loaded.data?.state).toBe('PENDING_SYNC');
      expect(loaded.data?.lastError).toMatch(/interrupted/i);

      // Draft tickets & cached session persistence without secrets
      const draftId = '99999999-9999-4999-8999-999999999999';
      await saveDraftTicketsToIndexedDB(
        [makeOrder({ id: draftId, status: 'PROCESSING' })],
        draftId
      );
      const drafts = await loadDraftTicketsFromIndexedDB();
      expect(drafts.ok).toBe(true);
      expect(drafts.data?.tickets).toHaveLength(1);
      expect(drafts.data?.activeOrderId).toBe(draftId);

      await saveCachedSessionContext({
        terminalId: '00000000-0000-0000-0000-000000000002',
        terminalNumber: '01',
        deviceName: 'Counter Terminal #01',
        billingSessionId: '55555555-5555-4555-8555-555555555555',
        storeId: '00000000-0000-0000-0000-000000000001',
        billingStartedAt: '2026-12-05T08:00:00.000Z',
        staffMemberId: '44444444-4444-4444-8444-444444444444',
        staffMemberName: 'Asha',
        cashierCode: 'ASHA-01',
        actorId: null,
        authType: 'staff_pin',
      });
      const cachedSess = await loadCachedSessionContext();
      expect(cachedSess.ok).toBe(true);
      expect(cachedSess.data?.billingSessionId).toBe('55555555-5555-4555-8555-555555555555');

      await clearCachedSessionContext();
      const clearedSess = await loadCachedSessionContext();
      expect(clearedSess.data).toBeNull();

      // Sanitizer strips prohibited secrets recursively
      const dirty = {
        id: 'ok',
        pin: '1234',
        staffPin: '9999',
        password: 'secret',
        access_token: 'jwt-abc',
        refreshToken: 'ref-xyz',
        serviceRoleKey: 'srk-123',
        cookie: 'session=abc',
        liveCheckoutToken: 'live-tok',
        nested: {
          authorization: 'Bearer xyz',
          safeField: 'kept',
        },
      };
      const cleaned = sanitizeForLocalPersistence(dirty) as Record<string, unknown>;
      expect(cleaned.id).toBe('ok');
      expect((cleaned.nested as Record<string, unknown>).safeField).toBe('kept');
      expect(cleaned.pin).toBeUndefined();
      expect(cleaned.staffPin).toBeUndefined();
      expect(cleaned.password).toBeUndefined();
      expect(cleaned.access_token).toBeUndefined();
      expect(cleaned.refreshToken).toBeUndefined();
      expect(cleaned.serviceRoleKey).toBeUndefined();
      expect(cleaned.cookie).toBeUndefined();
      expect(cleaned.liveCheckoutToken).toBeUndefined();
      expect((cleaned.nested as Record<string, unknown>).authorization).toBeUndefined();
    });

    it('fails loudly when IndexedDB or localStorage hits QuotaExceededError', async () => {
      const idbQuota = createInMemoryIDBFactory({ failPutWithQuota: true });
      (globalThis as Record<string, unknown>).indexedDB = idbQuota;

      const order = makeOrder();
      const rec = buildOfflineTransactionRecord({
        order,
        state: 'LOCAL_PERSISTED',
      });
      const res = await saveOfflineTransactionRecord(rec);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe('QUOTA_EXCEEDED');
      expect(res.error).toMatch(/storage|quota/i);

      // localStorage quota check
      const setItemSpy = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation(() => {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        });
      const lsRes = saveOrderHistoryWithStatus([order]);
      expect(lsRes.ok).toBe(false);
      expect(lsRes.quotaExceeded).toBe(true);

      const addRes = addOrderToHistoryWithStatus(order);
      expect(addRes.ok).toBe(false);
      expect(addRes.quotaExceeded).toBe(true);
      setItemSpy.mockRestore();
    });
  });

  describe('3. Connectivity Detection & Clock Skew', () => {
    it('distinguishes OFFLINE, BACKEND_UNAVAILABLE, and ONLINE states accurately', async () => {
      expect(deriveConnectivityState({ browserOnline: false, backendReachable: false })).toBe('OFFLINE');
      expect(deriveConnectivityState({ browserOnline: true, backendReachable: false })).toBe(
        'BACKEND_UNAVAILABLE'
      );
      expect(deriveConnectivityState({ browserOnline: true, backendReachable: true })).toBe('ONLINE');

      const skewLarge = computeClockSkewMs('2026-12-05T10:00:00.000Z', Date.parse('2026-12-05T10:08:00.000Z'));
      expect(skewLarge.hasWarning).toBe(true);
      expect(skewLarge.skewMs).toBe(480_000);

      const skewOk = computeClockSkewMs('2026-12-05T10:00:00.000Z', Date.parse('2026-12-05T10:01:00.000Z'));
      expect(skewOk.hasWarning).toBe(false);

      // 503 Backend Unreachable
      const fetch503 = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: false,
            backendReachable: false,
            authenticated: false,
            authExpired: false,
            error: 'DB down',
          }),
          { status: 503 }
        )
      );
      const probe503 = await probeBackendHealth({ fetchImpl: fetch503 });
      expect(probe503.backendReachable).toBe(false);
      expect(probe503.authExpired).toBe(false);

      // 401 Backend Reachable but Auth Expired
      const fetch401 = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: false,
            backendReachable: true,
            authenticated: false,
            authExpired: true,
            serverNow: '2026-12-05T10:00:00.000Z',
          }),
          { status: 401 }
        )
      );
      const probe401 = await probeBackendHealth({ fetchImpl: fetch401 });
      expect(probe401.backendReachable).toBe(true);
      expect(probe401.authExpired).toBe(true);

      // Network failure -> unreachable
      const fetchNetErr = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      const probeErr = await probeBackendHealth({ fetchImpl: fetchNetErr });
      expect(probeErr.backendReachable).toBe(false);
      expect(probeErr.error).toMatch(/Failed to fetch/i);
    });
  });

  describe('4. Synchronization Engine — Backoff, Multi-Tab Lock, Timeout Deduplication & Partial Failure Isolation', () => {
    it('computes bounded exponential backoff with jitter and detects uncertain timeout errors', () => {
      const d1 = computeBackoffDelayMs(1, 0.5); // zero jitter -> 2000
      const d2 = computeBackoffDelayMs(2, 0.5);
      const d10 = computeBackoffDelayMs(10, 0.5);
      expect(d1).toBe(2000);
      expect(d2).toBe(4000);
      expect(d10).toBe(120_000); // capped at MAX_BACKOFF_MS

      expect(isUncertainTimeoutError('Request timed out after 15s')).toBe(true);
      expect(isUncertainTimeoutError('ETIMEDOUT waiting for upstream')).toBe(true);
      expect(isUncertainTimeoutError('504 Gateway Timeout')).toBe(true);
      expect(isUncertainTimeoutError('Invalid payment total')).toBe(false);
    });

    it('enforces multi-tab exclusion via localStorage lease when Web Locks API is absent', async () => {
      localStorage.setItem(
        SYNC_LEASE_STORAGE_KEY,
        JSON.stringify({ tabId: 'other-tab', expiresAt: Date.now() + 20_000 })
      );
      const result = await withMultiTabSyncLock(async () => 'should-not-run');
      expect(result.acquired).toBe(false);

      // Expired lease is safely reclaimed
      localStorage.setItem(
        SYNC_LEASE_STORAGE_KEY,
        JSON.stringify({ tabId: 'dead-tab', expiresAt: Date.now() - 1000 })
      );
      const reclaimed = await withMultiTabSyncLock(async () => 'ran-cleanly');
      expect(reclaimed.acquired).toBe(true);
      expect(reclaimed.value).toBe('ran-cleanly');
      expect(localStorage.getItem(SYNC_LEASE_STORAGE_KEY)).toBeNull();
    });

    it('recovers uncertain timeout via pre-flight lookupOrderStatus WITHOUT re-submitting duplicate checkout', async () => {
      const orderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const records = new Map<string, ReturnType<typeof buildOfflineTransactionRecord>>();
      const rec = buildOfflineTransactionRecord({
        order: makeOrder({ id: orderId }),
        state: 'RETRYABLE_FAILURE',
        storeId: '00000000-0000-0000-0000-000000000001',
        cashierId: null,
        authType: 'staff_pin',
      });
      rec.retryMetadata.lastTimeoutUncertain = true;
      records.set(orderId, rec);

      const submitMock = vi.fn();
      const lookupMock = vi.fn().mockResolvedValue({
        success: true,
        found: true,
        location: 'orders',
        status: 'COMPLETED',
        data: {
          id: orderId,
          token_terminal: 'T1',
          token_seq: 42,
          business_date: '2026-12-05',
          server_received_at: '2026-12-05T10:02:00.000Z',
        },
      });

      const batch = await runOfflineSyncBatch({
        actor: {
          storeId: '00000000-0000-0000-0000-000000000001',
          authType: 'staff_pin',
          staffMemberId: '44444444-4444-4444-8444-444444444444',
          role: 'staff',
        },
        catalogItems: [],
        catalogIsAuthoritative: false,
        force: true,
        deps: {
          loadTransactions: async () => Array.from(records.values()),
          transitionTransaction: async (id, nextState, patch) => {
            const cur = records.get(id)!;
            assertValidTransactionTransition(cur.state, nextState, id);
            const updated = { ...cur, ...patch, state: nextState };
            records.set(id, updated);
            return updated;
          },
          submitOfflineOrder: submitMock,
          lookupOrderStatus: lookupMock,
        },
      });

      expect(lookupMock).toHaveBeenCalledWith(orderId);
      expect(submitMock).not.toHaveBeenCalled();
      expect(batch.syncedCount).toBe(1);
      expect(records.get(orderId)?.state).toBe('COMPLETED');
      expect(records.get(orderId)?.serverToken).toBe('T1-042');
    });

    it('isolates partial queue failures, marks cashier mismatch as MANUAL_REVIEW, and allows subsequent valid transactions to sync', async () => {
      const storeId = '00000000-0000-0000-0000-000000000001';
      const id1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // Wrong cashier -> SKIPPED_ACTOR_MISMATCH
      const id2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // Discontinued/missing item -> MANUAL_REVIEW
      const id3 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'; // Valid order -> PENDING_OWNER_REVIEW

      const rec1 = buildOfflineTransactionRecord({
        order: makeOrder({
          id: id1,
          staffMemberId: '99999999-9999-4999-8999-999999999999',
          createdAt: '2026-12-05T09:00:00.000Z',
        }),
        state: 'PENDING_SYNC',
        storeId,
        authType: 'staff_pin',
      });
      const rec2 = buildOfflineTransactionRecord({
        order: makeOrder({
          id: id2,
          createdAt: '2026-12-05T09:05:00.000Z',
        }),
        state: 'PENDING_SYNC',
        storeId,
        authType: 'staff_pin',
      });
      const rec3 = buildOfflineTransactionRecord({
        order: makeOrder({
          id: id3,
          createdAt: '2026-12-05T09:10:00.000Z',
        }),
        state: 'PENDING_SYNC',
        storeId,
        authType: 'staff_pin',
      });

      const store = new Map([
        [id1, rec1],
        [id2, rec2],
        [id3, rec3],
      ]);

      const submitMock = vi
        .fn()
        // For rec2: server permanent rejection
        .mockResolvedValueOnce({
          success: false,
          error: 'Item unavailable in active menu catalog.',
        })
        // For rec3: accepted into delayed owner review queue
        .mockResolvedValueOnce({
          success: true,
          delayedReview: true,
          reviewStatus: 'PENDING_REVIEW',
          data: {
            id: id3,
            status: 'PENDING_OWNER_REVIEW',
            review_status: 'PENDING_REVIEW',
            business_date: '2026-12-05',
            server_received_at: '2026-12-05T10:15:00.000Z',
          },
        });

      const catalog: MenuItem[] = [
        {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Belgian Dark Scoop',
          categoryId: 'gelato',
          basePricePaise: 15000,
          interactionType: 'direct',
          variants: [],
        },
      ];

      const batch = await runOfflineSyncBatch({
        actor: {
          storeId,
          authType: 'staff_pin',
          staffMemberId: '44444444-4444-4444-8444-444444444444',
          role: 'staff',
        },
        catalogItems: catalog,
        catalogIsAuthoritative: true,
        force: true,
        deps: {
          loadTransactions: async () => Array.from(store.values()),
          transitionTransaction: async (id, nextState, patch) => {
            const cur = store.get(id)!;
            assertValidTransactionTransition(cur.state, nextState, id);
            const paymentConfirmationStatus =
              nextState === 'COMPLETED' || nextState === 'SERVER_CONFIRMED'
                ? ('SERVER_CONFIRMED' as const)
                : nextState === 'PENDING_OWNER_REVIEW'
                  ? ('AWAITING_OWNER_REVIEW' as const)
                  : nextState === 'SERVER_REJECTED'
                    ? ('REJECTED' as const)
                    : patch?.paymentConfirmationStatus ?? cur.paymentConfirmationStatus;
            const updated = {
              ...cur,
              ...patch,
              state: nextState,
              paymentConfirmationStatus,
            };
            store.set(id, updated);
            return updated;
          },
          submitOfflineOrder: submitMock,
          lookupOrderStatus: vi.fn(),
        },
      });

      expect(batch.totalEligible).toBe(3);
      expect(batch.manualReviewCount).toBe(2);
      expect(batch.pendingOwnerReviewCount).toBe(1);
      expect(store.get(id1)?.state).toBe('MANUAL_REVIEW');
      expect(store.get(id1)?.requiresCashierSwitch).toBe(true);
      expect(store.get(id2)?.state).toBe('MANUAL_REVIEW');
      expect(store.get(id3)?.state).toBe('PENDING_OWNER_REVIEW');
      expect(store.get(id3)?.paymentConfirmationStatus).toBe('AWAITING_OWNER_REVIEW');

      // Ensure PosOrder mapping preserves honest payment status
      const asOrder = offlineRecordToPosOrder(store.get(id3)!);
      expect(asOrder.syncStatus).toBe('PENDING_OWNER_REVIEW');
      expect(asOrder.lifecycleState).toBe('PENDING_OWNER_REVIEW');
    });
  });

  describe('5. Phase 3.2.2 — A1 Retry Cap & A5 Uncertain-Commit Protection', () => {
    const STORE_ID = '00000000-0000-0000-0000-000000000001';
    const ACTOR = {
      storeId: STORE_ID,
      authType: 'staff_pin' as const,
      staffMemberId: '44444444-4444-4444-8444-444444444444',
      role: 'staff' as const,
    };

    function createStoreHarness(
      initialRecords: ReturnType<typeof buildOfflineTransactionRecord>[]
    ) {
      const store = new Map(initialRecords.map((r) => [r.localId, r]));
      const transitions: Array<{ id: string; from: string; to: string }> = [];

      const deps = {
        loadTransactions: async () => Array.from(store.values()),
        transitionTransaction: async (
          id: string,
          nextState: ReturnType<typeof buildOfflineTransactionRecord>['state'],
          patch?: Partial<
            Omit<
              ReturnType<typeof buildOfflineTransactionRecord>,
              'localId' | 'idempotencyKey' | 'schemaVersion' | 'state'
            >
          >
        ) => {
          const cur = store.get(id)!;
          assertValidTransactionTransition(cur.state, nextState, id);
          transitions.push({ id, from: cur.state, to: nextState });
          const updated = {
            ...cur,
            ...patch,
            localId: cur.localId,
            idempotencyKey: cur.idempotencyKey,
            state: nextState,
          };
          store.set(id, updated);
          return updated;
        },
        recordLastSyncAt: async () => {},
        broadcastUpdate: () => {},
      };

      return { store, transitions, deps };
    }

    it('A1.1: thrown network error below retry limit transitions to RETRYABLE_FAILURE with backoff and preserves uncertainty', async () => {
      const orderId = '11111111-1111-4111-8111-000000000001';
      const rec = buildOfflineTransactionRecord({
        order: makeOrder({ id: orderId }),
        state: 'PENDING_SYNC',
        storeId: STORE_ID,
        authType: 'staff_pin',
        maxAttempts: 3,
      });
      const { store, deps } = createStoreHarness([rec]);
      const nowMs = Date.parse('2026-12-09T10:00:00.000Z');
      const submitMock = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));

      const batch = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        nowMs,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: vi.fn() },
      });

      expect(batch.retryableFailureCount).toBe(1);
      expect(batch.manualReviewCount).toBe(0);
      expect(batch.results[0].outcome).toBe('RETRYABLE_FAILURE');

      const updated = store.get(orderId)!;
      expect(updated.state).toBe('RETRYABLE_FAILURE');
      expect(updated.retryMetadata.attemptCount).toBe(1);
      expect(updated.retryMetadata.nextRetryAt).not.toBeNull();
      expect(Date.parse(updated.retryMetadata.nextRetryAt!)).toBeGreaterThan(nowMs);
      expect(updated.retryMetadata.lastTimeoutUncertain).toBe(true);
      expect(updated.requiresAuth).toBe(false);
      expect(updated.idempotencyKey).toBe(orderId);
    });

    it('A1.2: thrown network error at retry limit transitions to MANUAL_REVIEW with nextRetryAt=null and is not auto-retried', async () => {
      const orderId = '11111111-1111-4111-8111-000000000002';
      const rec = buildOfflineTransactionRecord({
        order: makeOrder({ id: orderId }),
        state: 'RETRYABLE_FAILURE',
        storeId: STORE_ID,
        authType: 'staff_pin',
        maxAttempts: 3,
      });
      rec.retryMetadata.attemptCount = 2; // next attempt is #3 == maxAttempts
      const { store, deps } = createStoreHarness([rec]);
      const submitMock = vi.fn().mockRejectedValueOnce(new Error('Network socket hang up'));

      const batch = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: vi.fn() },
      });

      expect(batch.manualReviewCount).toBe(1);
      expect(batch.retryableFailureCount).toBe(0);
      expect(batch.results[0].outcome).toBe('MANUAL_REVIEW');

      const updated = store.get(orderId)!;
      expect(updated.state).toBe('MANUAL_REVIEW');
      expect(updated.retryMetadata.attemptCount).toBe(3);
      expect(updated.retryMetadata.nextRetryAt).toBeNull();
      expect(updated.retryMetadata.lastTimeoutUncertain).toBe(true);
      expect(updated.lastError).toMatch(/Max automatic retries \(3\) reached/i);
      expect(updated.lastError).toMatch(/Network socket hang up/i);

      // Subsequent automatic batch MUST NOT retry MANUAL_REVIEW records
      const secondBatch = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: vi.fn() },
      });
      expect(secondBatch.totalEligible).toBe(0);
      expect(submitMock).toHaveBeenCalledTimes(1);
    });

    it('A1.3: thrown timeout at retry limit transitions to MANUAL_REVIEW with nextRetryAt=null and preserves uncertainty', async () => {
      const orderId = '11111111-1111-4111-8111-000000000003';
      const rec = buildOfflineTransactionRecord({
        order: makeOrder({ id: orderId }),
        state: 'RETRYABLE_FAILURE',
        storeId: STORE_ID,
        authType: 'staff_pin',
        maxAttempts: 2,
      });
      rec.retryMetadata.attemptCount = 1; // next attempt is #2 == maxAttempts
      const { store, deps } = createStoreHarness([rec]);
      const submitMock = vi.fn().mockRejectedValueOnce(new Error('ETIMEDOUT waiting for database'));

      const batch = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: vi.fn() },
      });

      expect(batch.manualReviewCount).toBe(1);
      const updated = store.get(orderId)!;
      expect(updated.state).toBe('MANUAL_REVIEW');
      expect(updated.retryMetadata.attemptCount).toBe(2);
      expect(updated.retryMetadata.nextRetryAt).toBeNull();
      expect(updated.retryMetadata.lastTimeoutUncertain).toBe(true);
      expect(updated.lastError).toMatch(/Max automatic retries \(2\) reached.*ETIMEDOUT/i);
    });

    it('A1.4: thrown authentication error sets requiresAuth=true, nextRetryAt=null, and halts remaining batch retries', async () => {
      const id1 = '11111111-1111-4111-8111-000000000004';
      const id2 = '11111111-1111-4111-8111-000000000005';
      const rec1 = buildOfflineTransactionRecord({
        order: makeOrder({ id: id1, createdAt: '2026-12-09T09:00:00.000Z' }),
        state: 'PENDING_SYNC',
        storeId: STORE_ID,
        authType: 'staff_pin',
      });
      const rec2 = buildOfflineTransactionRecord({
        order: makeOrder({ id: id2, createdAt: '2026-12-09T09:01:00.000Z' }),
        state: 'PENDING_SYNC',
        storeId: STORE_ID,
        authType: 'staff_pin',
      });
      const { store, deps } = createStoreHarness([rec1, rec2]);
      const submitMock = vi
        .fn()
        .mockRejectedValueOnce(new Error('Authentication required: session expired'));

      const batch = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: vi.fn() },
      });

      expect(batch.authExpired).toBe(true);
      expect(batch.retryableFailureCount).toBe(1);
      expect(batch.results).toHaveLength(1);
      expect(batch.results[0].outcome).toBe('AUTH_REQUIRED');
      expect(submitMock).toHaveBeenCalledTimes(1);

      const updated1 = store.get(id1)!;
      expect(updated1.state).toBe('RETRYABLE_FAILURE');
      expect(updated1.requiresAuth).toBe(true);
      expect(updated1.lastErrorKind).toBe('auth_expired');
      expect(updated1.retryMetadata.nextRetryAt).toBeNull();
      expect(store.get(id2)!.state).toBe('PENDING_SYNC');
    });

    it('A1.5: thrown validation and rejection errors transition through SERVER_REJECTED to MANUAL_REVIEW with nextRetryAt=null', async () => {
      const valId = '11111111-1111-4111-8111-000000000006';
      const rejId = '11111111-1111-4111-8111-000000000007';
      const recVal = buildOfflineTransactionRecord({
        order: makeOrder({ id: valId, createdAt: '2026-12-09T09:00:00.000Z' }),
        state: 'PENDING_SYNC',
        storeId: STORE_ID,
        authType: 'staff_pin',
      });
      const recRej = buildOfflineTransactionRecord({
        order: makeOrder({ id: rejId, createdAt: '2026-12-09T09:01:00.000Z' }),
        state: 'PENDING_SYNC',
        storeId: STORE_ID,
        authType: 'staff_pin',
      });
      const { store, transitions, deps } = createStoreHarness([recVal, recRej]);
      const submitMock = vi
        .fn()
        .mockRejectedValueOnce(new Error('Price mismatch: menu item price updated'))
        .mockRejectedValueOnce(new Error('Owner Rejected: duplicate counter receipt'));

      const batch = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: vi.fn() },
      });

      expect(batch.manualReviewCount).toBe(2);
      expect(batch.retryableFailureCount).toBe(0);

      expect(store.get(valId)!.state).toBe('MANUAL_REVIEW');
      expect(store.get(valId)!.lastErrorKind).toBe('validation');
      expect(store.get(valId)!.retryMetadata.nextRetryAt).toBeNull();
      expect(store.get(valId)!.retryMetadata.lastTimeoutUncertain).toBe(false);
      expect(
        transitions.filter((t) => t.id === valId).map((t) => t.to)
      ).toEqual(['SYNCING', 'SERVER_REJECTED', 'MANUAL_REVIEW']);

      expect(store.get(rejId)!.state).toBe('MANUAL_REVIEW');
      expect(store.get(rejId)!.lastErrorKind).toBe('rejected');
      expect(store.get(rejId)!.serverReviewStatus).toBe('REJECTED');
      expect(store.get(rejId)!.retryMetadata.nextRetryAt).toBeNull();
      expect(
        transitions.filter((t) => t.id === rejId).map((t) => t.to)
      ).toEqual(['SYNCING', 'SERVER_REJECTED', 'MANUAL_REVIEW']);

      // Neither MANUAL_REVIEW record is auto-retried on next batch
      const nextBatch = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: vi.fn() },
      });
      expect(nextBatch.totalEligible).toBe(0);
    });

    it('A5.6: when lookupOrderStatus() throws, record is NOT stuck in SYNCING, preserves uncertainty, skips catalog/submission, and respects maxAttempts', async () => {
      const orderId = '11111111-1111-4111-8111-000000000008';
      const rec = buildOfflineTransactionRecord({
        order: makeOrder({ id: orderId }),
        state: 'RETRYABLE_FAILURE',
        storeId: STORE_ID,
        authType: 'staff_pin',
        maxAttempts: 2,
      });
      rec.retryMetadata.lastTimeoutUncertain = true;
      const { store, deps } = createStoreHarness([rec]);

      // Authoritative catalog with a CHANGED price — must NOT cause rejection when lookup fails
      const changedPriceCatalog: MenuItem[] = [
        {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Belgian Dark Scoop',
          categoryId: 'gelato',
          basePricePaise: 19900, // Changed from 15000 -> 19900
          interactionType: 'direct',
          variants: [],
        },
      ];

      const lookupMock = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'));
      const submitMock = vi.fn();

      // Attempt 1 (below cap): RETRYABLE_FAILURE, NOT stuck in SYNCING, uncertainty preserved
      const batch1 = await runOfflineSyncBatch({
        actor: ACTOR,
        catalogItems: changedPriceCatalog,
        catalogIsAuthoritative: true,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });

      expect(batch1.retryableFailureCount).toBe(1);
      expect(submitMock).not.toHaveBeenCalled();
      expect(store.get(orderId)!.state).toBe('RETRYABLE_FAILURE');
      expect(store.get(orderId)!.retryMetadata.attemptCount).toBe(1);
      expect(store.get(orderId)!.retryMetadata.lastTimeoutUncertain).toBe(true);

      // Attempt 2 (at maxAttempts=2): transitions to MANUAL_REVIEW, uncertainty still preserved
      const batch2 = await runOfflineSyncBatch({
        actor: ACTOR,
        catalogItems: changedPriceCatalog,
        catalogIsAuthoritative: true,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });

      expect(batch2.manualReviewCount).toBe(1);
      expect(submitMock).not.toHaveBeenCalled();
      expect(store.get(orderId)!.state).toBe('MANUAL_REVIEW');
      expect(store.get(orderId)!.retryMetadata.attemptCount).toBe(2);
      expect(store.get(orderId)!.retryMetadata.nextRetryAt).toBeNull();
      expect(store.get(orderId)!.retryMetadata.lastTimeoutUncertain).toBe(true);
      expect(store.get(orderId)!.lastError).toMatch(/Max automatic retries \(2\) reached/i);
    });

    it('A5.7 & A5.8: when lookupOrderStatus() returns success: false, does NOT invoke catalog pre-check or submission, preserves uncertainty, and classifies auth/retry cap', async () => {
      const orderId = '11111111-1111-4111-8111-000000000009';
      const rec = buildOfflineTransactionRecord({
        order: makeOrder({ id: orderId }),
        state: 'RETRYABLE_FAILURE',
        storeId: STORE_ID,
        authType: 'staff_pin',
        maxAttempts: 2,
      });
      rec.retryMetadata.lastTimeoutUncertain = true;
      const { store, deps } = createStoreHarness([rec]);

      // Price-changed catalog that WOULD trigger validation rejection if lookup fell through
      const changedPriceCatalog: MenuItem[] = [
        {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Belgian Dark Scoop',
          categoryId: 'gelato',
          basePricePaise: 25000, // Changed from 15000
          interactionType: 'direct',
          variants: [],
        },
      ];

      const submitMock = vi.fn();
      const lookupMock = vi
        .fn()
        // 1st call: auth_expired failure
        .mockResolvedValueOnce({
          success: false,
          found: false,
          error: 'Authentication required. Session expired.',
        })
        // 2nd call: network failure at retry cap (attempt 2 == maxAttempts)
        .mockResolvedValueOnce({
          success: false,
          found: false,
          error: 'HTTP 502 Bad Gateway',
        });

      const batch1 = await runOfflineSyncBatch({
        actor: ACTOR,
        catalogItems: changedPriceCatalog,
        catalogIsAuthoritative: true,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });

      expect(batch1.authExpired).toBe(true);
      expect(batch1.results[0].outcome).toBe('AUTH_REQUIRED');
      expect(submitMock).not.toHaveBeenCalled();
      expect(store.get(orderId)!.state).toBe('RETRYABLE_FAILURE');
      expect(store.get(orderId)!.requiresAuth).toBe(true);
      expect(store.get(orderId)!.retryMetadata.nextRetryAt).toBeNull();
      expect(store.get(orderId)!.retryMetadata.lastTimeoutUncertain).toBe(true);

      // H1 remediation: an auth-locked record is never resubmitted by any entry
      // point (forced or not). Only the authorized stale-auth clear after a
      // server-verified relogin may lift that restriction.
      const authLockedBatch = await runOfflineSyncBatch({
        actor: ACTOR,
        catalogItems: changedPriceCatalog,
        catalogIsAuthoritative: true,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });
      expect(authLockedBatch.totalEligible).toBe(0);
      expect(submitMock).not.toHaveBeenCalled();
      expect(store.get(orderId)!.requiresAuth).toBe(true);

      const clearRes = await clearStaleAuthRequirementsAfterStaffRelogin({
        actor: ACTOR,
        serverVerified: true,
        deps,
      });
      expect(clearRes.clearedIds).toContain(orderId);

      const batch2 = await runOfflineSyncBatch({
        actor: ACTOR,
        catalogItems: changedPriceCatalog,
        catalogIsAuthoritative: true,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });

      expect(batch2.manualReviewCount).toBe(1);
      expect(submitMock).not.toHaveBeenCalled();
      expect(store.get(orderId)!.state).toBe('MANUAL_REVIEW');
      expect(store.get(orderId)!.retryMetadata.nextRetryAt).toBeNull();
      expect(store.get(orderId)!.retryMetadata.lastTimeoutUncertain).toBe(true);
      // Confirm it was NOT rejected due to catalog price change
      expect(store.get(orderId)!.lastError).not.toMatch(/Price changed/i);
    });

    it('A5.9 & A5.10: Failed to fetch, fetch failed, and HTTP 502/503/504 preserve uncertainty without misclassifying validation errors', async () => {
      // Direct helper classification checks
      expect(isUncertainTimeoutError('Failed to fetch')).toBe(true);
      expect(isUncertainTimeoutError('fetch failed')).toBe(true);
      expect(isUncertainTimeoutError('NetworkError when attempting to fetch resource')).toBe(true);
      expect(isUncertainTimeoutError('HTTP 502')).toBe(true);
      expect(isUncertainTimeoutError('HTTP 503')).toBe(true);
      expect(isUncertainTimeoutError('HTTP 504')).toBe(true);
      expect(isUncertainTimeoutError('502 Bad Gateway')).toBe(true);
      expect(isUncertainTimeoutError('503 Service Unavailable')).toBe(true);
      expect(isUncertainTimeoutError('504 Gateway Timeout')).toBe(true);

      // Validation / auth / rejection errors MUST NOT be marked uncertain
      expect(isUncertainTimeoutError('Invalid payment total')).toBe(false);
      expect(isUncertainTimeoutError('Price mismatch for item 502')).toBe(false);
      expect(isUncertainTimeoutError('Validation error: lost item reference')).toBe(false);
      expect(isUncertainTimeoutError('Order #502 is invalid')).toBe(false);
      expect(isUncertainTimeoutError('Authentication required')).toBe(false);

      const transportMessages = [
        'Failed to fetch',
        'fetch failed',
        'HTTP 502',
        'HTTP 503',
        'HTTP 504',
      ];

      for (let i = 0; i < transportMessages.length; i++) {
        const orderId = `11111111-1111-4111-8111-00000000010${i}`;
        const rec = buildOfflineTransactionRecord({
          order: makeOrder({ id: orderId }),
          state: 'PENDING_SYNC',
          storeId: STORE_ID,
          authType: 'staff_pin',
        });
        const { store, deps } = createStoreHarness([rec]);
        const submitMock = vi.fn().mockResolvedValueOnce({
          success: false,
          error: transportMessages[i],
        });

        const batch = await runOfflineSyncBatch({
          actor: ACTOR,
          force: true,
          deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: vi.fn() },
        });

        expect(batch.retryableFailureCount).toBe(1);
        const updated = store.get(orderId)!;
        expect(updated.state).toBe('RETRYABLE_FAILURE');
        expect(updated.lastErrorKind).toBe('network');
        expect(updated.retryMetadata.lastTimeoutUncertain).toBe(true);
      }
    });

    it('A5.12: existing approved delayed offline order transitions to COMPLETED and is NEVER moved back to PENDING_OWNER_REVIEW', async () => {
      const orderId = '11111111-1111-4111-8111-000000000012';
      const rec = buildOfflineTransactionRecord({
        order: makeOrder({ id: orderId }),
        state: 'RETRYABLE_FAILURE',
        storeId: STORE_ID,
        authType: 'staff_pin',
      });
      rec.retryMetadata.lastTimeoutUncertain = true;
      const { store, transitions, deps } = createStoreHarness([rec]);

      const submitMock = vi.fn();
      const lookupMock = vi.fn().mockResolvedValueOnce({
        success: true,
        found: true,
        location: 'delayed_offline_orders',
        // Even if a legacy status field reports PENDING_OWNER_REVIEW, reviewStatus=APPROVED is authoritative
        status: 'PENDING_OWNER_REVIEW',
        reviewStatus: 'APPROVED',
        data: {
          order_id: orderId,
          token_terminal: 'T1',
          token_seq: 88,
          business_date: '2026-12-09',
          review_status: 'APPROVED',
          reviewed_at: '2026-12-09T10:15:00.000Z',
          server_received_at: '2026-12-09T10:05:00.000Z',
        },
      });

      // Even if catalog prices changed in the meantime, approved server order must NOT be rejected
      const changedCatalog: MenuItem[] = [
        {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Belgian Dark Scoop',
          categoryId: 'gelato',
          basePricePaise: 29900,
          interactionType: 'direct',
          variants: [],
        },
      ];

      const batch = await runOfflineSyncBatch({
        actor: ACTOR,
        catalogItems: changedCatalog,
        catalogIsAuthoritative: true,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });

      expect(lookupMock).toHaveBeenCalledWith(orderId);
      expect(submitMock).not.toHaveBeenCalled();
      expect(batch.syncedCount).toBe(1);
      expect(batch.pendingOwnerReviewCount).toBe(0);
      expect(batch.results[0].outcome).toBe('COMPLETED');

      const updated = store.get(orderId)!;
      expect(updated.state).toBe('COMPLETED');
      expect(updated.serverReviewStatus).toBe('APPROVED');
      expect(updated.serverToken).toBe('T1-088');
      expect(updated.retryMetadata.lastTimeoutUncertain).toBe(false);
      expect(updated.retryMetadata.nextRetryAt).toBeNull();
      expect(transitions.map((t) => t.to)).toEqual([
        'SYNCING',
        'SERVER_CONFIRMED',
        'COMPLETED',
      ]);
      expect(transitions.map((t) => t.to)).not.toContain('PENDING_OWNER_REVIEW');
    });

    it('A5.12b: handles existing pending and rejected delayed offline orders during pre-flight lookup without submitting duplicates', async () => {
      const pendingId = '11111111-1111-4111-8111-000000000121';
      const rejectedId = '11111111-1111-4111-8111-000000000122';

      const recPending = buildOfflineTransactionRecord({
        order: makeOrder({ id: pendingId, createdAt: '2026-12-09T09:00:00.000Z' }),
        state: 'RETRYABLE_FAILURE',
        storeId: STORE_ID,
        authType: 'staff_pin',
        lastTimeoutUncertain: true,
      });
      const recRejected = buildOfflineTransactionRecord({
        order: makeOrder({ id: rejectedId, createdAt: '2026-12-09T09:01:00.000Z' }),
        state: 'RETRYABLE_FAILURE',
        storeId: STORE_ID,
        authType: 'staff_pin',
        lastTimeoutUncertain: true,
      });

      expect(recPending.retryMetadata.lastTimeoutUncertain).toBe(true);
      expect(recRejected.retryMetadata.lastTimeoutUncertain).toBe(true);

      const { store, transitions, deps } = createStoreHarness([recPending, recRejected]);
      const submitMock = vi.fn();
      const lookupMock = vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          found: true,
          location: 'delayed_offline_orders',
          status: 'PENDING_OWNER_REVIEW',
          reviewStatus: 'PENDING_REVIEW',
          data: {
            order_id: pendingId,
            business_date: '2026-12-09',
            server_received_at: '2026-12-09T09:05:00.000Z',
          },
        })
        .mockResolvedValueOnce({
          success: true,
          found: true,
          location: 'delayed_offline_orders',
          status: 'REJECTED',
          reviewStatus: 'REJECTED',
          rejectionReason: 'Cash count mismatch',
          data: {
            order_id: rejectedId,
            rejection_reason: 'Cash count mismatch',
          },
        });

      const batch = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(batch.pendingOwnerReviewCount).toBe(1);
      expect(batch.manualReviewCount).toBe(1);

      expect(store.get(pendingId)!.state).toBe('PENDING_OWNER_REVIEW');
      expect(store.get(pendingId)!.serverReviewStatus).toBe('PENDING_REVIEW');
      expect(store.get(pendingId)!.retryMetadata.lastTimeoutUncertain).toBe(false);

      expect(store.get(rejectedId)!.state).toBe('MANUAL_REVIEW');
      expect(store.get(rejectedId)!.serverReviewStatus).toBe('REJECTED');
      expect(store.get(rejectedId)!.lastError).toMatch(/Cash count mismatch/i);
      expect(store.get(rejectedId)!.retryMetadata.lastTimeoutUncertain).toBe(false);
      expect(
        transitions.filter((t) => t.id === rejectedId).map((t) => t.to)
      ).toEqual(['SYNCING', 'SERVER_REJECTED', 'MANUAL_REVIEW']);
    });

    it('A5.13: preserves the exact original client-generated UUID across lookup failures, thrown retries, and eventual submission', async () => {
      const stableUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const rec = buildOfflineTransactionRecord({
        order: makeOrder({ id: stableUuid }),
        state: 'PENDING_SYNC',
        storeId: STORE_ID,
        authType: 'staff_pin',
        maxAttempts: 5,
      });
      const { store, deps } = createStoreHarness([rec]);

      const lookupMock = vi
        .fn()
        // Retry 2: lookup fails with 503
        .mockResolvedValueOnce({
          success: false,
          found: false,
          error: 'HTTP 503',
        })
        // Retry 3: lookup confirms order is NOT on server yet
        .mockResolvedValueOnce({
          success: true,
          found: false,
        });

      const submitMock = vi
        .fn()
        // Attempt 1: throws Failed to fetch -> marks lastTimeoutUncertain=true
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        // Attempt 3 (after lookup found: false): succeeds into delayed owner review
        .mockResolvedValueOnce({
          success: true,
          orderId: stableUuid,
          delayedReview: true,
          reviewStatus: 'PENDING_REVIEW',
          data: {
            order_id: stableUuid,
            status: 'PENDING_OWNER_REVIEW',
            review_status: 'PENDING_REVIEW',
            business_date: '2026-12-09',
            server_received_at: '2026-12-09T10:20:00.000Z',
          },
        });

      // Attempt 1: submission throws -> RETRYABLE_FAILURE with lastTimeoutUncertain=true
      await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });
      expect(store.get(stableUuid)!.localId).toBe(stableUuid);
      expect(store.get(stableUuid)!.idempotencyKey).toBe(stableUuid);
      expect(store.get(stableUuid)!.retryMetadata.lastTimeoutUncertain).toBe(true);

      // Attempt 2: lookup returns 503 -> does NOT submit, preserves UUID & uncertainty
      await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });
      expect(lookupMock).toHaveBeenNthCalledWith(1, stableUuid);
      expect(submitMock).toHaveBeenCalledTimes(1);
      expect(store.get(stableUuid)!.idempotencyKey).toBe(stableUuid);
      expect(store.get(stableUuid)!.retryMetadata.lastTimeoutUncertain).toBe(true);

      // Attempt 3: lookup returns found=false -> submits with exact same UUID -> PENDING_OWNER_REVIEW
      const batch3 = await runOfflineSyncBatch({
        actor: ACTOR,
        force: true,
        deps: { ...deps, submitOfflineOrder: submitMock, lookupOrderStatus: lookupMock },
      });
      expect(lookupMock).toHaveBeenNthCalledWith(2, stableUuid);
      expect(submitMock).toHaveBeenCalledTimes(2);
      expect(submitMock.mock.calls[0][0].id).toBe(stableUuid);
      expect(submitMock.mock.calls[1][0].id).toBe(stableUuid);
      expect(batch3.pendingOwnerReviewCount).toBe(1);
      expect(batch3.results[0].idempotencyKey).toBe(stableUuid);
      expect(store.get(stableUuid)!.state).toBe('PENDING_OWNER_REVIEW');
      expect(store.get(stableUuid)!.localId).toBe(stableUuid);
      expect(store.get(stableUuid)!.idempotencyKey).toBe(stableUuid);
      expect(store.get(stableUuid)!.retryMetadata.lastTimeoutUncertain).toBe(false);
    });
  });
});
