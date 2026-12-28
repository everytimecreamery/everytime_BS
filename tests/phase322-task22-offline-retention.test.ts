import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  OFFLINE_MIN_RETENTION_RECORDS,
  OFFLINE_PROTECTED_BUSINESS_DAYS,
  evaluateOfflineRetention,
  isOfflineRecordEligibleForPruning,
  pruneOfflineTransactionRecords,
  resolveOfflineRetentionBusinessDates,
  saveOfflineTransactionRecord,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';

// ---------------------------------------------------------------------------
// Deterministic in-memory IndexedDB shim with quota-failure injection.
// ---------------------------------------------------------------------------
interface StoreMeta {
  keyPath: string;
  rows: Map<string, unknown>;
  indexes: Set<string>;
}

interface ShimControl {
  maxRows?: number | null;
  failPut?: Error | null;
  putAttempts?: number;
  deleteCount?: number;
}

function createShimFactory(control: ShimControl = {}): IDBFactory {
  const databases = new Map<string, { stores: Map<string, StoreMeta> }>();

  const makeReq = <T = unknown>() => ({
    result: undefined as T | undefined,
    error: null as unknown,
    onsuccess: null as ((ev: Event) => void) | null,
    onerror: null as ((ev: Event) => void) | null,
    onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
  });

  const buildStore = (meta: StoreMeta) => ({
    keyPath: meta.keyPath,
    indexNames: { contains: (n: string) => meta.indexes.has(n) },
    createIndex: (n: string) => {
      meta.indexes.add(n);
      return {};
    },
    put: (value: Record<string, unknown>) => {
      const req = makeReq<string>();
      queueMicrotask(() => {
        control.putAttempts = (control.putAttempts ?? 0) + 1;
        const key = String(value[meta.keyPath]);
        const isNew = !meta.rows.has(key);
        const quotaBlocked =
          typeof control.maxRows === 'number' && isNew && meta.rows.size >= control.maxRows;
        if (control.failPut || quotaBlocked) {
          req.error =
            control.failPut ??
            Object.assign(new Error('Quota exceeded'), { name: 'QuotaExceededError' });
          req.onerror?.(new Event('error'));
          return;
        }
        meta.rows.set(key, structuredClone(value));
        req.result = key;
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    get: (key: string) => {
      const req = makeReq<unknown>();
      queueMicrotask(() => {
        const value = meta.rows.get(String(key));
        req.result = value === undefined ? undefined : structuredClone(value);
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    getAll: () => {
      const req = makeReq<unknown[]>();
      queueMicrotask(() => {
        req.result = Array.from(meta.rows.values()).map((v) => structuredClone(v));
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    delete: (key: string) => {
      const req = makeReq<void>();
      queueMicrotask(() => {
        meta.rows.delete(String(key));
        control.deleteCount = (control.deleteCount ?? 0) + 1;
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
    clear: () => {
      const req = makeReq<void>();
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
        const oldVersion = dbMeta ? version : 0;
        if (!dbMeta) {
          dbMeta = { stores: new Map() };
          databases.set(name, dbMeta);
        }
        const dbProxy: Record<string, unknown> = {
          name,
          version,
          objectStoreNames: { contains: (s: string) => dbMeta!.stores.has(s) },
          createObjectStore: (s: string, opts?: { keyPath?: string }) => {
            const meta: StoreMeta = {
              keyPath: opts?.keyPath || 'id',
              rows: new Map(),
              indexes: new Set(),
            };
            dbMeta!.stores.set(s, meta);
            return buildStore(meta);
          },
          transaction: (storeNames: string | string[]) => {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            return {
              error: null,
              oncomplete: null as ((ev: Event) => void) | null,
              onerror: null as ((ev: Event) => void) | null,
              onabort: null as ((ev: Event) => void) | null,
              objectStore: (s: string) => {
                const meta = dbMeta!.stores.get(s);
                if (!names.includes(s) || !meta) throw new Error(`Missing store ${s}`);
                return buildStore(meta);
              },
              __complete: () => undefined,
            };
          },
          close: () => undefined,
        };
        // Wire the completion event onto every transaction created from now on.
        const originalTransaction = dbProxy.transaction as (s: string | string[]) => {
          oncomplete: ((ev: Event) => void) | null;
        };
        dbProxy.transaction = (storeNames: string | string[]) => {
          const tx = originalTransaction(storeNames);
          setTimeout(() => tx.oncomplete?.(new Event('complete')), 0);
          return tx;
        };
        req.result = dbProxy;
        if (oldVersion === 0) {
          (req as Record<string, unknown>).transaction = (
            dbProxy.transaction as (s: string[]) => unknown
          )([]);
          req.onupgradeneeded?.({
            oldVersion,
            newVersion: version,
          } as unknown as IDBVersionChangeEvent);
        }
        req.onsuccess?.(new Event('success'));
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
const STAFF_ID = '44444444-4444-4444-8444-444444444441';

function makeRecord(overrides: Partial<OfflineTransactionRecord> = {}): OfflineTransactionRecord {
  const localId = overrides.localId ?? crypto.randomUUID();
  const record: OfflineTransactionRecord = {
    schemaVersion: 1,
    localId,
    idempotencyKey: localId,
    storeId: STORE_ID,
    terminalId: null,
    cashierRef: {
      cashierId: null,
      staffMemberId: STAFF_ID,
      staffMemberName: 'Rohan Sharma',
      authType: 'staff_pin',
    },
    billingSessionId: null,
    businessDate: '2026-01-01',
    createdAt: '2026-01-01T05:00:00.000Z',
    completedAt: '2026-01-01T05:00:00.000Z',
    cartSnapshot: [],
    pricingSnapshot: {
      subtotalPaise: 10000,
      discountPaise: 0,
      discountPercent: 0,
      discountType: 'none',
      taxPaise: 500,
      cgstPaise: 250,
      sgstPaise: 250,
      totalPaise: 10500,
    },
    paymentBreakdown: [{ method: 'cash', amountPaise: 10500, upiUtr: null }],
    paymentMethod: 'CASH',
    paymentConfirmationStatus: 'SERVER_CONFIRMED',
    state: 'COMPLETED',
    retryMetadata: {
      attemptCount: 0,
      maxAttempts: 10,
      nextRetryAt: null,
      lastAttemptAt: null,
      lastTimeoutUncertain: false,
    },
    lastError: null,
    lastErrorKind: null,
    serverOrderId: localId,
    serverToken: '#001',
    serverBusinessDate: '2026-01-01',
    serverReceivedAt: '2026-01-01T05:00:00.000Z',
    serverReviewStatus: null,
    requiresAuth: false,
    localToken: '#001',
    updatedAt: '2026-01-01T05:00:00.000Z',
    ...overrides,
  };
  if (!overrides.idempotencyKey) {
    record.idempotencyKey = record.localId;
  }
  return record;
}

function makeOldRecords(count: number, baseMs = Date.UTC(2026, 0, 1, 5)): OfflineTransactionRecord[] {
  return Array.from({ length: count }, (_, index) =>
    makeRecord({
      serverReceivedAt: new Date(baseMs + index * 60_000).toISOString(),
      createdAt: new Date(baseMs + index * 60_000).toISOString(),
      completedAt: new Date(baseMs + index * 60_000).toISOString(),
    })
  );
}

async function seed(records: OfflineTransactionRecord[]): Promise<void> {
  for (const record of records) {
    const res = await saveOfflineTransactionRecord(record);
    if (!res.ok) {
      throw new Error(`Seed write failed: ${res.errorCode} ${res.error}`);
    }
  }
}

const NOW = '2026-12-11T10:00:00+05:30';

describe('Phase 3.2.2 Task 2.2 — safe offline retention & pruning', () => {
  beforeEach(() => {
    setGlobalIndexedDB(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setGlobalIndexedDB(undefined);
  });

  describe('business-day window resolution', () => {
    it('resolves today and the previous Asia/Kolkata business day', () => {
      expect(resolveOfflineRetentionBusinessDates(NOW)).toEqual({
        todayBusinessDate: '2026-12-11',
        previousBusinessDate: '2026-12-10',
      });
    });

    it('honours the midnight IST boundary deterministically', () => {
      expect(resolveOfflineRetentionBusinessDates('2026-12-11T00:00:00+05:30')).toEqual({
        todayBusinessDate: '2026-12-11',
        previousBusinessDate: '2026-12-10',
      });
      expect(resolveOfflineRetentionBusinessDates('2026-12-10T23:59:59+05:30')).toEqual({
        todayBusinessDate: '2026-12-10',
        previousBusinessDate: '2026-12-09',
      });
      expect(OFFLINE_PROTECTED_BUSINESS_DAYS).toBe(2);
    });
  });

  describe('record eligibility (fail closed)', () => {
    const previous = '2026-12-10';

    it('accepts only a COMPLETED, server-confirmed record older than the protected window', () => {
      expect(isOfflineRecordEligibleForPruning(makeRecord(), previous)).toBe(true);
    });

    it.each([
      'DRAFT',
      'LOCAL_PERSISTED',
      'PENDING_SYNC',
      'SYNCING',
      'RETRYABLE_FAILURE',
      'SERVER_CONFIRMED',
      'PENDING_OWNER_REVIEW',
      'SERVER_REJECTED',
      'MANUAL_REVIEW',
    ] as const)('never prunes state %s', (state) => {
      expect(isOfflineRecordEligibleForPruning(makeRecord({ state }), previous)).toBe(false);
    });

    it('never prunes unconfirmed payment status', () => {
      expect(
        isOfflineRecordEligibleForPruning(
          makeRecord({ paymentConfirmationStatus: 'UNCONFIRMED_LOCAL' }),
          previous
        )
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(
          makeRecord({ paymentConfirmationStatus: 'AWAITING_OWNER_REVIEW' }),
          previous
        )
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(
          makeRecord({ paymentConfirmationStatus: 'REJECTED' }),
          previous
        )
      ).toBe(false);
    });

    it('never prunes pending or rejected Owner review records', () => {
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverReviewStatus: 'PENDING_REVIEW' }), previous)
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverReviewStatus: 'REJECTED' }), previous)
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverReviewStatus: 'APPROVED' }), previous)
      ).toBe(true);
    });

    it('never prunes missing, blank, or non-UUID server order ids', () => {
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverOrderId: null }), previous)
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverOrderId: '   ' }), previous)
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverOrderId: 'not-a-uuid' }), previous)
      ).toBe(false);
    });

    it('never prunes missing or invalid server confirmation timestamps', () => {
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverReceivedAt: null }), previous)
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverReceivedAt: '' }), previous)
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverReceivedAt: 'not-a-date' }), previous)
      ).toBe(false);
    });

    it('never prunes missing or invalid server business dates', () => {
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverBusinessDate: null }), previous)
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(makeRecord({ serverBusinessDate: '2026-13-40' }), previous)
      ).toBe(false);
    });

    it('never prunes a record inside the current or previous business day', () => {
      expect(
        isOfflineRecordEligibleForPruning(
          makeRecord({ serverBusinessDate: '2026-12-11' }),
          previous
        )
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(
          makeRecord({ serverBusinessDate: '2026-12-10' }),
          previous
        )
      ).toBe(false);
      expect(
        isOfflineRecordEligibleForPruning(
          makeRecord({ serverBusinessDate: '2026-12-09' }),
          previous
        )
      ).toBe(true);
    });
  });

  describe('retention evaluation & minimum floor', () => {
    it('prunes nothing when fewer than 200 records exist', () => {
      const records = makeOldRecords(199);
      const evaluation = evaluateOfflineRetention(records, { now: NOW });
      expect(evaluation.totalRecords).toBe(199);
      expect(evaluation.eligibleIds).toHaveLength(199);
      expect(evaluation.prunableIds).toEqual([]);
      expect(evaluation.minimumProtectedIds).toHaveLength(199);
    });

    it('keeps exactly the newest 200 records and prunes older eligible ones', () => {
      const records = makeOldRecords(250);
      const evaluation = evaluateOfflineRetention(records, { now: NOW });
      expect(evaluation.minimumProtectedIds).toHaveLength(OFFLINE_MIN_RETENTION_RECORDS);
      expect(evaluation.prunableIds).toHaveLength(50);

      const pruned = new Set(evaluation.prunableIds);
      const retained = records.filter((r) => !pruned.has(r.localId));
      expect(retained).toHaveLength(200);
      // The oldest 50 (by serverReceivedAt) are the pruned ones.
      const orderedAsc = [...records].sort(
        (a, b) => new Date(a.serverReceivedAt!).getTime() - new Date(b.serverReceivedAt!).getTime()
      );
      expect(evaluation.prunableIds.sort()).toEqual(
        orderedAsc.slice(0, 50).map((r) => r.localId).sort()
      );
    });

    it('orders ties deterministically by localId and never over-prunes', () => {
      const records = makeOldRecords(201).map((r) => ({
        ...r,
        serverReceivedAt: '2026-01-01T05:00:00.000Z',
      }));
      const first = evaluateOfflineRetention(records, { now: NOW });
      const second = evaluateOfflineRetention([...records].reverse(), { now: NOW });
      expect(first.prunableIds).toEqual(second.prunableIds);
      expect(first.prunableIds).toHaveLength(1);

      const highestId = [...records].sort((a, b) => b.localId.localeCompare(a.localId))[0].localId;
      expect(first.prunableIds).toEqual([highestId]);
    });

    it('never lowers the 200-record floor even if a caller requests less', () => {
      const evaluation = evaluateOfflineRetention(makeOldRecords(250), {
        now: NOW,
        minRetention: 5,
      });
      expect(evaluation.minRetention).toBe(OFFLINE_MIN_RETENTION_RECORDS);
      expect(evaluation.prunableIds).toHaveLength(50);
    });

    it('retains current and previous business days while pruning older days', () => {
      const protectedToday = makeRecord({ serverBusinessDate: '2026-12-11' });
      const protectedPrevious = makeRecord({ serverBusinessDate: '2026-12-10' });
      const prunable = makeOldRecords(201).map((r) => ({
        ...r,
        serverBusinessDate: '2026-12-09',
      }));
      const evaluation = evaluateOfflineRetention(
        [protectedToday, protectedPrevious, ...prunable],
        { now: NOW }
      );
      const ids = new Set(evaluation.prunableIds);
      expect(ids.has(protectedToday.localId)).toBe(false);
      expect(ids.has(protectedPrevious.localId)).toBe(false);
      expect(evaluation.businessDayProtectedIds).toEqual(
        expect.arrayContaining([protectedToday.localId, protectedPrevious.localId])
      );
      expect(evaluation.prunableIds).toHaveLength(1);
    });

    it('retains a record the caller explicitly preserves', () => {
      const records = makeOldRecords(201);
      const oldest = [...records].sort(
        (a, b) => new Date(a.serverReceivedAt!).getTime() - new Date(b.serverReceivedAt!).getTime()
      )[0];
      const evaluation = evaluateOfflineRetention(records, {
        now: NOW,
        preserveLocalIds: [oldest.localId],
      });
      expect(evaluation.prunableIds).not.toContain(oldest.localId);
      expect(evaluation.explicitlyPreservedIds).toEqual([oldest.localId]);
    });
  });

  describe('pruneOfflineTransactionRecords against IndexedDB', () => {
    it('deletes only eligible records and preserves everything else', async () => {
      const control: ShimControl = {};
      setGlobalIndexedDB(createShimFactory(control));

      const pending = makeRecord({
        state: 'PENDING_SYNC',
        paymentConfirmationStatus: 'UNCONFIRMED_LOCAL',
      });
      const manual = makeRecord({ state: 'MANUAL_REVIEW', serverOrderId: null });
      const today = makeRecord({ serverBusinessDate: '2026-12-11' });
      const oldEligible = makeOldRecords(201).map((r) => ({
        ...r,
        serverBusinessDate: '2026-12-09',
      }));
      await seed([pending, manual, today, ...oldEligible]);

      const res = await pruneOfflineTransactionRecords({ now: NOW });
      expect(res.ok).toBe(true);
      expect(res.data?.prunableIds).toHaveLength(1);

      const { getAllOfflineTransactionRecords } = await import('@/lib/offline/indexedDb');
      const remaining = (await getAllOfflineTransactionRecords()).data!;
      expect(remaining).toHaveLength(203);
      expect(remaining.some((r) => r.localId === pending.localId)).toBe(true);
      expect(remaining.some((r) => r.localId === manual.localId)).toBe(true);
      expect(remaining.some((r) => r.localId === today.localId)).toBe(true);
    });
  });

  describe('quota-aware persistence', () => {
    it('prunes once and retries the write exactly once on quota exhaustion', async () => {
      const control: ShimControl = { maxRows: 210 };
      setGlobalIndexedDB(createShimFactory(control));

      await seed(makeOldRecords(210));
      control.putAttempts = 0;

      const fresh = makeRecord({
        state: 'PENDING_SYNC',
        paymentConfirmationStatus: 'UNCONFIRMED_LOCAL',
        serverOrderId: null,
        serverBusinessDate: null,
        serverReceivedAt: null,
      });
      const result = await saveOfflineTransactionRecord(fresh);

      expect(result.ok).toBe(true);
      expect(result.quotaRecovery).toEqual({
        attempted: true,
        prunedCount: 10,
        retrySucceeded: true,
      });
      expect(control.putAttempts).toBe(2);

      const { getAllOfflineTransactionRecords } = await import('@/lib/offline/indexedDb');
      const remaining = (await getAllOfflineTransactionRecords()).data!;
      expect(remaining).toHaveLength(201);
      expect(remaining.some((r) => r.localId === fresh.localId)).toBe(true);
    });

    it('returns an explicit failure when the single retry also fails, and never loops', async () => {
      const control: ShimControl = {};
      setGlobalIndexedDB(createShimFactory(control));

      await seed(makeOldRecords(210));
      control.putAttempts = 0;
      control.failPut = Object.assign(new Error('Quota exceeded'), {
        name: 'QuotaExceededError',
      });

      const fresh = makeRecord({
        state: 'LOCAL_PERSISTED',
        paymentConfirmationStatus: 'UNCONFIRMED_LOCAL',
        serverOrderId: null,
        serverBusinessDate: null,
        serverReceivedAt: null,
      });
      const result = await saveOfflineTransactionRecord(fresh);

      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('QUOTA_EXCEEDED');
      expect(result.quotaRecovery).toEqual({
        attempted: true,
        prunedCount: 10,
        retrySucceeded: false,
      });
      expect(control.putAttempts).toBe(2);
      expect(result.error).toMatch(/still exhausted/i);
    });

    it('never treats non-quota write failures as quota errors and never prunes for them', async () => {
      const control: ShimControl = {};
      setGlobalIndexedDB(createShimFactory(control));

      await seed(makeOldRecords(210));
      control.putAttempts = 0;
      control.deleteCount = 0;
      control.failPut = Object.assign(new Error('Disk write failed'), { name: 'UnknownError' });

      const fresh = makeRecord({
        state: 'LOCAL_PERSISTED',
        paymentConfirmationStatus: 'UNCONFIRMED_LOCAL',
        serverOrderId: null,
        serverBusinessDate: null,
        serverReceivedAt: null,
      });
      const result = await saveOfflineTransactionRecord(fresh);

      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('WRITE_FAILED');
      expect(result.quotaRecovery).toBeUndefined();
      expect(control.putAttempts).toBe(1);
      expect(control.deleteCount).toBe(0);
    });

    it('fails explicitly without deleting pending records when no record is prunable', async () => {
      const control: ShimControl = { maxRows: 20 };
      setGlobalIndexedDB(createShimFactory(control));

      await seed(
        Array.from({ length: 20 }, () =>
          makeRecord({ state: 'PENDING_SYNC', paymentConfirmationStatus: 'UNCONFIRMED_LOCAL' })
        )
      );

      const fresh = makeRecord({
        state: 'LOCAL_PERSISTED',
        paymentConfirmationStatus: 'UNCONFIRMED_LOCAL',
        serverOrderId: null,
        serverBusinessDate: null,
        serverReceivedAt: null,
      });
      const result = await saveOfflineTransactionRecord(fresh);

      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('QUOTA_EXCEEDED');
      expect(result.quotaRecovery).toEqual({
        attempted: true,
        prunedCount: 0,
        retrySucceeded: false,
      });

      const { getAllOfflineTransactionRecords } = await import('@/lib/offline/indexedDb');
      expect((await getAllOfflineTransactionRecords()).data).toHaveLength(20);
    });

    it('does not prune or retry when validation fails', async () => {
      const control: ShimControl = {};
      setGlobalIndexedDB(createShimFactory(control));

      const invalid = makeRecord({ localId: 'not-a-uuid' });
      const result = await saveOfflineTransactionRecord(invalid);
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('VALIDATION_ERROR');
      expect(result.quotaRecovery).toBeUndefined();
      expect(control.putAttempts ?? 0).toBe(0);
      expect(control.deleteCount ?? 0).toBe(0);
    });
  });
});
