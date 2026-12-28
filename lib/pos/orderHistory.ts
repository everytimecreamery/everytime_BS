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
  OrderSyncStatus,
  OrderSyncErrorKind,
} from './order';
import { formatTerminalToken, isValidUUID } from '@/lib/utils';
import { resolveBusinessDate } from '@/lib/business-day';
import { getOrderPaymentSummary } from '@/lib/pos/payments';
import {
  assertValidTransactionTransition,
  isAutoSyncEligibleState,
  isStaleAuthRequirementEligibleForClearing,
  mapOrderToLifecycleState,
  type StaleAuthClearActor,
} from '@/lib/offline/stateMachine';
import { mergeManualReviewAuditEntries } from '@/lib/offline/indexedDb';
import {
  buildOfflineTransactionRecord,
  isIndexedDBAvailable,
  saveOfflineTransactionRecord,
  transitionOfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import { type TransactionLifecycleState } from '@/lib/offline/stateMachine';

export type { OriginalPaymentInfo };

export const ORDER_HISTORY_STORAGE_KEY = 'everytime_creamery_order_history_v1';

export type DateFilterOption =
  | 'all'
  | 'today'
  | 'yesterday'
  | 'week'
  | 'last30'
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
 * Cached raw localStorage payload + parsed array so repeated loadOrderHistory()
 * calls within one refresh/render cycle do not re-parse the same JSON.
 */
let cachedHistoryRaw: string | null = null;
let cachedHistoryParsed: PosOrder[] = memoryHistoryStore;

/**
 * Loads the permanent order history from browser localStorage (or in-memory fallback).
 * Reuses a cached parsed snapshot when the underlying localStorage payload is unchanged,
 * returning a defensive shallow copy so callers cannot mutate the shared cached array.
 */
export function loadOrderHistory(): PosOrder[] {
  if (typeof window === 'undefined') {
    return memoryHistoryStore.slice();
  }

  try {
    const raw = window.localStorage.getItem(ORDER_HISTORY_STORAGE_KEY);
    if (raw !== null && raw === cachedHistoryRaw) {
      return cachedHistoryParsed.slice();
    }
    if (!raw) {
      cachedHistoryRaw = null;
      cachedHistoryParsed = memoryHistoryStore;
      return memoryHistoryStore.slice();
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      cachedHistoryRaw = raw;
      memoryHistoryStore = parsed;
      cachedHistoryParsed = parsed;
      return parsed.slice();
    }
  } catch (err) {
    console.warn('Failed to parse order history from localStorage:', err);
  }

  return memoryHistoryStore.slice();
}

/**
 * Saves the given array of historical orders to browser storage and reports
 * explicit quota/storage errors so callers never pretend a failed write succeeded.
 */
export function saveOrderHistoryWithStatus(orders: PosOrder[]): {
  ok: boolean;
  error?: string;
  quotaExceeded?: boolean;
} {
  const snapshot = orders.slice();
  const previous = memoryHistoryStore;
  const previousRaw = cachedHistoryRaw;
  const previousParsed = cachedHistoryParsed;
  memoryHistoryStore = snapshot;

  if (typeof window === 'undefined') {
    cachedHistoryParsed = snapshot;
    return { ok: true };
  }

  try {
    const serialized = JSON.stringify(snapshot);
    window.localStorage.setItem(ORDER_HISTORY_STORAGE_KEY, serialized);
    cachedHistoryRaw = serialized;
    cachedHistoryParsed = snapshot;
    return { ok: true };
  } catch (err) {
    memoryHistoryStore = previous;
    cachedHistoryRaw = previousRaw;
    cachedHistoryParsed = previousParsed;
    const name =
      err && typeof err === 'object' && 'name' in err
        ? String((err as { name: unknown }).name)
        : '';
    const msg = err instanceof Error ? err.message : 'Failed to write order history to localStorage.';
    const quotaExceeded =
      name === 'QuotaExceededError' ||
      name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      /quota/i.test(msg);
    console.warn('Failed to persist order history to localStorage:', err);
    return { ok: false, error: msg, quotaExceeded };
  }
}

/**
 * Saves the given array of historical orders to browser storage.
 */
export function saveOrderHistory(orders: PosOrder[]): void {
  saveOrderHistoryWithStatus(orders);
}

/**
 * Adds a completed order snapshot to permanent history with explicit persistence status.
 * Strictly prevents duplicates: if an order with the same order.id already exists, it is not duplicated.
 */
export function addOrderToHistoryWithStatus(order: PosOrder): {
  ok: boolean;
  orders: PosOrder[];
  error?: string;
  quotaExceeded?: boolean;
} {
  const current = loadOrderHistory();
  const existingIdx = current.findIndex((o) => o.id === order.id);
  const existingOrder = existingIdx >= 0 ? current[existingIdx] : undefined;
  const mergedAudit = mergeManualReviewAuditEntries(
    existingOrder?.manualReviewAudit,
    order.manualReviewAudit
  );
  const mergedOrder: PosOrder = mergedAudit
    ? { ...order, manualReviewAudit: mergedAudit }
    : order;
  const updated: PosOrder[] =
    existingIdx >= 0
      ? [...current.slice(0, existingIdx), mergedOrder, ...current.slice(existingIdx + 1)]
      : [...current, mergedOrder];

  const writeRes = saveOrderHistoryWithStatus(updated);
  if (!writeRes.ok) {
    return {
      ok: false,
      orders: current,
      error: writeRes.error,
      quotaExceeded: writeRes.quotaExceeded,
    };
  }
  return { ok: true, orders: updated };
}

/**
 * Adds a completed order snapshot to permanent history.
 * Strictly prevents duplicates: if an order with the same order.id already exists, it is not duplicated.
 */
export function addOrderToHistory(order: PosOrder): PosOrder[] {
  return addOrderToHistoryWithStatus(order).orders;
}

/**
 * Structurally identifies legacy pre-Supabase local-only orders (e.g., Phase 1.1 `ord_*` IDs).
 * Strictly checks UUID compatibility so legitimate UUID-based offline orders are never
 * misclassified as legacy regardless of age or missing metadata.
 */
export function isLegacyLocalOnlyOrder(order: Pick<PosOrder, 'id'>): boolean {
  return !isValidUUID(order.id);
}

/**
 * Determines the authoritative client-side sync classification for a local order record:
 * - Non-UUID IDs -> LEGACY_LOCAL_ONLY (even if a prior broken retry flipped them to SYNC_FAILED)
 * - Valid UUID with explicit syncStatus -> preserved as-is
 * - Valid UUID without syncStatus -> LOCAL_ONLY (fail-closed, unconfirmed)
 */
export function classifyLocalOrderSyncStatus(order: PosOrder): OrderSyncStatus {
  if (isLegacyLocalOnlyOrder(order)) {
    return 'LEGACY_LOCAL_ONLY';
  }
  return order.syncStatus || 'LOCAL_ONLY';
}

/**
 * Pure in-memory normalization of a local order's sync classification.
 * Never clears, mutates, or deletes localStorage entries.
 */
export function normalizeLocalOrderSyncStatus(order: PosOrder): PosOrder {
  const syncStatus = classifyLocalOrderSyncStatus(order);
  if (syncStatus === 'LEGACY_LOCAL_ONLY') {
    return {
      ...order,
      syncStatus: 'LEGACY_LOCAL_ONLY',
      syncRequiresAuth: false,
    };
  }
  if (order.syncStatus === syncStatus) {
    return order;
  }
  return {
    ...order,
    syncStatus,
  };
}

/**
 * Returns true only for valid UUID-bearing local orders that still require
 * cloud synchronization (PENDING_SYNC, SYNC_FAILED, or UUID LOCAL_ONLY).
 * Strictly excludes SYNCED, PENDING_OWNER_REVIEW, REJECTED, and LEGACY_LOCAL_ONLY.
 */
export function isActionableUnsyncedOrder(order: PosOrder): boolean {
  const status = classifyLocalOrderSyncStatus(order);
  return (
    status === 'PENDING_SYNC' ||
    status === 'SYNC_FAILED' ||
    status === 'LOCAL_ONLY'
  );
}

/**
 * Returns true if any completed UUID-bearing order in `history` is still
 * actionable/unsynced and has not been verified present in IndexedDB.
 * When `verifiedIdbIds` is null (IndexedDB unavailable or unreadable), every
 * actionable completed UUID order is treated fail-closed as unrecovered.
 */
export function hasUnrecoveredLocalStorageOrders(
  history: readonly PosOrder[],
  verifiedIdbIds: ReadonlySet<string> | null
): boolean {
  return history.some(
    (h) =>
      Boolean(h) &&
      !isLegacyLocalOnlyOrder(h) &&
      h.status === 'COMPLETED' &&
      isActionableUnsyncedOrder(h) &&
      (verifiedIdbIds === null || !verifiedIdbIds.has(h.id))
  );
}

/**
 * Returns true only for valid UUID-bearing offline orders eligible for automatic
 * retry when connectivity returns.
 * Strictly excludes LEGACY_LOCAL_ONLY, MANUAL_REVIEW, PENDING_OWNER_REVIEW,
 * REJECTED, COMPLETED, and non-network errors.
 */
export function isAutoRetryableOfflineOrder(order: PosOrder): boolean {
  if (isLegacyLocalOnlyOrder(order)) return false;
  const lifecycleState = mapOrderToLifecycleState(order);
  if (!isAutoSyncEligibleState(lifecycleState)) return false;
  const status = classifyLocalOrderSyncStatus(order);
  if (status === 'PENDING_SYNC') return true;
  if (status === 'SYNC_FAILED' && order.syncErrorKind === 'network') return true;
  return false;
}

/**
 * Updates a locally stored order to SYNCED once the server confirms commit,
 * adopting authoritative server token and financial totals.
 * Legacy non-UUID records can never be marked SYNCED.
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
  if (!isValidUUID(orderId)) {
    return current;
  }
  const now = new Date().toISOString();
  const updated = current.map((o) => {
    if (o.id !== orderId || isLegacyLocalOnlyOrder(o)) return o;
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
      lifecycleState: 'COMPLETED' as const,
      requiresCashierSwitch: false,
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
  if (!isValidUUID(orderId)) {
    return current;
  }
  const now = new Date().toISOString();
  const updated = current.map((o) => {
    if (o.id !== orderId || o.syncStatus === 'SYNCED' || isLegacyLocalOnlyOrder(o)) return o;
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
      lifecycleState: 'PENDING_OWNER_REVIEW' as const,
      requiresCashierSwitch: false,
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
  if (!isValidUUID(orderId)) {
    return current;
  }
  const now = new Date().toISOString();
  const reasonText =
    rejectionReason?.trim() || 'Rejected by owner during delayed offline order review.';
  const updated = current.map((o) => {
    if (o.id !== orderId || o.syncStatus === 'SYNCED' || isLegacyLocalOnlyOrder(o)) return o;
    return {
      ...o,
      syncStatus: 'REJECTED' as const,
      lifecycleState: 'SERVER_REJECTED' as const,
      requiresCashierSwitch: false,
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
  if (!isValidUUID(orderId)) {
    return current;
  }
  const now = new Date().toISOString();
  const updated = current.map((o) => {
    if (
      o.id !== orderId ||
      o.syncStatus === 'SYNCED' ||
      o.syncStatus === 'REJECTED' ||
      isLegacyLocalOnlyOrder(o)
    ) {
      return o;
    }
    return {
      ...o,
      syncStatus: 'SYNC_FAILED' as const,
      lifecycleState:
        kind === 'network' || kind === 'auth_expired'
          ? ('RETRYABLE_FAILURE' as const)
          : ('MANUAL_REVIEW' as const),
      syncError: error,
      syncErrorKind: kind,
      syncRequiresAuth: kind === 'auth_expired',
      lastSyncAttemptAt: now,
    };
  });
  saveOrderHistory(updated);
  return updated;
}

export interface ClearStaleAuthMirrorResult {
  /** False only when the mirror write itself failed; nothing was cleared then. */
  ok: boolean;
  error?: string;
  quotaExceeded?: boolean;
  clearedIds: string[];
  updatedOrders: PosOrder[];
}

/**
 * Clears stale authentication requirements in the localStorage order history mirror
 * for eligible outbox orders owned by a server-verified Staff actor.
 * Uses the exact same fail-closed eligibility rules as IndexedDB so MANUAL_REVIEW,
 * cross-cashier, cross-store, and unverified records are never modified.
 *
 * When `onlyOrderIds` is given, the mirror only follows ids that IndexedDB already
 * cleared durably (the mirror never leads the durable store). The write result is
 * reported so a failed mirror write is never reported as a successful clear.
 */
export function clearStaleAuthRequirementsInOrderHistory(
  actor: StaleAuthClearActor | null | undefined,
  options: { serverVerified: boolean; onlyOrderIds?: readonly string[] }
): ClearStaleAuthMirrorResult {
  const empty: ClearStaleAuthMirrorResult = {
    ok: true,
    clearedIds: [],
    updatedOrders: [],
  };

  if (options?.serverVerified !== true) {
    return empty;
  }
  if (!actor || actor.role !== 'staff' || !actor.authType || !actor.storeId) {
    return empty;
  }
  if (actor.authType === 'staff_pin' && !actor.staffMemberId) {
    return empty;
  }
  if (actor.authType === 'supabase' && !actor.actorId && !actor.staffMemberId) {
    return empty;
  }

  const restrictTo = options.onlyOrderIds ? new Set(options.onlyOrderIds) : null;
  if (restrictTo && restrictTo.size === 0) {
    return empty;
  }

  const current = loadOrderHistory();
  if (current.length === 0) {
    return empty;
  }

  const clearedIds: string[] = [];
  const updatedOrders: PosOrder[] = [];
  const now = new Date().toISOString();

  const nextHistory = current.map((o) => {
    if (isLegacyLocalOnlyOrder(o) || o.status !== 'COMPLETED') {
      return o;
    }
    const isRestrictedTarget = Boolean(restrictTo && restrictTo.has(o.id));
    if (restrictTo && !isRestrictedTarget) {
      return o;
    }
    const state = mapOrderToLifecycleState(o);
    const eligible = isStaleAuthRequirementEligibleForClearing(
      {
        state,
        storeId: o.storeId ?? null,
        // In restricted mode the durable IndexedDB record is authoritative and
        // has already verified this order carries a stale auth requirement.
        requiresAuth: Boolean(o.syncRequiresAuth) || isRestrictedTarget,
        lastErrorKind: o.syncErrorKind ?? null,
        requiresCashierSwitch: o.requiresCashierSwitch,
        serverReviewStatus: o.delayedReviewStatus ?? null,
        cashierRef: {
          cashierId: o.cashierId ?? null,
          staffMemberId: o.staffMemberId ?? null,
          // Prefer the recorded auth mode. Inference is a legacy-only fallback
          // for orders stored before `cashierAuthType` existed; it must never be
          // used to guess a mode that contradicts the durable record.
          authType:
            o.cashierAuthType !== undefined
              ? o.cashierAuthType
              : o.cashierId
                ? 'supabase'
                : o.staffMemberId
                  ? 'staff_pin'
                  : null,
        },
      },
      actor
    );
    if (!eligible) {
      return o;
    }

    assertValidTransactionTransition(state, 'PENDING_SYNC', o.id);
    const nextOrder: PosOrder = {
      ...o,
      syncStatus: 'PENDING_SYNC',
      lifecycleState: 'PENDING_SYNC',
      syncRequiresAuth: false,
      syncError: null,
      syncErrorKind: undefined,
      nextRetryAt: null,
      updatedAt: now,
    };
    clearedIds.push(o.id);
    updatedOrders.push(nextOrder);
    return nextOrder;
  });

  if (clearedIds.length === 0) {
    return empty;
  }

  const writeRes = saveOrderHistoryWithStatus(nextHistory);
  if (!writeRes.ok) {
    return {
      ok: false,
      error: writeRes.error,
      quotaExceeded: writeRes.quotaExceeded,
      clearedIds: [],
      updatedOrders: [],
    };
  }

  return { ok: true, clearedIds, updatedOrders };
}

export interface MergeOrdersOptions {
  /**
   * Indicates whether the authoritative database fetch succeeded.
   * When false (fetch error / offline), cached local SYNCED orders are preserved.
   * Defaults to true when omitted.
   */
  dbFetchSucceeded?: boolean;
}

/**
 * Determines whether a durable IndexedDB record (mapped to PosOrder) has newer or
 * more specific lifecycle, recovery, identity, or audit metadata that must be
 * mirrored into localStorage orderHistory on mount/rehydration.
 * Never downgrades a confirmed SYNCED record to an unsynced status.
 */
export function shouldSyncIndexedDbOrderToHistoryMirror(
  existingLocal: PosOrder | undefined,
  idbOrder: PosOrder
): boolean {
  if (!existingLocal) {
    return true;
  }

  const localAuditLen = existingLocal.manualReviewAudit?.length ?? 0;
  const idbAuditLen = idbOrder.manualReviewAudit?.length ?? 0;
  const hasNewAudit =
    idbAuditLen > 0 &&
    (idbAuditLen > localAuditLen ||
      JSON.stringify(existingLocal.manualReviewAudit ?? []) !==
        JSON.stringify(idbOrder.manualReviewAudit ?? []));

  if (existingLocal.syncStatus === 'SYNCED') {
    if (idbOrder.syncStatus !== 'SYNCED') {
      return false;
    }
    return (
      hasNewAudit ||
      (existingLocal.cashierId ?? null) !== (idbOrder.cashierId ?? null) ||
      (existingLocal.storeId ?? null) !== (idbOrder.storeId ?? null)
    );
  }

  if (idbOrder.syncStatus === 'SYNCED') {
    return true;
  }

  return (
    existingLocal.syncStatus !== idbOrder.syncStatus ||
    existingLocal.lifecycleState !== idbOrder.lifecycleState ||
    mapOrderToLifecycleState(existingLocal) !== mapOrderToLifecycleState(idbOrder) ||
    Boolean(existingLocal.requiresCashierSwitch) !== Boolean(idbOrder.requiresCashierSwitch) ||
    (existingLocal.syncError ?? null) !== (idbOrder.syncError ?? null) ||
    (existingLocal.syncErrorKind ?? undefined) !== (idbOrder.syncErrorKind ?? undefined) ||
    Boolean(existingLocal.syncRequiresAuth) !== Boolean(idbOrder.syncRequiresAuth) ||
    Boolean(existingLocal.lastTimeoutUncertain) !== Boolean(idbOrder.lastTimeoutUncertain) ||
    (existingLocal.syncRetryCount ?? 0) !== (idbOrder.syncRetryCount ?? 0) ||
    (existingLocal.nextRetryAt ?? null) !== (idbOrder.nextRetryAt ?? null) ||
    (existingLocal.delayedReviewStatus ?? undefined) !== (idbOrder.delayedReviewStatus ?? undefined) ||
    (existingLocal.rejectionReason ?? null) !== (idbOrder.rejectionReason ?? null) ||
    (existingLocal.cashierId ?? null) !== (idbOrder.cashierId ?? null) ||
    (existingLocal.storeId ?? null) !== (idbOrder.storeId ?? null) ||
    hasNewAudit
  );
}

/**
 * Batched, single-write mirroring of durable IndexedDB records into the localStorage
 * order-history mirror.
 */
export interface SyncIndexedDbRecordsToHistoryMirrorResult {
  ok: boolean;
  error?: string;
  quotaExceeded?: boolean;
  written: boolean;
  mergedCount: number;
  skippedCount: number;
  records: PosOrder[];
}

const PROTECTED_MIRROR_LIFECYCLE_STATES = new Set<string>([
  'MANUAL_REVIEW',
  'PENDING_OWNER_REVIEW',
  'SERVER_REJECTED',
  'SERVER_CONFIRMED',
  'COMPLETED',
]);

/**
 * True when the record carries an Owner rejection decision for a delayed offline
 * order. The durable record keeps `state = 'MANUAL_REVIEW'` for a rejection, so
 * the decision must be read from the review fields, never inferred from the
 * lifecycle label alone.
 */
function isRejectedMirrorOrder(order: PosOrder): boolean {
  return (
    order.syncStatus === 'REJECTED' ||
    order.delayedReviewStatus === 'REJECTED' ||
    order.lifecycleState === 'SERVER_REJECTED'
  );
}

function isFinalizedMirrorOrder(order: PosOrder): boolean {
  return order.lifecycleState === 'COMPLETED' || order.lifecycleState === 'SERVER_CONFIRMED';
}

/**
 * Lifecycle precedence used to stop a stale snapshot from overwriting a newer
 * one. `MANUAL_REVIEW` on its own is an attention/outbox state (for example a
 * required cashier switch) and ranks below an order awaiting Owner review. An
 * Owner rejection is final for review purposes, so it ranks above
 * `PENDING_OWNER_REVIEW`; that is why rejection is detected from the review
 * fields rather than from the `MANUAL_REVIEW` label.
 */
function mirrorLifecycleRank(order: PosOrder): number {
  if (order.lifecycleState === 'COMPLETED') return 6;
  if (order.lifecycleState === 'SERVER_CONFIRMED') return 5;
  if (isRejectedMirrorOrder(order)) return 4;
  if (order.lifecycleState === 'PENDING_OWNER_REVIEW') return 3;
  if (order.lifecycleState === 'MANUAL_REVIEW') return 2;
  return 1;
}

export function syncIndexedDbRecordsToHistoryMirror(
  records: readonly PosOrder[]
): SyncIndexedDbRecordsToHistoryMirrorResult {
  const current = loadOrderHistory();
  const next: PosOrder[] = [...current];
  let changed = false;
  let mergedCount = 0;
  let skippedCount = 0;

  for (const idbOrder of records || []) {
    if (!idbOrder || typeof idbOrder.id !== 'string') {
      skippedCount += 1;
      continue;
    }
    const existingIdx = next.findIndex((o) => o.id === idbOrder.id);
    const existing = existingIdx >= 0 ? next[existingIdx] : undefined;

    const existingProtected =
      !!existing &&
      PROTECTED_MIRROR_LIFECYCLE_STATES.has(String(existing.lifecycleState));
    const idbProtected = PROTECTED_MIRROR_LIFECYCLE_STATES.has(
      String(idbOrder.lifecycleState)
    );
    if (existingProtected && !idbProtected) {
      skippedCount += 1;
      continue;
    }
    if (existingProtected && idbProtected) {
      const existingRejected = isRejectedMirrorOrder(existing!);
      const incomingRejected = isRejectedMirrorOrder(idbOrder);

      // A rejected order must never be promoted to a successful or finalized
      // sale by an outbox snapshot, and finalized history must never regress to
      // a rejection or review state.
      if (existingRejected && !incomingRejected) {
        skippedCount += 1;
        continue;
      }
      if (isFinalizedMirrorOrder(existing!) && incomingRejected) {
        skippedCount += 1;
        continue;
      }

      if (mirrorLifecycleRank(idbOrder) < mirrorLifecycleRank(existing!)) {
        skippedCount += 1;
        continue;
      }
    }

    if (!shouldSyncIndexedDbOrderToHistoryMirror(existing, idbOrder)) {
      skippedCount += 1;
      continue;
    }

    const mergedAudit = mergeManualReviewAuditEntries(
      existing?.manualReviewAudit,
      idbOrder.manualReviewAudit
    );
    const mergedOrder: PosOrder = mergedAudit
      ? { ...idbOrder, manualReviewAudit: mergedAudit }
      : { ...idbOrder };

    if (existingIdx >= 0) {
      next[existingIdx] = mergedOrder;
    } else {
      next.push(mergedOrder);
    }
    changed = true;
    mergedCount += 1;
  }

  if (!changed) {
    return {
      ok: true,
      written: false,
      mergedCount: 0,
      skippedCount,
      records: current,
    };
  }

  const writeRes = saveOrderHistoryWithStatus(next);
  if (!writeRes.ok) {
    return {
      ok: false,
      error: writeRes.error,
      quotaExceeded: writeRes.quotaExceeded,
      written: false,
      mergedCount: 0,
      skippedCount,
      records: current,
    };
  }
  return {
    ok: true,
    written: true,
    mergedCount,
    skippedCount,
    records: next,
  };
}

/**
 * Merges database-confirmed orders with locally stored orders across all 6 sync states:
 * 1. SYNCED (DB-confirmed)
 * 2. PENDING_SYNC (valid UUID awaiting sync)
 * 3. SYNC_FAILED (valid UUID failed sync)
 * 4. PENDING_OWNER_REVIEW (valid UUID queued for owner review)
 * 5. REJECTED (valid UUID rejected by owner)
 * 6. LEGACY_LOCAL_ONLY (non-UUID pre-cloud records, preserved read-only)
 * (Plus UUID-bearing LOCAL_ONLY preserved fail-closed as unconfirmed.)
 *
 * Never hides legitimate UUID offline orders, never promotes absent orders to SYNCED,
 * and preserves cached SYNCED orders when the database fetch fails.
 */
export function mergeDatabaseAndLocalOrders(
  dbOrders: PosOrder[],
  localOrders: PosOrder[],
  options: MergeOrdersOptions = {}
): PosOrder[] {
  const { dbFetchSucceeded = true } = options;
  const byId = new Map<string, PosOrder>();

  for (const dbOrder of dbOrders) {
    if (!isValidUUID(dbOrder.id)) continue;
    byId.set(dbOrder.id, {
      ...dbOrder,
      syncStatus: 'SYNCED',
      lifecycleState: 'COMPLETED',
      requiresCashierSwitch: false,
      delayedReviewStatus: undefined,
      rejectionReason: null,
      syncError: null,
      syncErrorKind: undefined,
      syncRequiresAuth: false,
    });
  }

  for (const rawLocalOrder of localOrders) {
    const localOrder = normalizeLocalOrderSyncStatus(rawLocalOrder);
    if (!byId.has(localOrder.id)) {
      if (localOrder.syncStatus === 'SYNCED') {
        // Keep cached SYNCED local order if DB fetch failed or returned empty;
        // only rely solely on dbOrders when an authoritative non-empty DB snapshot succeeded.
        if (!dbFetchSucceeded || dbOrders.length === 0) {
          byId.set(localOrder.id, localOrder);
        }
      } else {
        byId.set(localOrder.id, localOrder);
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
 * Non-destructively reconciles localStorage history against authoritative confirmed DB orders.
 * - ONLY promotes a local UUID record to SYNCED when its exact UUID is confirmed present
 *   with status === 'COMPLETED' in `dbOrders` (e.g., an Owner-approved delayed offline order
 *   or a lost-response order that committed on the server).
 * - NEVER deletes or clears any local record (including legacy non-UUID records).
 * - NEVER marks an order SYNCED unless confirmed present in `dbOrders`.
 */
export function reconcileConfirmedDatabaseOrdersInHistory(
  dbOrders: PosOrder[]
): PosOrder[] {
  const current = loadOrderHistory();
  if (current.length === 0 || dbOrders.length === 0) {
    return current;
  }

  const dbById = new Map<string, PosOrder>();
  for (const dbOrder of dbOrders) {
    if (isValidUUID(dbOrder.id) && dbOrder.status === 'COMPLETED') {
      dbById.set(dbOrder.id, dbOrder);
    }
  }

  if (dbById.size === 0) {
    return current;
  }

  let changed = false;
  const updated = current.map((localOrder) => {
    if (isLegacyLocalOnlyOrder(localOrder)) {
      // Preserve legacy records verbatim in localStorage without modification or deletion
      return localOrder;
    }

    const confirmed = dbById.get(localOrder.id);
    if (!confirmed) {
      return localOrder;
    }

    const localPaymentsCount = localOrder.payments?.length ?? 0;
    const confirmedPaymentsCount = confirmed.payments?.length ?? 0;
    const needsUpdate =
      localOrder.syncStatus !== 'SYNCED' ||
      localOrder.token !== confirmed.token ||
      localOrder.totalPaise !== confirmed.totalPaise ||
      localOrder.businessDate !== confirmed.businessDate ||
      (confirmedPaymentsCount > 0 && localPaymentsCount !== confirmedPaymentsCount) ||
      Boolean(confirmed.upiUtr && localOrder.upiUtr !== confirmed.upiUtr);

    if (!needsUpdate) {
      return localOrder;
    }

    changed = true;
    return {
      ...localOrder,
      status: 'COMPLETED' as const,
      token: confirmed.token || localOrder.token,
      businessDate: confirmed.businessDate || localOrder.businessDate,
      subtotalPaise: confirmed.subtotalPaise,
      discountPaise: confirmed.discountPaise,
      taxPreviewPaise: confirmed.taxPreviewPaise,
      cgstPaise: confirmed.cgstPaise ?? localOrder.cgstPaise,
      sgstPaise: confirmed.sgstPaise ?? localOrder.sgstPaise,
      totalPaise: confirmed.totalPaise,
      totalPayablePaise: confirmed.totalPaise,
      payments:
        confirmed.payments && confirmed.payments.length > 0
          ? confirmed.payments
          : localOrder.payments,
      upiUtr: confirmed.upiUtr ?? localOrder.upiUtr,
      tenderedPaise: localOrder.tenderedPaise ?? confirmed.tenderedPaise,
      changePaise: localOrder.changePaise ?? confirmed.changePaise,
      syncStatus: 'SYNCED' as const,
      lifecycleState: 'COMPLETED' as const,
      requiresCashierSwitch: false,
      delayedReviewStatus: undefined,
      rejectionReason: null,
      syncError: null,
      syncErrorKind: undefined,
      syncRequiresAuth: false,
      syncedAt: confirmed.syncedAt || localOrder.syncedAt || new Date().toISOString(),
    };
  });

  if (changed) {
    saveOrderHistory(updated);
  }

  return updated;
}

/**
 * Resets / clears all order history (used in tests or manual reset).
 */
export function clearOrderHistory(): void {
  memoryHistoryStore = [];
  cachedHistoryRaw = null;
  cachedHistoryParsed = [];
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

export function shiftIsoCalendarDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Validates a user-supplied custom business-date range (`YYYY-MM-DD`).
 * Empty bounds are allowed and mean "open-ended" on that side.
 */
export function validateCustomDateRange(
  customStart?: string | null,
  customEnd?: string | null
): { valid: boolean; error?: string } {
  const start = (customStart || '').trim();
  const end = (customEnd || '').trim();
  const isValidIso = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d
    );
  };
  if (start && !isValidIso(start)) {
    return { valid: false, error: 'Start date must be a valid date in YYYY-MM-DD format.' };
  }
  if (end && !isValidIso(end)) {
    return { valid: false, error: 'End date must be a valid date in YYYY-MM-DD format.' };
  }
  if (start && end && end < start) {
    return { valid: false, error: 'End date cannot be earlier than start date.' };
  }
  return { valid: true };
}

/**
 * Resolves a date filter into inclusive IST business-date bounds for server queries.
 */
export function getBusinessDateRangeForFilter(
  filter: DateFilterOption,
  customStart?: string | null,
  customEnd?: string | null,
  refDate: Date = new Date()
): { startDate: string | null; endDate: string | null; error?: string } {
  if (filter === 'all') {
    return { startDate: null, endDate: null };
  }
  const todayBizDate = resolveBusinessDate(refDate);
  if (filter === 'today') {
    return { startDate: todayBizDate, endDate: todayBizDate };
  }
  if (filter === 'yesterday') {
    const yesterday = shiftIsoCalendarDate(todayBizDate, -1);
    return { startDate: yesterday, endDate: yesterday };
  }
  if (filter === 'week') {
    return { startDate: shiftIsoCalendarDate(todayBizDate, -6), endDate: todayBizDate };
  }
  if (filter === 'last30') {
    return { startDate: shiftIsoCalendarDate(todayBizDate, -29), endDate: todayBizDate };
  }
  if (filter === 'month') {
    const [year, month] = todayBizDate.split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const monthPrefix = todayBizDate.slice(0, 7);
    return {
      startDate: `${monthPrefix}-01`,
      endDate: `${monthPrefix}-${String(lastDay).padStart(2, '0')}`,
    };
  }
  if (filter === 'custom') {
    const validation = validateCustomDateRange(customStart, customEnd);
    if (!validation.valid) {
      return { startDate: null, endDate: null, error: validation.error };
    }
    return {
      startDate: customStart?.trim() || null,
      endDate: customEnd?.trim() || null,
    };
  }
  return { startDate: null, endDate: null };
}

/**
 * Fail-closed check for financial sales reporting parity.
 * ONLY orders that are both COMPLETED and authoritatively SYNCED count as finalized sales.
 * Strictly excludes undefined syncStatus, LOCAL_ONLY, LEGACY_LOCAL_ONLY, PENDING_SYNC,
 * SYNC_FAILED, PENDING_OWNER_REVIEW, REJECTED, and any non-COMPLETED order.
 */
export function isOrderFinalizedForReporting(order: PosOrder): boolean {
  return order.status === 'COMPLETED' && order.syncStatus === 'SYNCED';
}

/**
 * Checks whether an order's IST business date falls within the specified date filter.
 * Uses Midnight IST (Asia/Kolkata) calendar boundaries for Owner/Staff parity.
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
  if (!order.businessDate && isNaN(orderDate.getTime())) return true;

  const orderBizDate =
    order.businessDate && /^\d{4}-\d{2}-\d{2}$/.test(order.businessDate)
      ? order.businessDate
      : resolveBusinessDate(orderDate);
  const todayBizDate = resolveBusinessDate(refDate);

  if (filter === 'today') {
    return orderBizDate === todayBizDate;
  }

  if (filter === 'yesterday') {
    return orderBizDate === shiftIsoCalendarDate(todayBizDate, -1);
  }

  if (filter === 'week') {
    // Last 7 IST business dates inclusive
    const weekStartBizDate = shiftIsoCalendarDate(todayBizDate, -6);
    return orderBizDate >= weekStartBizDate && orderBizDate <= todayBizDate;
  }

  if (filter === 'last30') {
    // Last 30 IST business dates inclusive
    const startBizDate = shiftIsoCalendarDate(todayBizDate, -29);
    return orderBizDate >= startBizDate && orderBizDate <= todayBizDate;
  }

  if (filter === 'month') {
    // Current calendar month in IST
    const monthPrefix = todayBizDate.slice(0, 7);
    return orderBizDate.startsWith(monthPrefix);
  }

  if (filter === 'custom') {
    if (!customStart && !customEnd) return true;
    if (customStart && orderBizDate < customStart) return false;
    if (customEnd && orderBizDate > customEnd) return false;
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
      const paymentSummary = getOrderPaymentSummary(order);
      const matchPayment =
        (order.paymentMethod || '').toLowerCase().includes(trimmedQuery) ||
        paymentSummary.label.toLowerCase().includes(trimmedQuery) ||
        paymentSummary.upiUtrs.some((utr) => utr.toLowerCase().includes(trimmedQuery));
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
 * Computes the finalized sales revenue in paise from a list of orders.
 * Pending offline orders, unsynced local orders, and rejected orders are strictly excluded.
 */
export function calculateHistoryRevenuePaise(orders: PosOrder[]): number {
  return orders
    .filter(isOrderFinalizedForReporting)
    .reduce((sum, order) => sum + order.totalPaise, 0);
}


export const DEGRADED_LOCALSTORAGE_CHECKOUT_WARNING =
  'Order saved locally only (IndexedDB unavailable). Automatic synchronization is not confirmed until local storage recovery succeeds.';

export const DEGRADED_LOCALSTORAGE_HISTORY_ONLY_WARNING =
  'IndexedDB is unavailable. Local order history was saved to browser storage only (degraded durability until IndexedDB recovers).';

export type PersistOrderOutcome =
  | {
      kind: 'durable';
      backend: 'indexeddb';
      mirror: 'ok' | 'degraded';
      warning?: string;
    }
  | {
      kind: 'fallback';
      backend: 'localstorage';
      warning?: string;
    }
  | {
      kind: 'failed';
      stage: 'indexeddb' | 'localstorage';
      errorCode: 'QUOTA' | 'IDB_UNAVAILABLE' | 'WRITE_FAILED' | 'INVALID_TRANSITION';
      error: string;
    }
  | {
      kind: 'uncertain';
      stage: 'indexeddb';
      error: string;
    };

function mapPersistenceErrorCode(
  code: string | undefined
): 'QUOTA' | 'IDB_UNAVAILABLE' | 'WRITE_FAILED' | 'INVALID_TRANSITION' {
  if (code === 'QUOTA_EXCEEDED') return 'QUOTA';
  if (code === 'IDB_UNAVAILABLE') return 'IDB_UNAVAILABLE';
  if (code === 'INVALID_TRANSITION') return 'INVALID_TRANSITION';
  return 'WRITE_FAILED';
}

export async function persistOrderDurably(input: {
  order: PosOrder;
  targetState: TransactionLifecycleState;
  storeId?: string | null;
  cashierId?: string | null;
  authType?: 'supabase' | 'staff_pin' | null;
  lastTimeoutUncertain?: boolean;
  extra?: {
    serverToken?: string | null;
    serverBusinessDate?: string | null;
    serverReceivedAt?: string | null;
    serverReviewStatus?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | null;
    lastTimeoutUncertain?: boolean;
  };
}): Promise<PersistOrderOutcome> {
  const { order, targetState } = input;
  const storeId = input.storeId ?? order.storeId ?? null;
  const cashierId = input.cashierId ?? order.cashierId ?? null;
  const authType = input.authType ?? order.cashierAuthType ?? null;
  const lastTimeoutUncertain = Boolean(
    input.lastTimeoutUncertain ?? input.extra?.lastTimeoutUncertain ?? order.lastTimeoutUncertain
  );

  if (isIndexedDBAvailable()) {
    let firstWrite;
    try {
      const initialRecord = buildOfflineTransactionRecord({
        order,
        state: 'LOCAL_PERSISTED',
        storeId,
        cashierId,
        authType,
        lastTimeoutUncertain,
      });
      firstWrite = await saveOfflineTransactionRecord(initialRecord);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'IndexedDB write failed.';
      return { kind: 'uncertain', stage: 'indexeddb', error: msg };
    }
    if (!firstWrite.ok) {
      return {
        kind: 'failed',
        stage: 'indexeddb',
        errorCode: mapPersistenceErrorCode(firstWrite.errorCode),
        error: firstWrite.error || 'Local IndexedDB storage failed. Order was NOT saved locally.',
      };
    }

    if (targetState !== 'LOCAL_PERSISTED') {
      if (targetState === 'COMPLETED') {
        try {
          const t1 = await transitionOfflineTransactionRecord(order.id, 'SERVER_CONFIRMED', {
            serverOrderId: order.id,
            serverToken: input.extra?.serverToken || order.token,
            serverBusinessDate: input.extra?.serverBusinessDate || order.businessDate || null,
            serverReceivedAt: input.extra?.serverReceivedAt || new Date().toISOString(),
            lastError: null,
            lastErrorKind: null,
          });
          if (!t1.ok) {
            return {
              kind: 'failed',
              stage: 'indexeddb',
              errorCode: mapPersistenceErrorCode(t1.errorCode),
              error: t1.error || 'Failed to update transaction state in IndexedDB.',
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'IndexedDB transition failed.';
          return { kind: 'uncertain', stage: 'indexeddb', error: msg };
        }
      } else if (targetState === 'RETRYABLE_FAILURE') {
        try {
          const t0 = await transitionOfflineTransactionRecord(order.id, 'PENDING_SYNC');
          if (!t0.ok) {
            return {
              kind: 'failed',
              stage: 'indexeddb',
              errorCode: mapPersistenceErrorCode(t0.errorCode),
              error: t0.error || 'Failed to update transaction state in IndexedDB.',
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'IndexedDB transition failed.';
          return { kind: 'uncertain', stage: 'indexeddb', error: msg };
        }
      } else if (targetState === 'PENDING_OWNER_REVIEW') {
        // State machine requires LOCAL_PERSISTED -> SYNCING -> PENDING_OWNER_REVIEW
        // (never bypasses ALLOWED_TRANSITIONS and never marks order auto-syncable or finalized).
        try {
          const t0 = await transitionOfflineTransactionRecord(order.id, 'SYNCING');
          if (!t0.ok) {
            return {
              kind: 'failed',
              stage: 'indexeddb',
              errorCode: mapPersistenceErrorCode(t0.errorCode),
              error: t0.error || 'Failed to update transaction state in IndexedDB.',
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'IndexedDB transition failed.';
          return { kind: 'uncertain', stage: 'indexeddb', error: msg };
        }
      }
      try {
        const transRes = await transitionOfflineTransactionRecord(order.id, targetState, {
          ...(input.extra?.serverToken ? { serverToken: input.extra.serverToken } : {}),
          ...(input.extra?.serverBusinessDate
            ? { serverBusinessDate: input.extra.serverBusinessDate }
            : {}),
          ...(input.extra?.serverReceivedAt
            ? { serverReceivedAt: input.extra.serverReceivedAt }
            : {}),
          ...(input.extra?.serverReviewStatus
            ? { serverReviewStatus: input.extra.serverReviewStatus }
            : {}),
        });
        if (!transRes.ok) {
          return {
            kind: 'failed',
            stage: 'indexeddb',
            errorCode: mapPersistenceErrorCode(transRes.errorCode),
            error: transRes.error || 'Failed to update transaction state in IndexedDB.',
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'IndexedDB transition failed.';
        return { kind: 'uncertain', stage: 'indexeddb', error: msg };
      }
    }

    const mirrorRes = addOrderToHistoryWithStatus({
      ...order,
      storeId,
      cashierId,
      ...(authType !== null ? { cashierAuthType: authType } : {}),
      lifecycleState: targetState,
      lastTimeoutUncertain,
    });
    if (!mirrorRes.ok) {
      if (mirrorRes.quotaExceeded) {
        return {
          kind: 'durable',
          backend: 'indexeddb',
          mirror: 'degraded',
          warning:
            'Warning: localStorage mirror quota full (durable IndexedDB copy is preserved).',
        };
      }
      // Non-quota mirror write failure: report degraded but IDB is durable.
      return {
        kind: 'durable',
        backend: 'indexeddb',
        mirror: 'degraded',
        warning: mirrorRes.error || 'localStorage mirror write failed (durable IndexedDB copy is preserved).',
      };
    }
    return { kind: 'durable', backend: 'indexeddb', mirror: 'ok' };
  }

  // Degraded fallback when IndexedDB is unavailable:
  // Preserves original UUID, financial totals, and attribution without claiming server sync.
  const fallbackWrite = addOrderToHistoryWithStatus({
    ...order,
    storeId,
    cashierId,
    ...(authType !== null ? { cashierAuthType: authType } : {}),
    lifecycleState: targetState,
    lastTimeoutUncertain,
  });
  if (!fallbackWrite.ok) {
    const errMsg = fallbackWrite.quotaExceeded
      ? 'Browser local storage quota exceeded. Order was NOT saved — free storage or retry online.'
      : fallbackWrite.error || 'Local storage write failed. Order was NOT saved.';
    return {
      kind: 'failed',
      stage: 'localstorage',
      errorCode: fallbackWrite.quotaExceeded ? 'QUOTA' : mapPersistenceErrorCode(undefined),
      error: errMsg,
    };
  }
  const isServerAlreadyConfirmed =
    targetState === 'COMPLETED' || targetState === 'SERVER_CONFIRMED';
  return {
    kind: 'fallback',
    backend: 'localstorage',
    warning: isServerAlreadyConfirmed
      ? DEGRADED_LOCALSTORAGE_HISTORY_ONLY_WARNING
      : DEGRADED_LOCALSTORAGE_CHECKOUT_WARNING,
  };
}

export interface LocalStorageRecoveryFailure {
  orderId: string;
  token: string;
  error: string;
}

export interface RecoverLocalStorageOrdersResult {
  importedIds: string[];
  skippedDuplicateIds: string[];
  failed: LocalStorageRecoveryFailure[];
}

/**
 * Recovers completed UUID orders present only in browser localStorage into IndexedDB
 * when IndexedDB becomes available again.
 *
 * Invariants:
 * - Preserves original order UUID (`localId`) and `idempotencyKey` verbatim.
 * - Prevents duplicate imports (both against existing IndexedDB records and repeated list entries).
 * - Never auto-finalizes orders (preserves lifecycle state via `mapOrderToLifecycleState`).
 * - Never invents missing store/cashier/auth attribution from another actor.
 * - Reports any write failure explicitly without discarding the localStorage record.
 */
export async function recoverLocalStorageOrdersToIndexedDB(
  history: readonly PosOrder[],
  existingIdbIds: ReadonlySet<string>
): Promise<RecoverLocalStorageOrdersResult> {
  const importedIds: string[] = [];
  const skippedDuplicateIds: string[] = [];
  const failed: LocalStorageRecoveryFailure[] = [];
  const seenIds = new Set<string>(existingIdbIds);

  for (const h of history) {
    if (!h || isLegacyLocalOnlyOrder(h) || h.status !== 'COMPLETED') {
      continue;
    }
    if (seenIds.has(h.id)) {
      skippedDuplicateIds.push(h.id);
      continue;
    }

    const targetState = mapOrderToLifecycleState(h);
    const recordedAuthType =
      h.cashierAuthType !== undefined
        ? h.cashierAuthType
        : h.cashierId
          ? 'supabase'
          : h.staffMemberId
            ? 'staff_pin'
            : null;

    const rec = buildOfflineTransactionRecord({
      order: h,
      state: targetState,
      storeId: h.storeId ?? null,
      cashierId: h.cashierId ?? null,
      authType: recordedAuthType,
    });

    try {
      const saveRes = await saveOfflineTransactionRecord(rec);
      if (saveRes.ok) {
        seenIds.add(h.id);
        importedIds.push(h.id);
      } else {
        failed.push({
          orderId: h.id,
          token: h.token,
          error: saveRes.error || 'IndexedDB recovery write failed.',
        });
      }
    } catch (err) {
      failed.push({
        orderId: h.id,
        token: h.token,
        error: err instanceof Error ? err.message : 'IndexedDB recovery write failed.',
      });
    }
  }

  return { importedIds, skippedDuplicateIds, failed };
}
