import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/offline/indexedDb', async () => {
  const actual = await vi.importActual<typeof import('@/lib/offline/indexedDb')>(
    '@/lib/offline/indexedDb'
  );
  return {
    ...actual,
    isIndexedDBAvailable: vi.fn(() => true),
    buildOfflineTransactionRecord: vi.fn(
      (params: Parameters<typeof actual.buildOfflineTransactionRecord>[0]) =>
        actual.buildOfflineTransactionRecord(params)
    ),
    saveOfflineTransactionRecord: vi.fn(
      async (record: Parameters<typeof actual.saveOfflineTransactionRecord>[0]) => ({
        ok: true,
        data: record,
      })
    ),
    transitionOfflineTransactionRecord: vi.fn(async () => ({
      ok: true,
      data: undefined,
    })),
  };
});

import * as indexedDb from '@/lib/offline/indexedDb';
import {
  clearOrderHistory,
  persistOrderDurably,
  type PersistOrderOutcome,
} from '@/lib/pos/orderHistory';
import { createNewPosOrder, addItemToOrder, completeOrderPayment } from '@/lib/pos/order';

describe('persistOrderDurably outcome contract (Task 2.1 CP3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(indexedDb.isIndexedDBAvailable).mockReturnValue(true);
    clearOrderHistory();
  });

  it('IndexedDB success returns durable with mirror ok', async () => {
    let o = createNewPosOrder('#001');
    o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
    o = completeOrderPayment(o, 'CASH', 20000, 3100);
    const outcome: PersistOrderOutcome = await persistOrderDurably({
      order: o,
      targetState: 'PENDING_SYNC',
    });
    expect(outcome.kind).toBe('durable');
    if (outcome.kind === 'durable') {
      expect(outcome.backend).toBe('indexeddb');
      expect(outcome.mirror).toBe('ok');
    }
  });

  it('IndexedDB save failure returns failed indexeddb', async () => {
    vi.mocked(indexedDb.saveOfflineTransactionRecord).mockResolvedValueOnce({
      ok: false,
      errorCode: 'QUOTA_EXCEEDED',
      error: 'quota',
    });
    let o = createNewPosOrder('#002');
    o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
    o = completeOrderPayment(o, 'CASH', 20000, 3100);
    const outcome: PersistOrderOutcome = await persistOrderDurably({
      order: o,
      targetState: 'PENDING_SYNC',
    });
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.stage).toBe('indexeddb');
      expect(outcome.errorCode).toBe('QUOTA');
    }
  });

  it('transition failure returns failed indexeddb', async () => {
    vi.mocked(indexedDb.transitionOfflineTransactionRecord).mockResolvedValueOnce({
      ok: false,
      errorCode: 'INVALID_TRANSITION',
      error: 'bad transition',
    });
    let o = createNewPosOrder('#003');
    o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
    o = completeOrderPayment(o, 'CASH', 20000, 3100);
    const outcome: PersistOrderOutcome = await persistOrderDurably({
      order: o,
      targetState: 'RETRYABLE_FAILURE',
    });
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.stage).toBe('indexeddb');
      expect(outcome.errorCode).toBe('INVALID_TRANSITION');
    }
  });

  it('thrown exception returns uncertain', async () => {
    vi.mocked(indexedDb.saveOfflineTransactionRecord).mockRejectedValueOnce(new Error('boom'));
    let o = createNewPosOrder('#004');
    o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
    o = completeOrderPayment(o, 'CASH', 20000, 3100);
    const outcome: PersistOrderOutcome = await persistOrderDurably({
      order: o,
      targetState: 'PENDING_SYNC',
    });
    expect(outcome.kind).toBe('uncertain');
    if (outcome.kind === 'uncertain') {
      expect(outcome.stage).toBe('indexeddb');
    }
  });

  it('mirror quota failure after IDB success returns durable degraded', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      const err = new Error('quota');
      err.name = 'QuotaExceededError';
      throw err;
    });
    let o = createNewPosOrder('#005');
    o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
    o = completeOrderPayment(o, 'CASH', 20000, 3100);
    const outcome: PersistOrderOutcome = await persistOrderDurably({
      order: o,
      targetState: 'PENDING_SYNC',
    });
    expect(outcome.kind).toBe('durable');
    if (outcome.kind === 'durable') {
      expect(outcome.mirror).toBe('degraded');
    }
    spy.mockRestore();
  });

  it('IndexedDB unavailable with writable localStorage returns fallback with degraded warning and preserves order identity & financials', async () => {
    vi.mocked(indexedDb.isIndexedDBAvailable).mockReturnValue(false);
    let o = createNewPosOrder('#006');
    o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
    o = completeOrderPayment(o, 'CASH', 20000, 3100);
    const originalId = o.id;
    const originalTotal = o.totalPaise;
    const originalTax = o.taxPreviewPaise;

    const outcome: PersistOrderOutcome = await persistOrderDurably({
      order: o,
      targetState: 'PENDING_SYNC',
      storeId: '00000000-0000-4000-8000-000000000001',
      authType: 'staff_pin',
    });
    expect(outcome.kind).toBe('fallback');
    if (outcome.kind === 'fallback') {
      expect(outcome.backend).toBe('localstorage');
      expect(outcome.warning).toMatch(/saved locally only/i);
      expect(outcome.warning).toMatch(/IndexedDB unavailable/i);
    }
    const stored = (await import('@/lib/pos/orderHistory')).loadOrderHistory();
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe(originalId);
    expect(stored[0].totalPaise).toBe(originalTotal);
    expect(stored[0].taxPreviewPaise).toBe(originalTax);
    expect(stored[0].cashierAuthType).toBe('staff_pin');
    expect(stored[0].syncStatus).not.toBe('SYNCED');
  });

  it('IndexedDB unavailable with failing localStorage returns failed localstorage', async () => {
    vi.mocked(indexedDb.isIndexedDBAvailable).mockReturnValue(false);
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      const err = new Error('quota');
      err.name = 'QuotaExceededError';
      throw err;
    });
    let o = createNewPosOrder('#007');
    o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
    o = completeOrderPayment(o, 'CASH', 20000, 3100);
    const outcome: PersistOrderOutcome = await persistOrderDurably({
      order: o,
      targetState: 'PENDING_SYNC',
    });
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.stage).toBe('localstorage');
      expect(outcome.errorCode).toBe('QUOTA');
    }
    spy.mockRestore();
  });

  it('PENDING_OWNER_REVIEW uses valid LOCAL_PERSISTED -> SYNCING -> PENDING_OWNER_REVIEW transition sequence (R-3.2)', async () => {
    let o = createNewPosOrder('#008');
    o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
    o = completeOrderPayment(o, 'CASH', 20000, 3100);
    const outcome: PersistOrderOutcome = await persistOrderDurably({
      order: o,
      targetState: 'PENDING_OWNER_REVIEW',
      extra: {
        serverReviewStatus: 'PENDING_REVIEW',
        serverBusinessDate: '2026-12-09',
      },
    });
    expect(outcome.kind).toBe('durable');
    expect(indexedDb.transitionOfflineTransactionRecord).toHaveBeenNthCalledWith(
      1,
      o.id,
      'SYNCING'
    );
    expect(indexedDb.transitionOfflineTransactionRecord).toHaveBeenNthCalledWith(
      2,
      o.id,
      'PENDING_OWNER_REVIEW',
      expect.objectContaining({ serverReviewStatus: 'PENDING_REVIEW' })
    );
  });
});
