import { describe, it, expect } from 'vitest';
import {
  normalizeStaffOrdersQuery,
  buildOrderSearchTerms,
  isValidIsoDateString,
} from '@/lib/pos/orderQuery';
import {
  getBusinessDateRangeForFilter,
  validateCustomDateRange,
  isOrderInDateRange,
  filterAndSortOrderHistory,
} from '@/lib/pos/orderHistory';
import {
  createNewPosOrder,
  addItemToOrder,
  completeOrderPayment,
} from '@/lib/pos/order';

describe('Phase 3 — Order History Query Validation & Date Ranges', () => {
  it('validates ISO calendar dates strictly', () => {
    expect(isValidIsoDateString('2026-12-23')).toBe(true);
    expect(isValidIsoDateString('2026-02-30')).toBe(false);
    expect(isValidIsoDateString('2026-13-01')).toBe(false);
    expect(isValidIsoDateString('23-12-2026')).toBe(false);
    expect(isValidIsoDateString('')).toBe(false);
  });

  it('normalizes search into safe identifier terms', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    expect(buildOrderSearchTerms(uuid).terms).toContain(`id.eq.${uuid}`);

    const combined = buildOrderSearchTerms('T1-003');
    expect(combined.terms).toContain('token_terminal.ilike.%T1-003%');
    expect(combined.terms).toContain('and(token_terminal.eq.T1,token_seq.eq.3)');

    const seqOnly = buildOrderSearchTerms('#003');
    expect(seqOnly.terms).toContain('token_seq.eq.3');

    // Unsafe PostgREST filter characters are removed
    const unsafe = buildOrderSearchTerms('T1",id.eq.x)');
    expect(unsafe.sanitized).not.toContain(',');
    expect(unsafe.sanitized).not.toContain('(');
    expect(unsafe.sanitized).not.toContain('"');
  });

  it('rejects invalid date ranges and clamps limits and offsets', () => {
    expect(normalizeStaffOrdersQuery({ startDate: '2026-12-10', endDate: '2026-12-01' }).ok).toBe(false);
    expect(normalizeStaffOrdersQuery({ startDate: '2026-12-10', endDate: '2026-12-10' }).ok).toBe(true);
    expect(normalizeStaffOrdersQuery({ startDate: 'not-a-date' }).ok).toBe(false);

    const normalized = normalizeStaffOrdersQuery({ limit: 9999, offset: 99999, search: 'Nutella' });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.query.limit).toBe(500);
      expect(normalized.query.offset).toBe(5000);
      expect(normalized.query.itemSearchPattern).toBe('%Nutella%');
    }

    const negativeOffset = normalizeStaffOrdersQuery({ offset: -10 });
    expect(negativeOffset.ok).toBe(true);
    if (negativeOffset.ok) {
      expect(negativeOffset.query.offset).toBe(0);
    }
  });

  it('resolves IST business-date ranges for built-in filters', () => {
    const refDate = new Date('2026-12-23T10:00:00Z');

    expect(getBusinessDateRangeForFilter('all', undefined, undefined, refDate)).toEqual({
      startDate: null,
      endDate: null,
    });
    expect(getBusinessDateRangeForFilter('today', undefined, undefined, refDate)).toEqual({
      startDate: '2026-12-23',
      endDate: '2026-12-23',
    });
    expect(getBusinessDateRangeForFilter('yesterday', undefined, undefined, refDate)).toEqual({
      startDate: '2026-12-22',
      endDate: '2026-12-22',
    });
    expect(getBusinessDateRangeForFilter('week', undefined, undefined, refDate)).toEqual({
      startDate: '2026-12-17',
      endDate: '2026-12-23',
    });
    expect(getBusinessDateRangeForFilter('last30', undefined, undefined, refDate)).toEqual({
      startDate: '2026-11-24',
      endDate: '2026-12-23',
    });
    expect(getBusinessDateRangeForFilter('custom', '2026-12-01', '2026-12-10', refDate)).toEqual({
      startDate: '2026-12-01',
      endDate: '2026-12-10',
    });
    const invalid = getBusinessDateRangeForFilter('custom', '2026-12-10', '2026-12-01', refDate);
    expect(invalid.error).toMatch(/End date cannot be earlier/i);
  });

  it('validates custom ranges and filters orders for Last 30 Days', () => {
    expect(validateCustomDateRange('', '').valid).toBe(true);
    expect(validateCustomDateRange('2026-12-01', '2026-12-10').valid).toBe(true);
    expect(validateCustomDateRange('2026-12-10', '2026-12-01').valid).toBe(false);
    expect(validateCustomDateRange('2026-02-30', '').valid).toBe(false);

    const refDate = new Date('2026-12-23T10:00:00Z');
    let inside = createNewPosOrder('#001');
    inside = addItemToOrder(inside, { productId: 'p1', productName: 'P1', unitPricePaise: 10000 });
    inside = completeOrderPayment(inside, 'CASH', undefined, undefined, '2026-11-24T10:00:00Z');

    let outside = createNewPosOrder('#002');
    outside = addItemToOrder(outside, { productId: 'p2', productName: 'P2', unitPricePaise: 20000 });
    outside = completeOrderPayment(outside, 'UPI', undefined, undefined, '2026-11-23T10:00:00Z');

    expect(isOrderInDateRange(inside, 'last30', undefined, undefined, refDate)).toBe(true);
    expect(isOrderInDateRange(outside, 'last30', undefined, undefined, refDate)).toBe(false);

    const filtered = filterAndSortOrderHistory([inside, outside], { dateFilter: 'last30' }, refDate);
    expect(filtered.map((o) => o.token)).toEqual(['#001']);
  });
});
