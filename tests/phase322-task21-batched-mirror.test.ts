import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  clearOrderHistory,
  loadOrderHistory,
  addOrderToHistory,
  syncIndexedDbRecordsToHistoryMirror,
} from '@/lib/pos/orderHistory';
import { createNewPosOrder, addItemToOrder, completeOrderPayment, PosOrder } from '@/lib/pos/order';

function makeOrder(token: string, syncStatus?: PosOrder['syncStatus']) {
  let o = createNewPosOrder(token);
  o = addItemToOrder(o, { productId: 'p1', productName: 'Vanilla', unitPricePaise: 16900 });
  o = completeOrderPayment(o, 'CASH', 20000, 3100);
  if (syncStatus) {
    o = { ...o, syncStatus, lifecycleState: syncStatus };
  }
  return o;
}

describe('Batched order-history mirror (Task 2.1 CP1)', () => {
  beforeEach(() => {
    clearOrderHistory();
  });

  it('empty batch performs zero writes', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem');
    const res = syncIndexedDbRecordsToHistoryMirror([]);
    expect(res.written).toBe(false);
    expect(res.mergedCount).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('single record performs exactly one write', () => {
    const o = makeOrder('#001');
    const spy = vi.spyOn(Storage.prototype, 'setItem');
    const res = syncIndexedDbRecordsToHistoryMirror([o]);
    expect(res.written).toBe(true);
    expect(res.mergedCount).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(loadOrderHistory()).toHaveLength(1);
    spy.mockRestore();
  });

  it('50 records perform exactly one write', () => {
    const records = Array.from({ length: 50 }, (_, i) => makeOrder(`#${String(i + 1).padStart(3, '0')}`));
    const spy = vi.spyOn(Storage.prototype, 'setItem');
    const res = syncIndexedDbRecordsToHistoryMirror(records);
    expect(res.written).toBe(true);
    expect(res.mergedCount).toBe(50);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(loadOrderHistory()).toHaveLength(50);
    spy.mockRestore();
  });

  it('unchanged second batch performs zero writes', () => {
    const o = makeOrder('#001');
    syncIndexedDbRecordsToHistoryMirror([o]);
    const spy = vi.spyOn(Storage.prototype, 'setItem');
    const res = syncIndexedDbRecordsToHistoryMirror([o]);
    expect(res.written).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('duplicate records do not create duplicate entries', () => {
    const o = makeOrder('#001');
    syncIndexedDbRecordsToHistoryMirror([o, o, o]);
    expect(loadOrderHistory()).toHaveLength(1);
  });

  it('preserves legacy localStorage-only records', () => {
    const legacy = { ...makeOrder('#L1'), id: 'ord_legacy_1' } as PosOrder;
    addOrderToHistory(legacy);
    const uuidOrder = makeOrder('#001');
    syncIndexedDbRecordsToHistoryMirror([uuidOrder]);
    const history = loadOrderHistory();
    expect(history.some((h) => h.id === 'ord_legacy_1')).toBe(true);
    expect(history.some((h) => h.id === uuidOrder.id)).toBe(true);
  });

  it('does not regress a protected MANUAL_REVIEW state', () => {
    const base = makeOrder('#001');
    const protectedOrder = { ...base, syncStatus: 'SYNC_FAILED' as const, lifecycleState: 'MANUAL_REVIEW' as const };
    addOrderToHistory(protectedOrder);
    const incoming = { ...base, syncStatus: 'PENDING_SYNC' as const, lifecycleState: 'PENDING_SYNC' as const };
    const spy = vi.spyOn(Storage.prototype, 'setItem');
    const res = syncIndexedDbRecordsToHistoryMirror([incoming]);
    expect(res.skippedCount).toBeGreaterThan(0);
    expect(spy).not.toHaveBeenCalled();
    const history = loadOrderHistory();
    expect(history[0].lifecycleState).toBe('MANUAL_REVIEW');
    spy.mockRestore();
  });

  it('reports mirror quota failure accurately', () => {
    const o = makeOrder('#001');
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      const err = new Error('quota');
      err.name = 'QuotaExceededError';
      throw err;
    });
    const res = syncIndexedDbRecordsToHistoryMirror([o]);
    expect(res.ok).toBe(false);
    expect(res.quotaExceeded).toBe(true);
    expect(res.written).toBe(false);
    spy.mockRestore();
  });
});
