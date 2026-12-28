/**
 * Everytime Creamery — Order History Query Validation & Normalization
 *
 * Pure helpers shared by the Staff order-history server action and client UI.
 * All date values are IST business dates (`YYYY-MM-DD`).
 */

import { isValidUUID } from '@/lib/utils';

export interface StaffOrdersQueryOptions {
  search?: string | null;
  /** Inclusive IST business date lower bound (YYYY-MM-DD). */
  startDate?: string | null;
  /** Inclusive IST business date upper bound (YYYY-MM-DD). */
  endDate?: string | null;
  limit?: number | null;
  /** Number of newest-first rows to skip for pagination. */
  offset?: number | null;
}

export interface NormalizedStaffOrdersQuery {
  search: string;
  /** Safe PostgREST `or()` filter terms for order identifiers. */
  searchTerms: string[];
  /** Safe ILIKE pattern for product/variant/add-on snapshots, or null. */
  itemSearchPattern: string | null;
  startDate: string | null;
  endDate: string | null;
  limit: number;
  offset: number;
}

export type NormalizeStaffOrdersQueryResult =
  | { ok: true; query: NormalizedStaffOrdersQuery }
  | { ok: false; error: string };

export const DEFAULT_STAFF_ORDERS_LIMIT = 200;
export const MAX_STAFF_ORDERS_LIMIT = 500;
export const MAX_STAFF_ORDERS_OFFSET = 5000;
export const MAX_ITEM_SEARCH_ORDER_IDS = 80;
const MAX_SEARCH_LENGTH = 80;
const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDateString(value: string): boolean {
  if (!ISO_DATE_ONLY_REGEX.test(value)) return false;
  const [year, month, day] = value.split('-').map((part) => Number.parseInt(part, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Builds safe PostgREST OR terms for real order identifiers only:
 * order UUID, terminal token prefix, token sequence, and combined `TERM-SEQ` token.
 * Unsafe PostgREST filter characters are stripped before use.
 */
export function buildOrderSearchTerms(rawSearch?: string | null): {
  sanitized: string;
  terms: string[];
} {
  const trimmed = String(rawSearch ?? '').trim().slice(0, MAX_SEARCH_LENGTH);
  const safe = trimmed.replace(/[^A-Za-z0-9#\- ]/g, '').replace(/\s+/g, ' ').trim();
  if (!safe) {
    return { sanitized: '', terms: [] };
  }

  const terms: string[] = [];
  if (isValidUUID(safe)) {
    terms.push(`id.eq.${safe}`);
  }
  if (safe.length >= 1) {
    terms.push(`token_terminal.ilike.%${safe}%`);
  }

  const digitsOnly = safe.replace(/^#/, '');
  if (/^\d{1,9}$/.test(digitsOnly)) {
    terms.push(`token_seq.eq.${Number.parseInt(digitsOnly, 10)}`);
  }

  const combined = safe.match(/^([A-Za-z][A-Za-z0-9]*)-(\d{1,9})$/);
  if (combined) {
    terms.push(
      `and(token_terminal.eq.${combined[1]},token_seq.eq.${Number.parseInt(combined[2], 10)})`
    );
  }

  return { sanitized: safe, terms };
}

export function normalizeStaffOrdersQuery(
  options?: StaffOrdersQueryOptions | null
): NormalizeStaffOrdersQueryResult {
  const rawStart = options?.startDate?.trim() || null;
  const rawEnd = options?.endDate?.trim() || null;

  if (rawStart && !isValidIsoDateString(rawStart)) {
    return { ok: false, error: 'Start date must be a valid date in YYYY-MM-DD format.' };
  }
  if (rawEnd && !isValidIsoDateString(rawEnd)) {
    return { ok: false, error: 'End date must be a valid date in YYYY-MM-DD format.' };
  }
  if (rawStart && rawEnd && rawEnd < rawStart) {
    return { ok: false, error: 'End date cannot be earlier than start date.' };
  }

  const rawLimit = options?.limit;
  let limit = DEFAULT_STAFF_ORDERS_LIMIT;
  if (typeof rawLimit === 'number' && Number.isFinite(rawLimit)) {
    limit = Math.min(MAX_STAFF_ORDERS_LIMIT, Math.max(1, Math.trunc(rawLimit)));
  }

  const rawOffset = options?.offset;
  let offset = 0;
  if (typeof rawOffset === 'number' && Number.isFinite(rawOffset)) {
    offset = Math.min(MAX_STAFF_ORDERS_OFFSET, Math.max(0, Math.trunc(rawOffset)));
  }

  const { sanitized, terms } = buildOrderSearchTerms(options?.search);
  const itemSearchPattern = sanitized ? `%${sanitized}%` : null;

  return {
    ok: true,
    query: {
      search: sanitized,
      searchTerms: terms,
      itemSearchPattern,
      startDate: rawStart,
      endDate: rawEnd,
      limit,
      offset,
    },
  };
}
