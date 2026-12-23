/**
 * Everytime Creamery — Owner Reporting Pure Aggregation Utilities (Phase 2)
 *
 * Rules:
 * - Integer paise arithmetic only for financial aggregation (no float math).
 * - Business dates are treated as date-only strings (YYYY-MM-DD) resolved by the
 *   database or by resolveBusinessDate() in Asia/Kolkata. All calendar math here
 *   uses UTC on those date-only values so browser local time never shifts a day.
 */

import type { DailySalesBreakdownRow } from '@/lib/reporting/types';

const BUSINESS_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export type ReportRangePreset =
  | 'this_week'
  | 'last_7_days'
  | 'this_month'
  | 'last_30_days';

export type ReportGranularity = 'week' | 'month';

export interface SalesPeriodGroup {
  period_key: string;
  period_label: string;
  period_start: string;
  period_end: string;
  order_count: number;
  gross_sales_paise: number;
  discount_paise: number;
  taxable_sales_paise: number;
  tax_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  net_sales_paise: number;
  average_order_value_paise: number;
}

export interface PeriodTotals {
  order_count: number;
  gross_sales_paise: number;
  discount_paise: number;
  taxable_sales_paise: number;
  tax_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  net_sales_paise: number;
  average_order_value_paise: number;
}

function parseBusinessDateUtc(dateStr: string): Date | null {
  if (!BUSINESS_DATE_REGEX.test(dateStr)) return null;
  const [year, month, day] = dateStr.split('-').map((part) => Number.parseInt(part, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function toBusinessDateString(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isValidBusinessDateString(value: string): boolean {
  return parseBusinessDateUtc(value) !== null;
}

export function addDaysToBusinessDate(dateStr: string, days: number): string | null {
  const date = parseBusinessDateUtc(dateStr);
  if (!date || !Number.isFinite(days)) return null;
  const next = new Date(date.getTime() + Math.trunc(days) * 86_400_000);
  return toBusinessDateString(next);
}

/** Monday of the ISO week (Mon–Sun) containing the given business date. */
export function getWeekStartMonday(dateStr: string): string | null {
  const date = parseBusinessDateUtc(dateStr);
  if (!date) return null;
  const dayOfWeek = date.getUTCDay(); // 0 = Sunday
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  return addDaysToBusinessDate(dateStr, diffToMonday);
}

/** Sunday of the ISO week (Mon–Sun) containing the given business date. */
export function getWeekEndSunday(dateStr: string): string | null {
  const monday = getWeekStartMonday(dateStr);
  return monday ? addDaysToBusinessDate(monday, 6) : null;
}

export function getMonthStart(dateStr: string): string | null {
  const date = parseBusinessDateUtc(dateStr);
  if (!date) return null;
  return toBusinessDateString(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)));
}

export function getMonthEnd(dateStr: string): string | null {
  const date = parseBusinessDateUtc(dateStr);
  if (!date) return null;
  return toBusinessDateString(
    new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0))
  );
}

export function resolveRangePreset(
  preset: ReportRangePreset,
  todayBusinessDate: string
): { startDate: string; endDate: string } {
  const fallback = isValidBusinessDateString(todayBusinessDate)
    ? todayBusinessDate
    : new Date().toISOString().slice(0, 10);

  switch (preset) {
    case 'this_week': {
      const start = getWeekStartMonday(fallback) || fallback;
      const end = addDaysToBusinessDate(start, 6) || fallback;
      return { startDate: start, endDate: end };
    }
    case 'last_7_days': {
      const start = addDaysToBusinessDate(fallback, -6) || fallback;
      return { startDate: start, endDate: fallback };
    }
    case 'this_month': {
      const start = getMonthStart(fallback) || fallback;
      const end = getMonthEnd(fallback) || fallback;
      return { startDate: start, endDate: end };
    }
    case 'last_30_days':
    default: {
      const start = addDaysToBusinessDate(fallback, -29) || fallback;
      return { startDate: start, endDate: fallback };
    }
  }
}

export function countDaysInRangeInclusive(startDate: string, endDate: string): number | null {
  const start = parseBusinessDateUtc(startDate);
  const end = parseBusinessDateUtc(endDate);
  if (!start || !end || end.getTime() < start.getTime()) return null;
  return Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
}

/**
 * Integer half-up average order value in paise.
 * Matches PostgreSQL formula: (2 * net_sales + order_count) / (2 * order_count).
 */
export function calculateAverageOrderValuePaise(
  netSalesPaise: number,
  orderCount: number
): number {
  if (!Number.isFinite(netSalesPaise) || !Number.isFinite(orderCount)) return 0;
  const safeNet = Math.max(0, Math.trunc(netSalesPaise));
  const safeCount = Math.max(0, Math.trunc(orderCount));
  if (safeCount <= 0) return 0;
  return Math.floor((2 * safeNet + safeCount) / (2 * safeCount));
}

export function formatShortBusinessDate(dateStr: string): string {
  const date = parseBusinessDateUtc(dateStr);
  if (!date) return dateStr;
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = MONTHS_SHORT[date.getUTCMonth()];
  return `${day} ${month} ${date.getUTCFullYear()}`;
}

function formatMonthLabel(dateStr: string): string {
  const date = parseBusinessDateUtc(dateStr);
  if (!date) return dateStr;
  return `${MONTHS_SHORT[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** Daily breakdown sorted ascending by business date (never mutates the input). */
export function buildDailySeries(
  rows: DailySalesBreakdownRow[] | null | undefined
): DailySalesBreakdownRow[] {
  if (!Array.isArray(rows)) return [];
  return [...rows]
    .filter((row) => isValidBusinessDateString(String(row?.business_date || '')))
    .sort((a, b) => (a.business_date < b.business_date ? -1 : a.business_date > b.business_date ? 1 : 0));
}

function buildGroupedSeries(
  rows: DailySalesBreakdownRow[] | null | undefined,
  granularity: ReportGranularity
): SalesPeriodGroup[] {
  const series = buildDailySeries(rows);
  const groups = new Map<
    string,
    Omit<SalesPeriodGroup, 'average_order_value_paise' | 'period_label'>
  >();

  for (const row of series) {
    let key: string;
    let start: string;
    let end: string;
    if (granularity === 'week') {
      const monday = getWeekStartMonday(row.business_date);
      if (!monday) continue;
      key = monday;
      start = monday;
      end = addDaysToBusinessDate(monday, 6) || monday;
    } else {
      const monthStart = getMonthStart(row.business_date);
      const monthEnd = getMonthEnd(row.business_date);
      if (!monthStart || !monthEnd) continue;
      key = monthStart.slice(0, 7);
      start = monthStart;
      end = monthEnd;
    }

    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        period_key: key,
        period_start: start,
        period_end: end,
        order_count: Math.max(0, Math.trunc(row.order_count || 0)),
        gross_sales_paise: Math.max(0, Math.trunc(row.gross_sales_paise || 0)),
        discount_paise: Math.max(0, Math.trunc(row.discount_paise || 0)),
        taxable_sales_paise: Math.max(0, Math.trunc(row.taxable_sales_paise || 0)),
        tax_paise: Math.max(0, Math.trunc(row.tax_paise || 0)),
        cgst_paise: Math.max(0, Math.trunc(row.cgst_paise || 0)),
        sgst_paise: Math.max(0, Math.trunc(row.sgst_paise || 0)),
        net_sales_paise: Math.max(0, Math.trunc(row.net_sales_paise || 0)),
      });
    } else {
      existing.order_count += Math.max(0, Math.trunc(row.order_count || 0));
      existing.gross_sales_paise += Math.max(0, Math.trunc(row.gross_sales_paise || 0));
      existing.discount_paise += Math.max(0, Math.trunc(row.discount_paise || 0));
      existing.taxable_sales_paise += Math.max(0, Math.trunc(row.taxable_sales_paise || 0));
      existing.tax_paise += Math.max(0, Math.trunc(row.tax_paise || 0));
      existing.cgst_paise += Math.max(0, Math.trunc(row.cgst_paise || 0));
      existing.sgst_paise += Math.max(0, Math.trunc(row.sgst_paise || 0));
      existing.net_sales_paise += Math.max(0, Math.trunc(row.net_sales_paise || 0));
    }
  }

  return Array.from(groups.values())
    .sort((a, b) => (a.period_start < b.period_start ? 1 : a.period_start > b.period_start ? -1 : 0))
    .map((group) => ({
      ...group,
      period_label:
        granularity === 'week'
          ? `${formatShortBusinessDate(group.period_start)} – ${formatShortBusinessDate(group.period_end)}`
          : formatMonthLabel(group.period_start),
      average_order_value_paise: calculateAverageOrderValuePaise(
        group.net_sales_paise,
        group.order_count
      ),
    }));
}

/** Weekly (Monday–Sunday) sales groups derived from daily breakdown rows. */
export function buildWeeklyGroups(
  rows: DailySalesBreakdownRow[] | null | undefined
): SalesPeriodGroup[] {
  return buildGroupedSeries(rows, 'week');
}

/** Calendar month sales groups derived from daily breakdown rows. */
export function buildMonthlyGroups(
  rows: DailySalesBreakdownRow[] | null | undefined
): SalesPeriodGroup[] {
  return buildGroupedSeries(rows, 'month');
}

export function sumPeriodGroups(groups: SalesPeriodGroup[]): PeriodTotals {
  const totals: PeriodTotals = {
    order_count: 0,
    gross_sales_paise: 0,
    discount_paise: 0,
    taxable_sales_paise: 0,
    tax_paise: 0,
    cgst_paise: 0,
    sgst_paise: 0,
    net_sales_paise: 0,
    average_order_value_paise: 0,
  };

  for (const group of groups) {
    totals.order_count += group.order_count;
    totals.gross_sales_paise += group.gross_sales_paise;
    totals.discount_paise += group.discount_paise;
    totals.taxable_sales_paise += group.taxable_sales_paise;
    totals.tax_paise += group.tax_paise;
    totals.cgst_paise += group.cgst_paise;
    totals.sgst_paise += group.sgst_paise;
    totals.net_sales_paise += group.net_sales_paise;
  }

  totals.average_order_value_paise = calculateAverageOrderValuePaise(
    totals.net_sales_paise,
    totals.order_count
  );
  return totals;
}

/**
 * Contribution in basis points (10000 = 100.00%) using integer half-up rounding.
 * Display-only metric; never used for authoritative financial totals.
 */
export function calculateContributionBasisPoints(
  partPaise: number,
  totalPaise: number
): number {
  if (!Number.isFinite(partPaise) || !Number.isFinite(totalPaise)) return 0;
  const part = Math.max(0, Math.trunc(partPaise));
  const total = Math.max(0, Math.trunc(totalPaise));
  if (total <= 0 || part <= 0) return 0;
  const basisPoints = Math.floor((part * 10000 + Math.floor(total / 2)) / total);
  return Math.min(10000, basisPoints);
}

export function formatBasisPointsAsPercent(basisPoints: number): string {
  if (!Number.isFinite(basisPoints)) return '0.00%';
  const safe = Math.max(0, Math.trunc(basisPoints));
  const whole = Math.floor(safe / 100);
  const fraction = safe % 100;
  return `${whole}.${String(fraction).padStart(2, '0')}%`;
}
