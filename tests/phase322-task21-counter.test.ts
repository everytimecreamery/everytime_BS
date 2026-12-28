import { describe, it, expect, beforeEach } from 'vitest';
import {
  createNewPosOrder,
  resetSessionTokenCounter,
  getNextToken,
  syncSessionTokenCounterFromOrders,
  applyTokenSeqWatermark,
} from '@/lib/pos/order';
import { clearOrderHistory } from '@/lib/pos/orderHistory';

describe('Token counter watermark (Task 2.1 CP4)', () => {
  beforeEach(() => {
    resetSessionTokenCounter(1);
    clearOrderHistory();
  });

  it('initial watermark starts at 1', () => {
    expect(getNextToken().tokenNumber).toBe(1);
  });

  it('syncSessionTokenCounterFromOrders advances monotonically', () => {
    const order = createNewPosOrder('#005');
    syncSessionTokenCounterFromOrders([order]);
    expect(getNextToken().tokenNumber).toBe(6);
  });

  it('applyTokenSeqWatermark does not decrease counter', () => {
    resetSessionTokenCounter(10);
    applyTokenSeqWatermark(5);
    expect(getNextToken().tokenNumber).toBe(10);
  });

  it('applyTokenSeqWatermark increases counter when higher', () => {
    resetSessionTokenCounter(1);
    applyTokenSeqWatermark(7);
    expect(getNextToken().tokenNumber).toBe(7);
  });
});
