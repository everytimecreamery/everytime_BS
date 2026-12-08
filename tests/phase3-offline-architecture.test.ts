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
});
