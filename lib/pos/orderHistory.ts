/**
 * Everytime Creamery — Permanent Order History Domain & Storage
 * Phase 1.1 Feature Enhancement: Permanent Order History
 *
 * Implements permanent storage, search, multi-range filtering, and sorting
 * for historical completed orders. Operates completely independently of the
 * temporary 60-second active counter Completed queue.
 */

import {
  PosOrder,
  OriginalPaymentInfo,
  OrderSyncErrorKind,
} from './order';
import { formatTerminalToken } from '@/lib/utils';

export type { OriginalPaymentInfo };

export const ORDER_HISTORY_STORAGE_KEY = 'everytime_creamery_order_history_v1';

export type DateFilterOption =
  | 'all'
  | 'today'
  | 'yesterday'
  | 'week'
  | 'month'
  | 'custom';

export type HistorySortOption =
  | 'newest'
  | 'oldest'
  | 'highest'
  | 'lowest';

export interface OrderHistoryFilter {
  searchQuery?: string;
  dateFilter?: DateFilterOption;
  customStartDate?: string; // YYYY-MM-DD
  customEndDate?: string;   // YYYY-MM-DD
  sortOption?: HistorySortOption;
}

/**
 * In-memory fallback if localStorage is unavailable (e.g. private browsing or SSR).
 */
let memoryHistoryStore: PosOrder[] = [];

/**
 * Loads the permanent order history from browser localStorage (or in-memory fallback).
 */
export function loadOrderHistory(): PosOrder[] {
  if (typeof window === 'undefined') {
    return memoryHistoryStore;
  }

  try {
    const raw = window.localStorage.getItem(ORDER_HISTORY_STORAGE_KEY);
    if (!raw) {
      return memoryHistoryStore;
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      memoryHistoryStore = parsed;
      return parsed;
    }
  } catch (err) {
    console.warn('Failed to parse order history from localStorage:', err);
  }

  return memoryHistoryStore;
}

/**
 * Saves the given array of historical orders to browser storage.
 */
export function saveOrderHistory(orders: PosOrder[]): void {
  memoryHistoryStore = orders;

  if (typeof window === 'undefined') return;

  try {
    window.localStorage.setItem(ORDER_HISTORY_STORAGE_KEY, JSON.stringify(orders));
  } catch (err) {
    console.warn('Failed to persist order history to localStorage:', err);
  }
}

/**
 * Adds a completed order snapshot to permanent history.
 * Strictly prevents duplicates: if an order with the same order.id already exists, it is not duplicated.
 */
export function addOrderToHistory(order: PosOrder): PosOrder[] {
  const current = loadOrderHistory();

  // Deduplicate by ID
  const existingIdx = current.findIndex((o) => o.id === order.id);
  let updated: PosOrder[];

  if (existingIdx >= 0) {
    // Update existing record snapshot in place
    updated = [
      ...current.slice(0, existingIdx),
      order,
      ...current.slice(existingIdx + 1),
    ];
  } else {
    // Append new completed order
    updated = [...current, order];
  }

  saveOrderHistory(updated);
  return updated;
}

/**
 * Updates a locally stored order to SYNCED once the server confirms commit,
 * adopting authoritative server token and financial totals.
 */
export function markOrderSyncedInHistory(
  orderId: string,
  serverData?: {
    token_terminal?: string;
    token_seq?: number;
    business_date?: string;
    subtotal_paise?: number;
    discount_paise?: number;
    tax_paise?: number;
    cgst_paise?: number;
    sgst_paise?: number;
    total_paise?: number;
  }
): PosOrder[] {
  const current = loadOrderHistory();
  const now = new Date().toISOString();
  const updated = current.map((o) => {
    if (o.id !== orderId) return o;
    const serverToken =
      serverData?.token_terminal && serverData?.token_seq
        ? formatTerminalToken(serverData.token_terminal, serverData.token_seq)
        : o.token;
    const totalPaise =
      typeof serverData?.total_paise === 'number' ? serverData.total_paise : o.totalPaise;
    const serverBusinessDate =
      typeof serverData?.business_date === 'string' && serverData.business_date.trim()
        ? serverData.business_date.trim()
        : o.businessDate;
    return {
      ...o,
      token: serverToken,
      businessDate: serverBusinessDate,
      subtotalPaise:
        typeof serverData?.subtotal_paise === 'number'
          ? serverData.subtotal_paise
          : o.subtotalPaise,
      discountPaise:
        typeof serverData?.discount_paise === 'number'
          ? serverData.discount_paise
          : o.discountPaise,
      taxPreviewPaise:
        typeof serverData?.tax_paise === 'number' ? serverData.tax_paise : o.taxPreviewPaise,
      cgstPaise:
        typeof serverData?.cgst_paise === 'number' ? serverData.cgst_paise : o.cgstPaise,
      sgstPaise:
        typeof serverData?.sgst_paise === 'number' ? serverData.sgst_paise : o.sgstPaise,
      totalPaise,
      totalPayablePaise: totalPaise,
      syncStatus: 'SYNCED' as const,
      delayedReviewStatus: undefined,
      rejectionReason: null,
      syncError: null,
      syncErrorKind: undefined,
      syncRequiresAuth: false,
      syncedAt: now,
      lastSyncAttemptAt: now,
    };
  });
  saveOrderHistory(updated);
  return updated;
}

/**
 * Updates a locally stored order to PENDING_OWNER_REVIEW when the server confirms
 * that the order's original billing session was already STOPPED and queued the order
 * for explicit owner review. Never falsely marks the order as SYNCED.
 */
export function markOrderPendingOwnerReviewInHistory(
  orderId: string,
  serverData?: {
    billing_session_id?: string | null;
    terminal_id?: string | null;
    staff_member_id?: string | null;
    business_date?: string;
    server_received_at?: string | null;
    subtotal_paise?: number;
    discount_paise?: number;
    tax_paise?: number;
    cgst_paise?: number;
    sgst_paise?: number;
    total_paise?: number;
  }
): PosOrder[] {
  const current = loadOrderHistory();
  const now = new Date().toISOString();
  const updated = current.map((o) => {
    if (o.id !== orderId || o.syncStatus === 'SYNCED') return o;
    const totalPaise =
      typeof serverData?.total_paise === 'number' ? serverData.total_paise : o.totalPaise;
    const serverBusinessDate =
      typeof serverData?.business_date === 'string' && serverData.business_date.trim()
        ? serverData.business_date.trim()
        : o.businessDate;
    return {
      ...o,
      businessDate: serverBusinessDate,
      billingSessionId: serverData?.billing_session_id ?? o.billingSessionId,
      terminalId: serverData?.terminal_id ?? o.terminalId,
      staffMemberId: serverData?.staff_member_id ?? o.staffMemberId,
      subtotalPaise:
        typeof serverData?.subtotal_paise === 'number'
          ? serverData.subtotal_paise
          : o.subtotalPaise,
      discountPaise:
        typeof serverData?.discount_paise === 'number'
          ? serverData.discount_paise
          : o.discountPaise,
      taxPreviewPaise:
        typeof serverData?.tax_paise === 'number' ? serverData.tax_paise : o.taxPreviewPaise,
      cgstPaise:
        typeof serverData?.cgst_paise === 'number' ? serverData.cgst_paise : o.cgstPaise,
      sgstPaise:
        typeof serverData?.sgst_paise === 'number' ? serverData.sgst_paise : o.sgstPaise,
      totalPaise,
      totalPayablePaise: totalPaise,
      syncStatus: 'PENDING_OWNER_REVIEW' as const,
      delayedReviewStatus: 'PENDING_REVIEW' as const,
      syncError:
        'Awaiting Owner Review: Original billing session was already stopped when this offline order synchronized.',
      syncErrorKind: 'delayed_review' as const,
      syncRequiresAuth: false,
      lastSyncAttemptAt: serverData?.server_received_at || now,
    };
  });
  saveOrderHistory(updated);
  return updated;
}

/**
 * Updates a locally stored order to REJECTED when an owner explicitly rejects
 * a delayed offline order. Prevents automatic retries while preserving the local record.
 */
export function markOrderRejectedInHistory(
  orderId: string,
  rejectionReason?: string | null
): PosOrder[] {
  const current = loadOrderHistory();
  const now = new Date().toISOString();
  const reasonText =
    rejectionReason?.trim() || 'Rejected by owner during delayed offline order review.';
  const updated = current.map((o) => {
    if (o.id !== orderId || o.syncStatus === 'SYNCED') return o;
    return {
      ...o,
      syncStatus: 'REJECTED' as const,
      delayedReviewStatus: 'REJECTED' as const,
      rejectionReason: reasonText,
      syncError: `Owner Rejected: ${reasonText}`,
      syncErrorKind: 'rejected' as const,
      syncRequiresAuth: false,
      lastSyncAttemptAt: now,
    };
  });
  saveOrderHistory(updated);
  return updated;
}

/**
 * Records a cloud synchronization failure on a local order without downgrading
 * any order already confirmed in the database or already queued/decided in owner review.
 */
export function markOrderSyncFailedInHistory(
  orderId: string,
  error: string,
  kind: OrderSyncErrorKind = 'unknown'
): PosOrder[] {
  const current = loadOrderHistory();
  const now = new Date().toISOString();
  const updated = current.map((o) => {
    if (
      o.id !== orderId ||
      o.syncStatus === 'SYNCED' ||
      o.syncStatus === 'REJECTED'
    ) {
      return o;
    }
    return {
      ...o,
      syncStatus: 'SYNC_FAILED' as const,
      syncError: error,
      syncErrorKind: kind,
      syncRequiresAuth: kind === 'auth_expired',
      lastSyncAttemptAt: now,
    };
  });
  saveOrderHistory(updated);
  return updated;
}

/**
 * Merges database-confirmed orders with locally stored orders so unconfirmed
 * local orders (PENDING_SYNC / SYNC_FAILED / LOCAL_ONLY) remain visible for retry.
 */
export function mergeDatabaseAndLocalOrders(
  dbOrders: PosOrder[],
  localOrders: PosOrder[]
): PosOrder[] {
  const byId = new Map<string, PosOrder>();

  for (const dbOrder of dbOrders) {
    byId.set(dbOrder.id, {
      ...dbOrder,
      syncStatus: 'SYNCED',
      syncError: null,
      syncRequiresAuth: false,
    });
  }

  for (const localOrder of localOrders) {
    if (!byId.has(localOrder.id)) {
      if (localOrder.syncStatus === 'SYNCED') {
        // Keep synced local order only if DB list was empty/unavailable, otherwise rely on DB
        if (dbOrders.length === 0) {
          byId.set(localOrder.id, localOrder);
        }
      } else {
        byId.set(localOrder.id, {
          ...localOrder,
          syncStatus: localOrder.syncStatus || 'LOCAL_ONLY',
        });
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const timeA = new Date(a.completedAt || a.createdAt).getTime();
    const timeB = new Date(b.completedAt || b.createdAt).getTime();
    return timeB - timeA;
  });
}

/**
 * Resets / clears all order history (used in tests or manual reset).
 */
export function clearOrderHistory(): void {
  memoryHistoryStore = [];
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(ORDER_HISTORY_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

/**
 * Calculates any payment discrepancy between an order's authoritative total and its recorded payment total.
 * Note: Refunds and post-completion order edits are strictly prohibited by business rules.
 */
export function calculatePaymentDifference(order: PosOrder): {
  originalTotalPaise: number;
  currentTotalPaise: number;
  differencePaise: number;
  status: 'due' | 'overpaid' | 'exact';
} {
  const originalTotalPaise = order.originalPayment?.totalPaise ?? order.totalPaise;
  const currentTotalPaise = order.totalPaise;
  const differencePaise = currentTotalPaise - originalTotalPaise;

  let status: 'due' | 'overpaid' | 'exact' = 'exact';
  if (differencePaise > 0) {
    status = 'due';
  } else if (differencePaise < 0) {
    status = 'overpaid';
  }

  return {
    originalTotalPaise,
    currentTotalPaise,
    differencePaise,
    status,
  };
}

/**
 * Checks whether an order's completion timestamp falls within the specified date filter.
 */
export function isOrderInDateRange(
  order: PosOrder,
  filter: DateFilterOption,
  customStart?: string,
  customEnd?: string,
  refDate: Date = new Date()
): boolean {
  if (filter === 'all') return true;

  const dateStr = order.completedAt || order.createdAt;
  const orderDate = new Date(dateStr);
  if (isNaN(orderDate.getTime())) return true;

  // Normalize refDate to start of day
  const todayStart = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
  const todayEnd = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 23, 59, 59, 999);

  if (filter === 'today') {
    return orderDate >= todayStart && orderDate <= todayEnd;
  }

  if (filter === 'yesterday') {
    const yestStart = new Date(todayStart);
    yestStart.setDate(yestStart.getDate() - 1);
    const yestEnd = new Date(todayEnd);
    yestEnd.setDate(yestEnd.getDate() - 1);
    return orderDate >= yestStart && orderDate <= yestEnd;
  }

  if (filter === 'week') {
    // Last 7 days
    const weekStart = new Date(todayStart);
    weekStart.setDate(weekStart.getDate() - 6);
    return orderDate >= weekStart && orderDate <= todayEnd;
  }

  if (filter === 'month') {
    // Current calendar month
    const monthStart = new Date(refDate.getFullYear(), refDate.getMonth(), 1);
    const monthEnd = new Date(refDate.getFullYear(), refDate.getMonth() + 1, 0, 23, 59, 59, 999);
    return orderDate >= monthStart && orderDate <= monthEnd;
  }

  if (filter === 'custom') {
    if (!customStart && !customEnd) return true;

    if (customStart) {
      const [y, m, d] = customStart.split('-').map(Number);
      const cStart = new Date(y, m - 1, d, 0, 0, 0);
      if (orderDate < cStart) return false;
    }

    if (customEnd) {
      const [y, m, d] = customEnd.split('-').map(Number);
      const cEnd = new Date(y, m - 1, d, 23, 59, 59, 999);
      if (orderDate > cEnd) return false;
    }

    return true;
  }

  return true;
}

/**
 * Searches, filters, and sorts the permanent order history according to criteria.
 */
export function filterAndSortOrderHistory(
  orders: PosOrder[],
  filter: OrderHistoryFilter = {},
  refDate: Date = new Date()
): PosOrder[] {
  const {
    searchQuery = '',
    dateFilter = 'all',
    customStartDate,
    customEndDate,
    sortOption = 'newest',
  } = filter;

  const trimmedQuery = searchQuery.trim().toLowerCase();

  // 1. Filter by search and date range
  const filtered = orders.filter((order) => {
    // Date filter check
    if (!isOrderInDateRange(order, dateFilter, customStartDate, customEndDate, refDate)) {
      return false;
    }

    // Search query check
    if (trimmedQuery) {
      const matchToken = order.token.toLowerCase().includes(trimmedQuery);
      const matchId = order.id.toLowerCase().includes(trimmedQuery);
      const matchPayment = (order.paymentMethod || '').toLowerCase().includes(trimmedQuery);
      const matchItems = order.items.some(
        (item) =>
          item.productName.toLowerCase().includes(trimmedQuery) ||
          (item.variantLabel || '').toLowerCase().includes(trimmedQuery) ||
          (item.addOnLabel || '').toLowerCase().includes(trimmedQuery)
      );

      // Match formatted date/time string
      const dateText = (order.completedAt || order.createdAt).toLowerCase();
      const matchDate = dateText.includes(trimmedQuery);

      if (!matchToken && !matchId && !matchPayment && !matchItems && !matchDate) {
        return false;
      }
    }

    return true;
  });

  // 2. Sort results
  return [...filtered].sort((a, b) => {
    const timeA = new Date(a.completedAt || a.createdAt).getTime();
    const timeB = new Date(b.completedAt || b.createdAt).getTime();

    switch (sortOption) {
      case 'oldest':
        return timeA - timeB;
      case 'highest':
        return b.totalPaise - a.totalPaise;
      case 'lowest':
        return a.totalPaise - b.totalPaise;
      case 'newest':
      default:
        return timeB - timeA;
    }
  });
}

/**
 * Computes the total revenue in paise from a list of historical orders.
 */
export function calculateHistoryRevenuePaise(orders: PosOrder[]): number {
  return orders.reduce((sum, order) => sum + order.totalPaise, 0);
}

