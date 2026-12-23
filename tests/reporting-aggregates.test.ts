import { describe, it, expect } from 'vitest';
import { formatPaise } from '@/lib/pos/calculations';
import {
  addDaysToBusinessDate,
  buildDailySeries,
  buildMonthlyGroups,
  buildWeeklyGroups,
  calculateAverageOrderValuePaise,
  calculateContributionBasisPoints,
  countDaysInRangeInclusive,
  formatBasisPointsAsPercent,
  getMonthEnd,
  getMonthStart,
  getWeekEndSunday,
  getWeekStartMonday,
  isValidBusinessDateString,
  resolveRangePreset,
  sumPeriodGroups,
} from '@/lib/reporting/aggregate';
import type { DailySalesBreakdownRow } from '@/lib/reporting/types';

function dayRow(
  overrides: Partial<DailySalesBreakdownRow> & { business_date: string }
): DailySalesBreakdownRow {
  return {
    order_count: 0,
    gross_sales_paise: 0,
    discount_paise: 0,
    taxable_sales_paise: 0,
    tax_paise: 0,
    cgst_paise: 0,
    sgst_paise: 0,
    net_sales_paise: 0,
    average_order_value_paise: 0,
    cash_paise: 0,
    upi_paise: 0,
    card_paise: 0,
    total_collected_paise: 0,
    ...overrides,
  };
}

describe('Phase 2 Owner Reporting — pure aggregation utilities', () => {
  it('formats integer paise as INR only at presentation', () => {
    expect(formatPaise(0)).toBe('₹0');
    expect(formatPaise(19950)).toBe('₹199.50');
    expect(formatPaise(100000)).toBe('₹1,000');
  });

  it('calculates average order value with integer half-up rounding', () => {
    expect(calculateAverageOrderValuePaise(28035, 3)).toBe(9345);
    expect(calculateAverageOrderValuePaise(101, 2)).toBe(51); // 50.5 paise -> 51
    expect(calculateAverageOrderValuePaise(100, 2)).toBe(50);
    expect(calculateAverageOrderValuePaise(0, 0)).toBe(0);
    expect(calculateAverageOrderValuePaise(1000, 3)).toBe(333);
    expect(calculateAverageOrderValuePaise(Number.NaN, 3)).toBe(0);
  });

  it('sorts daily series ascending and drops invalid rows', () => {
    const rows = [
      dayRow({ business_date: '2026-12-02', order_count: 1, net_sales_paise: 2835 }),
      dayRow({ business_date: '2026-12-01', order_count: 2, net_sales_paise: 25200 }),
      dayRow({ business_date: '2026-02-30', order_count: 9, net_sales_paise: 999 }),
    ];
    const series = buildDailySeries(rows);
    expect(series.map((r) => r.business_date)).toEqual(['2026-12-01', '2026-12-02']);
    expect(buildDailySeries(undefined)).toEqual([]);
  });

  it('groups daily rows into Monday–Sunday weeks and handles year boundaries', () => {
    const rows = [
      dayRow({
        business_date: '2026-12-28', // Monday
        order_count: 1,
        gross_sales_paise: 1000,
        discount_paise: 100,
        taxable_sales_paise: 900,
        tax_paise: 45,
        cgst_paise: 23,
        sgst_paise: 22,
        net_sales_paise: 945,
      }),
      dayRow({
        business_date: '2027-01-03', // Sunday (same ISO week)
        order_count: 1,
        gross_sales_paise: 2000,
        discount_paise: 0,
        taxable_sales_paise: 2000,
        tax_paise: 100,
        cgst_paise: 50,
        sgst_paise: 50,
        net_sales_paise: 2100,
      }),
      dayRow({
        business_date: '2027-01-04', // Next Monday
        order_count: 2,
        gross_sales_paise: 3000,
        discount_paise: 300,
        taxable_sales_paise: 2700,
        tax_paise: 135,
        cgst_paise: 68,
        sgst_paise: 67,
        net_sales_paise: 2835,
      }),
    ];

    const weeks = buildWeeklyGroups(rows);
    expect(weeks).toHaveLength(2);
    // Sorted newest first
    expect(weeks[0].period_key).toBe('2027-01-04');
    expect(weeks[0].period_start).toBe('2027-01-04');
    expect(weeks[0].period_end).toBe('2027-01-10');
    expect(weeks[0].order_count).toBe(2);
    expect(weeks[0].net_sales_paise).toBe(2835);
    expect(weeks[0].average_order_value_paise).toBe(1418); // 2835 / 2 = 1417.5 -> half-up 1418

    expect(weeks[1].period_key).toBe('2026-12-28');
    expect(weeks[1].period_start).toBe('2026-12-28');
    expect(weeks[1].period_end).toBe('2027-01-03');
    expect(weeks[1].order_count).toBe(2);
    expect(weeks[1].gross_sales_paise).toBe(3000);
    expect(weeks[1].discount_paise).toBe(100);
    expect(weeks[1].tax_paise).toBe(145);
    expect(weeks[1].net_sales_paise).toBe(3045);
    expect(weeks[1].average_order_value_paise).toBe(1523); // 1522.5 -> half-up 1523

    const totals = sumPeriodGroups(weeks);
    expect(totals.order_count).toBe(4);
    expect(totals.gross_sales_paise).toBe(6000);
    expect(totals.discount_paise).toBe(400);
    expect(totals.tax_paise).toBe(280);
    expect(totals.net_sales_paise).toBe(5880);
    expect(totals.average_order_value_paise).toBe(1470); // 5880 / 4
  });

  it('groups daily rows into calendar months with month boundaries and empty periods', () => {
    const rows = [
      dayRow({
        business_date: '2026-12-31',
        order_count: 1,
        gross_sales_paise: 5000,
        taxable_sales_paise: 5000,
        tax_paise: 250,
        net_sales_paise: 5250,
      }),
      dayRow({
        business_date: '2027-01-01',
        order_count: 1,
        gross_sales_paise: 3000,
        discount_paise: 300,
        taxable_sales_paise: 2700,
        tax_paise: 135,
        net_sales_paise: 2835,
      }),
    ];

    const months = buildMonthlyGroups(rows);
    expect(months).toHaveLength(2);
    expect(months[0].period_key).toBe('2027-01');
    expect(months[0].period_start).toBe('2027-01-01');
    expect(months[0].period_end).toBe('2027-01-31');
    expect(months[0].period_label).toBe('Jan 2027');
    expect(months[1].period_key).toBe('2026-12');
    expect(months[1].period_end).toBe('2026-12-31');
    expect(months[1].period_label).toBe('Dec 2026');

    expect(buildMonthlyGroups([])).toEqual([]);
    expect(buildWeeklyGroups([])).toEqual([]);
    expect(sumPeriodGroups([]).average_order_value_paise).toBe(0);
  });

  it('handles business-date helpers without browser local timezone dependence', () => {
    expect(isValidBusinessDateString('2026-12-22')).toBe(true);
    expect(isValidBusinessDateString('2026-02-30')).toBe(false);
    expect(isValidBusinessDateString('22-12-2026')).toBe(false);

    expect(addDaysToBusinessDate('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDaysToBusinessDate('2027-03-01', -1)).toBe('2027-02-28');
    expect(getWeekStartMonday('2026-12-22')).toBe('2026-12-21'); // Tuesday -> Monday
    expect(getWeekStartMonday('2026-12-27')).toBe('2026-12-21'); // Sunday -> prior Monday
    expect(getWeekEndSunday('2026-12-22')).toBe('2026-12-27');
    expect(getMonthStart('2026-12-22')).toBe('2026-12-01');
    expect(getMonthEnd('2026-12-22')).toBe('2026-12-31');
    expect(getMonthEnd('2028-02-10')).toBe('2028-02-29');
    expect(countDaysInRangeInclusive('2026-12-01', '2026-12-02')).toBe(2);
    expect(countDaysInRangeInclusive('2026-12-02', '2026-12-01')).toBeNull();
  });

  it('resolves weekly and monthly presets from the IST business date', () => {
    const today = '2026-12-22'; // Tuesday
    expect(resolveRangePreset('this_week', today)).toEqual({
      startDate: '2026-12-21',
      endDate: '2026-12-27',
    });
    expect(resolveRangePreset('last_7_days', today)).toEqual({
      startDate: '2026-12-16',
      endDate: '2026-12-22',
    });
    expect(resolveRangePreset('this_month', today)).toEqual({
      startDate: '2026-12-01',
      endDate: '2026-12-31',
    });
    expect(resolveRangePreset('last_30_days', today)).toEqual({
      startDate: '2026-11-23',
      endDate: '2026-12-22',
    });
  });

  it('calculates product contribution percentages with integer arithmetic', () => {
    // 10700 / 26700 = 40.0749...% -> 4007 basis points
    expect(calculateContributionBasisPoints(10700, 26700)).toBe(4007);
    expect(calculateContributionBasisPoints(16000, 26700)).toBe(5993);
    expect(calculateContributionBasisPoints(100, 100)).toBe(10000);
    expect(calculateContributionBasisPoints(0, 100)).toBe(0);
    expect(calculateContributionBasisPoints(100, 0)).toBe(0);

    expect(formatBasisPointsAsPercent(4007)).toBe('40.07%');
    expect(formatBasisPointsAsPercent(10000)).toBe('100.00%');
    expect(formatBasisPointsAsPercent(5)).toBe('0.05%');
    expect(formatBasisPointsAsPercent(0)).toBe('0.00%');
  });

  it('keeps contribution basis points additive within rounding tolerance', () => {
    const total = 26700;
    const parts = [10700, 16000];
    const sumBasisPoints = parts.reduce(
      (sum, part) => sum + calculateContributionBasisPoints(part, total),
      0
    );
    expect(Math.abs(sumBasisPoints - 10000)).toBeLessThanOrEqual(1);
  });
});
