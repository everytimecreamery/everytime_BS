/**
 * Everytime Creamery — Business-Day & Z-Report Pure Financial Utilities
 *
 * Rules:
 * - Never use raw UTC calendar dates blindly as business dates.
 * - Normal operating hours are ~11:00 AM to ~2:00 AM IST the next calendar day.
 * - Authoritative business-date boundary uses Asia/Kolkata (UTC+05:30) minus
 *   the configured cutoff hour (default 04:00 AM IST), matching SQL resolve_business_date().
 * - All monetary amounts are strictly integer paise.
 */

export const DEFAULT_BUSINESS_DAY_CUTOFF_HOUR = 4;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/**
 * Resolves the authoritative business date (`YYYY-MM-DD`) in `Asia/Kolkata`
 * using the configured cutoff hour (default 4 AM IST).
 *
 * Example:
 * - `2026-11-30T01:30:00+05:30` -> `2026-11-29`
 * - `2026-11-30T04:00:00+05:30` -> `2026-11-30`
 */
export function resolveBusinessDate(
  input?: Date | string,
  cutoffHour: number = DEFAULT_BUSINESS_DAY_CUTOFF_HOUR
): string {
  const date =
    input === undefined
      ? new Date()
      : input instanceof Date
      ? input
      : new Date(input);

  const safeDate = Number.isFinite(date.getTime()) ? date : new Date();
  const safeCutoff =
    Number.isInteger(cutoffHour) && cutoffHour >= 0 && cutoffHour <= 23
      ? cutoffHour
      : DEFAULT_BUSINESS_DAY_CUTOFF_HOUR;

  const shiftedMs =
    safeDate.getTime() + IST_OFFSET_MS - safeCutoff * 60 * 60 * 1000;
  const shifted = new Date(shiftedMs);

  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Parses a non-negative rupee string (up to 2 decimal places) into integer paise
 * using exact string arithmetic (no floating-point precision loss).
 */
export function parseRupeesToPaise(input: string): {
  valid: boolean;
  paise: number;
  error?: string;
} {
  const cleaned = String(input ?? '')
    .trim()
    .replace(/[₹,\s]/g, '');

  if (!cleaned) {
    return { valid: false, paise: 0, error: 'Please enter an amount in rupees.' };
  }

  if (cleaned.startsWith('-')) {
    return { valid: false, paise: 0, error: 'Amount cannot be negative.' };
  }

  const match = cleaned.match(/^(\d+)(?:\.(\d{0,2}))?$/);
  if (!match) {
    return {
      valid: false,
      paise: 0,
      error: 'Enter a valid rupee amount with at most 2 decimal places (e.g. 2500 or 2500.50).',
    };
  }

  const wholeRupees = parseInt(match[1], 10);
  const fractionDigits = (match[2] ?? '').padEnd(2, '0');
  const paiseRemainder = parseInt(fractionDigits, 10);
  const totalPaise = wholeRupees * 100 + paiseRemainder;

  if (!Number.isSafeInteger(totalPaise) || totalPaise < 0 || totalPaise > 100_000_000_000) {
    return {
      valid: false,
      paise: 0,
      error: 'Amount exceeds the maximum permitted limit.',
    };
  }

  return { valid: true, paise: totalPaise };
}

/**
 * Formats a `YYYY-MM-DD` business date into a readable Indian date label.
 */
export function formatBusinessDateLabel(dateStr: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return dateStr;
  }
  const [y, m, d] = dateStr.split('-').map((n) => parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.toLocaleDateString('en-IN', {
    timeZone: 'UTC',
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export interface ZReportSnapshotMetrics {
  version: number;
  total_orders: number;
  gross_sales_paise: number;
  discount_paise: number;
  taxable_sales_paise: number;
  tax_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  net_sales_paise: number;
  cash_collected_paise: number;
  upi_collected_paise: number;
  card_collected_paise: number;
  total_collected_paise: number;
}

export interface ZReportComparisonDiff {
  earlierVersion: number;
  laterVersion: number;
  order_count_diff: number;
  gross_sales_paise_diff: number;
  discount_paise_diff: number;
  taxable_sales_paise_diff: number;
  tax_paise_diff: number;
  cgst_paise_diff: number;
  sgst_paise_diff: number;
  net_sales_paise_diff: number;
  cash_collected_paise_diff: number;
  upi_collected_paise_diff: number;
  card_collected_paise_diff: number;
  total_collected_paise_diff: number;
}

/**
 * Pure integer-paise delta calculator for comparing two Z-report versions.
 */
export function computeZReportDiff(
  earlier: ZReportSnapshotMetrics,
  later: ZReportSnapshotMetrics
): ZReportComparisonDiff {
  return {
    earlierVersion: earlier.version,
    laterVersion: later.version,
    order_count_diff: later.total_orders - earlier.total_orders,
    gross_sales_paise_diff: later.gross_sales_paise - earlier.gross_sales_paise,
    discount_paise_diff: later.discount_paise - earlier.discount_paise,
    taxable_sales_paise_diff: later.taxable_sales_paise - earlier.taxable_sales_paise,
    tax_paise_diff: later.tax_paise - earlier.tax_paise,
    cgst_paise_diff: later.cgst_paise - earlier.cgst_paise,
    sgst_paise_diff: later.sgst_paise - earlier.sgst_paise,
    net_sales_paise_diff: later.net_sales_paise - earlier.net_sales_paise,
    cash_collected_paise_diff: later.cash_collected_paise - earlier.cash_collected_paise,
    upi_collected_paise_diff: later.upi_collected_paise - earlier.upi_collected_paise,
    card_collected_paise_diff: later.card_collected_paise - earlier.card_collected_paise,
    total_collected_paise_diff: later.total_collected_paise - earlier.total_collected_paise,
  };
}
