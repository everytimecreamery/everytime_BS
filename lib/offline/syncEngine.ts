/**
 * Everytime Creamery — Offline Transaction Synchronization Engine
 * Phase 3: Multi-Tab Safe Outbox Processor, Bounded Backoff & Idempotent Recovery
 *
 * Guarantees:
 * - Single-flight per tab AND multi-tab exclusive locking via Web Locks API + localStorage lease.
 * - Bounded exponential backoff with jitter; never hot-loops retries.
 * - Timeout recovery queries server state by stable idempotencyKey before re-submitting.
 * - Never activates or alters billing sessions during synchronization.
 * - Preserves failed/rejected records in IndexedDB for manual review; partial queue
 *   failures never block other eligible transactions.
 */

import type { MenuItem } from '@/lib/mock/menu';
import { analyzeCartCatalogReconciliation } from '@/lib/pos/checkout';
import { formatPaise } from '@/lib/pos/calculations';
import {
  OrderSyncErrorKind,
  PosOrder,
  PaymentMethod,
  recalculateOrderTotals,
} from '@/lib/pos/order';
import type { SplitPaymentTenderInput } from '@/app/actions/orders';
import {
  classifySyncError,
  lookupOrderSyncStatus,
  syncOfflineOrderToDatabase,
  type LookupOrderSyncStatusResult,
  type PushOrderResult,
} from '@/lib/supabase/orders';
import {
  getAllOfflineTransactionRecords,
  offlineRecordToPosOrder,
  recoverInterruptedSyncingTransactions,
  saveSyncMetadata,
  transitionOfflineTransactionRecord,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import {
  isAutoSyncEligibleState,
  type TransactionLifecycleState,
} from '@/lib/offline/stateMachine';

export const SYNC_LEASE_STORAGE_KEY = 'everytime_pos_sync_lease_v1';
export const SYNC_BROADCAST_CHANNEL = 'everytime_pos_sync_channel';
export const LAST_SUCCESSFUL_SYNC_METADATA_KEY = 'last_successful_sync_at';

export const BASE_BACKOFF_MS = 2_000;
export const MAX_BACKOFF_MS = 120_000;
export const MAX_AUTO_RETRY_ATTEMPTS = 10;
const DEFAULT_LEASE_TTL_MS = 30_000;

export interface SyncActorContext {
  storeId: string | null;
  authType: 'supabase' | 'staff_pin' | null;
  staffMemberId: string | null;
  role: 'staff' | 'owner' | null;
}

export interface SyncRunItemResult {
  localId: string;
  idempotencyKey: string;
  outcome:
    | 'COMPLETED'
    | 'PENDING_OWNER_REVIEW'
    | 'RETRYABLE_FAILURE'
    | 'MANUAL_REVIEW'
    | 'AUTH_REQUIRED'
    | 'SKIPPED_BACKOFF'
    | 'SKIPPED_ACTOR_MISMATCH';
  error?: string;
  serverOrderId?: string | null;
}

export interface SyncBatchResult {
  executed: boolean;
  lockAcquired: boolean;
  totalEligible: number;
  syncedCount: number;
  pendingOwnerReviewCount: number;
  retryableFailureCount: number;
  manualReviewCount: number;
  authExpired: boolean;
  lastSuccessfulSyncAt: string | null;
  results: SyncRunItemResult[];
}

export interface SyncEngineDependencies {
  loadTransactions?: () => Promise<OfflineTransactionRecord[]>;
  transitionTransaction?: (
    localId: string,
    nextState: TransactionLifecycleState,
    patch?: Partial<
      Omit<
        OfflineTransactionRecord,
        'localId' | 'idempotencyKey' | 'schemaVersion' | 'state'
      >
    >
  ) => Promise<OfflineTransactionRecord | null>;
  submitOfflineOrder?: (
    order: PosOrder,
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number,
    payments?: SplitPaymentTenderInput[],
    options?: {
      upiUtr?: string | null;
      terminalId?: string | null;
      billingSessionId?: string | null;
      staffMemberId?: string | null;
    }
  ) => Promise<PushOrderResult>;
  lookupOrderStatus?: (orderId: string) => Promise<LookupOrderSyncStatusResult>;
  recordLastSyncAt?: (isoTimestamp: string) => Promise<void>;
  acquireLock?: <T>(fn: () => Promise<T>) => Promise<{ acquired: boolean; value?: T }>;
  broadcastUpdate?: (event: SyncBroadcastMessage) => void;
}

export interface SyncBroadcastMessage {
  type: 'SYNC_STATE_UPDATED' | 'SYNC_BATCH_COMPLETED';
  orderId?: string;
  state?: TransactionLifecycleState;
  tabId: string;
  timestamp: string;
}

const currentTabId = `tab_${Math.random().toString(36).slice(2, 10)}`;

/**
 * Computes bounded exponential backoff with ±25% jitter.
 */
export function computeBackoffDelayMs(
  attemptCount: number,
  randomFactor: number = Math.random()
): number {
  const safeAttempt = Math.max(1, Math.floor(attemptCount));
  const raw = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, safeAttempt - 1));
  const clampedRand = Math.min(1, Math.max(0, randomFactor));
  const jitterMultiplier = 0.75 + clampedRand * 0.5; // [0.75, 1.25]
  return Math.round(raw * jitterMultiplier);
}

const HTTP_TRANSIENT_STATUS_REGEX =
  /(?:^50[234](?:$|[\s:.,)-])|\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[:\s]+|error[:\s]+|code[:\s]+)50[234]\b|\b502\b.*\bgateway\b|\b503\b.*\bunavailable\b|\b504\b.*\b(?:gateway|timeout)\b)/i;

/**
 * Returns true if the error message indicates a timeout, gateway failure, or
 * uncertain network/transport failure where the server may have already committed
 * the transaction. Strictly returns false for validation, rejection, or auth errors.
 */
export function isUncertainTimeoutError(errorMessage?: string | null): boolean {
  const raw = errorMessage || '';
  const kind = classifySyncError(raw);
  if (
    kind === 'validation' ||
    kind === 'rejected' ||
    kind === 'auth_expired' ||
    kind === 'delayed_review' ||
    kind === 'legacy_incompatible'
  ) {
    return false;
  }
  if (kind === 'network') {
    return true;
  }
  const msg = raw.toLowerCase();
  return (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('etimedout') ||
    msg.includes('abort') ||
    msg.includes('gateway') ||
    msg.includes('econnreset') ||
    msg.includes('lost') ||
    msg.includes('failed to fetch') ||
    msg.includes('fetch failed') ||
    HTTP_TRANSIENT_STATUS_REGEX.test(msg)
  );
}

export function broadcastSyncEvent(
  msg: Omit<SyncBroadcastMessage, 'tabId' | 'timestamp'>
): void {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return;
  }
  try {
    const channel = new BroadcastChannel(SYNC_BROADCAST_CHANNEL);
    channel.postMessage({
      ...msg,
      tabId: currentTabId,
      timestamp: new Date().toISOString(),
    } satisfies SyncBroadcastMessage);
    channel.close();
  } catch {
    // Ignore BroadcastChannel unavailability
  }
}

export function subscribeToSyncBroadcasts(
  onMessage: (msg: SyncBroadcastMessage) => void
): () => void {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return () => {};
  }
  try {
    const channel = new BroadcastChannel(SYNC_BROADCAST_CHANNEL);
    const handler = (event: MessageEvent<SyncBroadcastMessage>) => {
      if (!event.data || event.data.tabId === currentTabId) return;
      onMessage(event.data);
    };
    channel.addEventListener('message', handler);
    return () => {
      try {
        channel.removeEventListener('message', handler);
        channel.close();
      } catch {
        // ignore
      }
    };
  } catch {
    return () => {};
  }
}

function tryAcquireLocalStorageLease(ttlMs: number = DEFAULT_LEASE_TTL_MS): boolean {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return true;
  }
  try {
    const now = Date.now();
    const raw = localStorage.getItem(SYNC_LEASE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { tabId?: string; expiresAt?: number };
      if (
        parsed &&
        parsed.tabId &&
        parsed.tabId !== currentTabId &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > now
      ) {
        return false;
      }
    }
    localStorage.setItem(
      SYNC_LEASE_STORAGE_KEY,
      JSON.stringify({ tabId: currentTabId, expiresAt: now + ttlMs })
    );
    return true;
  } catch {
    return true;
  }
}

function releaseLocalStorageLease(): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return;
  }
  try {
    const raw = localStorage.getItem(SYNC_LEASE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { tabId?: string };
    if (parsed?.tabId === currentTabId) {
      localStorage.removeItem(SYNC_LEASE_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

/**
 * Acquires an exclusive multi-tab sync lock using Web Locks API when available,
 * falling back to a localStorage TTL lease lock.
 */
export async function withMultiTabSyncLock<T>(
  fn: () => Promise<T>
): Promise<{ acquired: boolean; value?: T }> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.locks &&
    typeof navigator.locks.request === 'function'
  ) {
    let executed = false;
    let value: T | undefined;
    await navigator.locks.request(
      'everytime_pos_sync_lock',
      { ifAvailable: true },
      async (lock) => {
        if (!lock) {
          return;
        }
        executed = true;
        value = await fn();
      }
    );
    return { acquired: executed, value };
  }

  if (!tryAcquireLocalStorageLease()) {
    return { acquired: false };
  }

  try {
    const value = await fn();
    return { acquired: true, value };
  } finally {
    releaseLocalStorageLease();
  }
}

function isActorAuthorizedForRecord(
  record: OfflineTransactionRecord,
  actor?: SyncActorContext
): { authorized: boolean; reason?: string; requiresCashierSwitch?: boolean } {
  if (!actor) return { authorized: true };
  if (actor.storeId && record.storeId && actor.storeId !== record.storeId) {
    return {
      authorized: false,
      reason: 'Transaction belongs to a different store and cannot be synced from this account.',
    };
  }
  if (
    actor.authType === 'staff_pin' &&
    actor.staffMemberId &&
    record.cashierRef.staffMemberId &&
    actor.staffMemberId !== record.cashierRef.staffMemberId
  ) {
    const cashierName = record.cashierRef.staffMemberName || 'original cashier';
    return {
      authorized: false,
      requiresCashierSwitch: true,
      reason: `Pending offline order ${record.localToken} was created by ${cashierName}. Sign in as ${cashierName} or Store Owner to synchronize it.`,
    };
  }
  return { authorized: true };
}

/**
 * Processes all eligible pending transactions in the durable IndexedDB outbox.
 * Safe against concurrent runs, multi-tab races, timeouts, and partial queue failures.
 */
export async function runOfflineSyncBatch(params: {
  actor?: SyncActorContext;
  catalogItems?: MenuItem[];
  catalogIsAuthoritative?: boolean;
  specificOrderId?: string;
  force?: boolean;
  nowMs?: number;
  deps?: SyncEngineDependencies;
}): Promise<SyncBatchResult> {
  const {
    actor,
    catalogItems = [],
    catalogIsAuthoritative = false,
    specificOrderId,
    force = false,
    nowMs = Date.now(),
    deps = {},
  } = params;

  const lockRunner = deps.acquireLock ?? withMultiTabSyncLock;
  const loadTransactions =
    deps.loadTransactions ??
    (async () => {
      await recoverInterruptedSyncingTransactions();
      const res = await getAllOfflineTransactionRecords();
      return res.data || [];
    });
  const transitionTransaction =
    deps.transitionTransaction ??
    (async (localId, nextState, patch) => {
      const res = await transitionOfflineTransactionRecord(localId, nextState, patch);
      return res.data ?? null;
    });
  const submitOfflineOrder = deps.submitOfflineOrder ?? syncOfflineOrderToDatabase;
  const lookupOrderStatus = deps.lookupOrderStatus ?? lookupOrderSyncStatus;
  const recordLastSyncAt =
    deps.recordLastSyncAt ??
    (async (iso) => {
      await saveSyncMetadata(LAST_SUCCESSFUL_SYNC_METADATA_KEY, iso);
    });
  const emitBroadcast =
    deps.broadcastUpdate ??
    ((ev) => broadcastSyncEvent({ type: ev.type, orderId: ev.orderId, state: ev.state }));

  const lockResult = await lockRunner<SyncBatchResult>(async () => {
    const allRecords = await loadTransactions();
    const candidates = allRecords.filter((rec) => {
      if (specificOrderId && rec.localId !== specificOrderId) return false;
      if (specificOrderId && rec.state === 'MANUAL_REVIEW') return true;
      return isAutoSyncEligibleState(rec.state);
    });

    const results: SyncRunItemResult[] = [];
    let syncedCount = 0;
    let pendingOwnerReviewCount = 0;
    let retryableFailureCount = 0;
    let manualReviewCount = 0;
    let authExpired = false;
    let lastSuccessfulSyncAt: string | null = null;

    const handleRecordFailure = async (failure: {
      record: OfflineTransactionRecord;
      attemptNo: number;
      attemptAt: string;
      errMsg: string;
      isThrown: boolean;
      preservePriorUncertainty: boolean;
    }) => {
      const {
        record: rec,
        attemptNo: currentAttemptNo,
        attemptAt: currentAttemptAt,
        errMsg,
        isThrown,
        preservePriorUncertainty,
      } = failure;

      const rawKind: OrderSyncErrorKind = classifySyncError(errMsg);
      const effectiveKind: OrderSyncErrorKind =
        isThrown && rawKind === 'unknown' ? 'network' : rawKind;
      const uncertain =
        preservePriorUncertainty ||
        effectiveKind === 'network' ||
        isUncertainTimeoutError(errMsg);

      if (effectiveKind === 'auth_expired') {
        authExpired = true;
        await transitionTransaction(rec.localId, 'RETRYABLE_FAILURE', {
          lastError: errMsg,
          lastErrorKind: 'auth_expired',
          requiresAuth: true,
          retryMetadata: {
            ...rec.retryMetadata,
            attemptCount: currentAttemptNo,
            lastAttemptAt: currentAttemptAt,
            nextRetryAt: null,
            lastTimeoutUncertain: uncertain,
          },
        });
        retryableFailureCount += 1;
        results.push({
          localId: rec.localId,
          idempotencyKey: rec.idempotencyKey,
          outcome: 'AUTH_REQUIRED',
          error: errMsg,
        });
        return;
      }

      if (effectiveKind === 'network' || effectiveKind === 'unknown') {
        const maxAttempts =
          rec.retryMetadata.maxAttempts > 0
            ? rec.retryMetadata.maxAttempts
            : MAX_AUTO_RETRY_ATTEMPTS;

        if (currentAttemptNo >= maxAttempts) {
          await transitionTransaction(rec.localId, 'MANUAL_REVIEW', {
            lastError: `Max automatic retries (${maxAttempts}) reached: ${errMsg}`,
            lastErrorKind: effectiveKind,
            requiresAuth: false,
            retryMetadata: {
              ...rec.retryMetadata,
              attemptCount: currentAttemptNo,
              lastAttemptAt: currentAttemptAt,
              nextRetryAt: null,
              lastTimeoutUncertain: uncertain,
            },
          });
          manualReviewCount += 1;
          results.push({
            localId: rec.localId,
            idempotencyKey: rec.idempotencyKey,
            outcome: 'MANUAL_REVIEW',
            error: errMsg,
          });
        } else {
          const delayMs = computeBackoffDelayMs(currentAttemptNo);
          await transitionTransaction(rec.localId, 'RETRYABLE_FAILURE', {
            lastError: errMsg,
            lastErrorKind: effectiveKind,
            requiresAuth: false,
            retryMetadata: {
              ...rec.retryMetadata,
              attemptCount: currentAttemptNo,
              lastAttemptAt: currentAttemptAt,
              nextRetryAt: new Date(nowMs + delayMs).toISOString(),
              lastTimeoutUncertain: uncertain,
            },
          });
          retryableFailureCount += 1;
          results.push({
            localId: rec.localId,
            idempotencyKey: rec.idempotencyKey,
            outcome: 'RETRYABLE_FAILURE',
            error: errMsg,
          });
        }
        return;
      }

      // Permanent validation / billing / business rejection -> SERVER_REJECTED -> MANUAL_REVIEW
      const rejectionRetryMeta = {
        ...rec.retryMetadata,
        attemptCount: currentAttemptNo,
        lastAttemptAt: currentAttemptAt,
        nextRetryAt: null,
        lastTimeoutUncertain: preservePriorUncertainty,
      };
      const rejectionPatch = {
        lastError: errMsg,
        lastErrorKind: effectiveKind,
        requiresAuth: false,
        ...(effectiveKind === 'rejected'
          ? { serverReviewStatus: 'REJECTED' as const }
          : {}),
        retryMetadata: rejectionRetryMeta,
      };
      await transitionTransaction(rec.localId, 'SERVER_REJECTED', rejectionPatch);
      await transitionTransaction(rec.localId, 'MANUAL_REVIEW', rejectionPatch);
      manualReviewCount += 1;
      results.push({
        localId: rec.localId,
        idempotencyKey: rec.idempotencyKey,
        outcome: 'MANUAL_REVIEW',
        error: errMsg,
      });
    };

    for (const record of candidates) {
      if (authExpired && !specificOrderId) {
        break;
      }

      if (
        !force &&
        record.retryMetadata.nextRetryAt &&
        Date.parse(record.retryMetadata.nextRetryAt) > nowMs
      ) {
        results.push({
          localId: record.localId,
          idempotencyKey: record.idempotencyKey,
          outcome: 'SKIPPED_BACKOFF',
        });
        continue;
      }

      const authScope = isActorAuthorizedForRecord(record, actor);
      if (!authScope.authorized) {
        await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
          lastError: authScope.reason || 'Cashier or store mismatch.',
          lastErrorKind: 'validation',
          requiresCashierSwitch: Boolean(authScope.requiresCashierSwitch),
        });
        manualReviewCount += 1;
        results.push({
          localId: record.localId,
          idempotencyKey: record.idempotencyKey,
          outcome: 'SKIPPED_ACTOR_MISMATCH',
          error: authScope.reason,
        });
        continue;
      }

      // Transition to SYNCING before touching the network
      const attemptNo = (record.retryMetadata.attemptCount || 0) + 1;
      const attemptAt = new Date(nowMs).toISOString();
      await transitionTransaction(record.localId, 'SYNCING', {
        retryMetadata: {
          ...record.retryMetadata,
          attemptCount: attemptNo,
          lastAttemptAt: attemptAt,
        },
        requiresCashierSwitch: false,
      });

      let lookupConfirmedNotFound = false;

      try {
        // Step A: If previous attempt had an uncertain timeout/network failure, query by idempotencyKey FIRST
        if (record.retryMetadata.lastTimeoutUncertain) {
          const lookup = await lookupOrderStatus(record.idempotencyKey);

          if (!lookup.success) {
            await handleRecordFailure({
              record,
              attemptNo,
              attemptAt,
              errMsg:
                lookup.error ||
                'Failed to verify existing server order status before retry.',
              isThrown: false,
              preservePriorUncertainty: true,
            });
            continue;
          }

          if (lookup.found) {
            const data = lookup.data || {};
            const resolvedOrderStatus =
              lookup.status ??
              (typeof data.status === 'string' ? data.status : undefined);
            const resolvedReviewStatus =
              lookup.reviewStatus ??
              (data.review_status === 'PENDING_REVIEW' ||
              data.review_status === 'APPROVED' ||
              data.review_status === 'REJECTED'
                ? data.review_status
                : undefined);

            if (lookup.location === 'orders') {
              if (resolvedOrderStatus === 'COMPLETED') {
                const serverToken =
                  typeof data.token_terminal === 'string' &&
                  typeof data.token_seq === 'number'
                    ? `${data.token_terminal}-${String(data.token_seq).padStart(3, '0')}`
                    : record.serverToken || record.localToken;
                const syncedIso =
                  typeof data.server_received_at === 'string'
                    ? data.server_received_at
                    : attemptAt;
                await transitionTransaction(record.localId, 'SERVER_CONFIRMED', {
                  serverOrderId: record.idempotencyKey,
                  serverToken,
                  serverBusinessDate:
                    typeof data.business_date === 'string'
                      ? data.business_date
                      : record.businessDate,
                  serverReceivedAt: syncedIso,
                  lastError: null,
                  lastErrorKind: null,
                  requiresAuth: false,
                  retryMetadata: {
                    ...record.retryMetadata,
                    attemptCount: attemptNo,
                    lastAttemptAt: attemptAt,
                    nextRetryAt: null,
                    lastTimeoutUncertain: false,
                  },
                });
                await transitionTransaction(record.localId, 'COMPLETED', {
                  serverOrderId: record.idempotencyKey,
                });
                lastSuccessfulSyncAt = syncedIso;
                await recordLastSyncAt(syncedIso);
                syncedCount += 1;
                emitBroadcast({
                  type: 'SYNC_STATE_UPDATED',
                  orderId: record.localId,
                  state: 'COMPLETED',
                  tabId: currentTabId,
                  timestamp: syncedIso,
                });
                results.push({
                  localId: record.localId,
                  idempotencyKey: record.idempotencyKey,
                  outcome: 'COMPLETED',
                  serverOrderId: record.idempotencyKey,
                });
                continue;
              }

              const nonCompletedReason = `Server order already exists with non-completed status (${resolvedOrderStatus || 'UNKNOWN'}).`;
              const nonCompletedRetryMeta = {
                ...record.retryMetadata,
                attemptCount: attemptNo,
                lastAttemptAt: attemptAt,
                nextRetryAt: null,
                lastTimeoutUncertain: false,
              };
              await transitionTransaction(record.localId, 'SERVER_REJECTED', {
                lastError: nonCompletedReason,
                lastErrorKind: 'rejected',
                requiresAuth: false,
                retryMetadata: nonCompletedRetryMeta,
              });
              await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
                lastError: nonCompletedReason,
                lastErrorKind: 'rejected',
                requiresAuth: false,
                retryMetadata: nonCompletedRetryMeta,
              });
              manualReviewCount += 1;
              results.push({
                localId: record.localId,
                idempotencyKey: record.idempotencyKey,
                outcome: 'MANUAL_REVIEW',
                error: nonCompletedReason,
                serverOrderId: record.idempotencyKey,
              });
              continue;
            }

            if (lookup.location === 'delayed_offline_orders') {
              if (resolvedReviewStatus === 'APPROVED') {
                const serverToken =
                  typeof data.token_terminal === 'string' &&
                  typeof data.token_seq === 'number'
                    ? `${data.token_terminal}-${String(data.token_seq).padStart(3, '0')}`
                    : record.serverToken || record.localToken;
                const syncedIso =
                  typeof data.reviewed_at === 'string'
                    ? data.reviewed_at
                    : typeof data.server_received_at === 'string'
                      ? data.server_received_at
                      : attemptAt;
                await transitionTransaction(record.localId, 'SERVER_CONFIRMED', {
                  serverOrderId: record.idempotencyKey,
                  serverToken,
                  serverBusinessDate:
                    typeof data.business_date === 'string'
                      ? data.business_date
                      : record.businessDate,
                  serverReceivedAt: syncedIso,
                  serverReviewStatus: 'APPROVED',
                  lastError: null,
                  lastErrorKind: null,
                  requiresAuth: false,
                  retryMetadata: {
                    ...record.retryMetadata,
                    attemptCount: attemptNo,
                    lastAttemptAt: attemptAt,
                    nextRetryAt: null,
                    lastTimeoutUncertain: false,
                  },
                });
                await transitionTransaction(record.localId, 'COMPLETED', {
                  serverOrderId: record.idempotencyKey,
                  serverReviewStatus: 'APPROVED',
                });
                lastSuccessfulSyncAt = syncedIso;
                await recordLastSyncAt(syncedIso);
                syncedCount += 1;
                emitBroadcast({
                  type: 'SYNC_STATE_UPDATED',
                  orderId: record.localId,
                  state: 'COMPLETED',
                  tabId: currentTabId,
                  timestamp: syncedIso,
                });
                results.push({
                  localId: record.localId,
                  idempotencyKey: record.idempotencyKey,
                  outcome: 'COMPLETED',
                  serverOrderId: record.idempotencyKey,
                });
                continue;
              }

              if (
                resolvedReviewStatus === 'REJECTED' ||
                resolvedOrderStatus === 'REJECTED'
              ) {
                const reason =
                  lookup.rejectionReason ||
                  (typeof data.rejection_reason === 'string'
                    ? data.rejection_reason
                    : null) ||
                  'Rejected by owner during delayed offline order review.';
                const rejectedRetryMeta = {
                  ...record.retryMetadata,
                  attemptCount: attemptNo,
                  lastAttemptAt: attemptAt,
                  nextRetryAt: null,
                  lastTimeoutUncertain: false,
                };
                await transitionTransaction(record.localId, 'SERVER_REJECTED', {
                  serverReviewStatus: 'REJECTED',
                  lastError: `Owner Rejected: ${reason}`,
                  lastErrorKind: 'rejected',
                  requiresAuth: false,
                  retryMetadata: rejectedRetryMeta,
                });
                await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
                  serverReviewStatus: 'REJECTED',
                  lastError: `Owner Rejected: ${reason}`,
                  lastErrorKind: 'rejected',
                  requiresAuth: false,
                  retryMetadata: rejectedRetryMeta,
                });
                manualReviewCount += 1;
                results.push({
                  localId: record.localId,
                  idempotencyKey: record.idempotencyKey,
                  outcome: 'MANUAL_REVIEW',
                  error: reason,
                });
                continue;
              }

              const recvAt =
                typeof data.server_received_at === 'string'
                  ? data.server_received_at
                  : attemptAt;
              await transitionTransaction(record.localId, 'PENDING_OWNER_REVIEW', {
                serverReviewStatus: 'PENDING_REVIEW',
                serverReceivedAt: recvAt,
                serverBusinessDate:
                  typeof data.business_date === 'string'
                    ? data.business_date
                    : record.businessDate,
                lastError:
                  'Awaiting Owner Review: Offline order queued for explicit Owner confirmation.',
                lastErrorKind: 'delayed_review',
                requiresAuth: false,
                retryMetadata: {
                  ...record.retryMetadata,
                  attemptCount: attemptNo,
                  lastAttemptAt: attemptAt,
                  nextRetryAt: null,
                  lastTimeoutUncertain: false,
                },
              });
              lastSuccessfulSyncAt = recvAt;
              await recordLastSyncAt(recvAt);
              pendingOwnerReviewCount += 1;
              emitBroadcast({
                type: 'SYNC_STATE_UPDATED',
                orderId: record.localId,
                state: 'PENDING_OWNER_REVIEW',
                tabId: currentTabId,
                timestamp: recvAt,
              });
              results.push({
                localId: record.localId,
                idempotencyKey: record.idempotencyKey,
                outcome: 'PENDING_OWNER_REVIEW',
                serverOrderId: record.idempotencyKey,
              });
              continue;
            }

            // Found on server with an unrecognized location: never fall through to catalog/submission
            const unknownFoundMsg =
              'Server confirmed an existing order with an unrecognized location/status; requires manual review.';
            await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
              lastError: unknownFoundMsg,
              lastErrorKind: 'unknown',
              requiresAuth: false,
              retryMetadata: {
                ...record.retryMetadata,
                attemptCount: attemptNo,
                lastAttemptAt: attemptAt,
                nextRetryAt: null,
                lastTimeoutUncertain: true,
              },
            });
            manualReviewCount += 1;
            results.push({
              localId: record.localId,
              idempotencyKey: record.idempotencyKey,
              outcome: 'MANUAL_REVIEW',
              error: unknownFoundMsg,
              serverOrderId: record.idempotencyKey,
            });
            continue;
          }

          // Lookup succeeded and confirmed no matching server order exists yet
          lookupConfirmedNotFound = true;
        }

        // Step B: Catalog pre-check if live catalog is loaded (only reached when no server commit exists)
        let preparedOrder = offlineRecordToPosOrder(record);
        if (catalogIsAuthoritative && catalogItems.length > 0) {
          const analysis = analyzeCartCatalogReconciliation(preparedOrder, catalogItems);
          if (analysis.unresolvedItems.length > 0) {
            const msg = analysis.unresolvedItems.map((u) => u.reason).join(' ');
            const catalogRetryMeta = {
              ...record.retryMetadata,
              attemptCount: attemptNo,
              lastAttemptAt: attemptAt,
              nextRetryAt: null,
              lastTimeoutUncertain: false,
            };
            await transitionTransaction(record.localId, 'SERVER_REJECTED', {
              lastError: msg,
              lastErrorKind: 'validation',
              requiresAuth: false,
              retryMetadata: catalogRetryMeta,
            });
            await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
              lastError: msg,
              lastErrorKind: 'validation',
              requiresAuth: false,
              retryMetadata: catalogRetryMeta,
            });
            manualReviewCount += 1;
            results.push({
              localId: record.localId,
              idempotencyKey: record.idempotencyKey,
              outcome: 'MANUAL_REVIEW',
              error: msg,
            });
            continue;
          }
          if (analysis.hasPriceChanges) {
            const diffSummary = analysis.priceChanges
              .map(
                (c) =>
                  `"${c.productName}" (${formatPaise(c.previousUnitPricePaise)} → ${formatPaise(c.currentUnitPricePaise)})`
              )
              .join(', ');
            const msg = `Price changed after payment for ${diffSummary}. Cannot silently alter paid order total.`;
            const catalogRetryMeta = {
              ...record.retryMetadata,
              attemptCount: attemptNo,
              lastAttemptAt: attemptAt,
              nextRetryAt: null,
              lastTimeoutUncertain: false,
            };
            await transitionTransaction(record.localId, 'SERVER_REJECTED', {
              lastError: msg,
              lastErrorKind: 'validation',
              requiresAuth: false,
              retryMetadata: catalogRetryMeta,
            });
            await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
              lastError: msg,
              lastErrorKind: 'validation',
              requiresAuth: false,
              retryMetadata: catalogRetryMeta,
            });
            manualReviewCount += 1;
            results.push({
              localId: record.localId,
              idempotencyKey: record.idempotencyKey,
              outcome: 'MANUAL_REVIEW',
              error: msg,
            });
            continue;
          }
          if (analysis.changed) {
            const totals = recalculateOrderTotals(
              analysis.reconciledItems,
              preparedOrder.discount,
              preparedOrder.taxConfig
            );
            preparedOrder = {
              ...preparedOrder,
              items: analysis.reconciledItems,
              ...totals,
            };
          }
        }

        // Step C: Submit idempotent OFFLINE_SYNC request with original order ID & attributions
        const splitPaymentsArg =
          record.paymentBreakdown.length > 1
            ? record.paymentBreakdown.map((p) => ({
                method: p.method,
                amountPaise: p.amountPaise,
                upiUtr: p.upiUtr,
              }))
            : undefined;
        const res = await submitOfflineOrder(
          preparedOrder,
          record.paymentMethod,
          record.tenderedPaise,
          record.changePaise,
          splitPaymentsArg,
          {
            ...(record.terminalId ? { terminalId: record.terminalId } : {}),
            ...(record.billingSessionId
              ? { billingSessionId: record.billingSessionId }
              : {}),
            ...(record.cashierRef.staffMemberId
              ? { staffMemberId: record.cashierRef.staffMemberId }
              : {}),
            ...(preparedOrder.upiUtr ? { upiUtr: preparedOrder.upiUtr } : {}),
          }
        );

        if (res.success) {
          const isApprovedDelayed =
            res.reviewStatus === 'APPROVED' ||
            res.data?.review_status === 'APPROVED';
          const isDelayed =
            !isApprovedDelayed &&
            (Boolean(res.delayedReview) ||
              res.data?.delayed_review === true ||
              res.data?.status === 'PENDING_OWNER_REVIEW' ||
              res.data?.review_status === 'PENDING_REVIEW' ||
              res.data?.review_status === 'REJECTED');

          if (isDelayed) {
            if (
              res.reviewStatus === 'REJECTED' ||
              res.data?.review_status === 'REJECTED'
            ) {
              const reason =
                res.rejectionReason ||
                res.data?.rejection_reason ||
                'Rejected by owner during delayed offline order review.';
              const rejectedRetryMeta = {
                ...record.retryMetadata,
                attemptCount: attemptNo,
                lastAttemptAt: attemptAt,
                nextRetryAt: null,
                lastTimeoutUncertain: false,
              };
              await transitionTransaction(record.localId, 'SERVER_REJECTED', {
                serverReviewStatus: 'REJECTED',
                lastError: `Owner Rejected: ${reason}`,
                lastErrorKind: 'rejected',
                requiresAuth: false,
                retryMetadata: rejectedRetryMeta,
              });
              await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
                serverReviewStatus: 'REJECTED',
                lastError: `Owner Rejected: ${reason}`,
                lastErrorKind: 'rejected',
                requiresAuth: false,
                retryMetadata: rejectedRetryMeta,
              });
              manualReviewCount += 1;
              results.push({
                localId: record.localId,
                idempotencyKey: record.idempotencyKey,
                outcome: 'MANUAL_REVIEW',
                error: reason,
              });
            } else {
              const recvAt =
                typeof res.data?.server_received_at === 'string'
                  ? res.data.server_received_at
                  : attemptAt;
              await transitionTransaction(record.localId, 'PENDING_OWNER_REVIEW', {
                serverReviewStatus: 'PENDING_REVIEW',
                serverReceivedAt: recvAt,
                serverBusinessDate:
                  typeof res.data?.business_date === 'string'
                    ? res.data.business_date
                    : record.businessDate,
                lastError:
                  'Awaiting Owner Review: Offline order queued for explicit Owner confirmation.',
                lastErrorKind: 'delayed_review',
                requiresAuth: false,
                retryMetadata: {
                  ...record.retryMetadata,
                  attemptCount: attemptNo,
                  lastAttemptAt: attemptAt,
                  nextRetryAt: null,
                  lastTimeoutUncertain: false,
                },
              });
              lastSuccessfulSyncAt = recvAt;
              await recordLastSyncAt(recvAt);
              pendingOwnerReviewCount += 1;
              emitBroadcast({
                type: 'SYNC_STATE_UPDATED',
                orderId: record.localId,
                state: 'PENDING_OWNER_REVIEW',
                tabId: currentTabId,
                timestamp: recvAt,
              });
              results.push({
                localId: record.localId,
                idempotencyKey: record.idempotencyKey,
                outcome: 'PENDING_OWNER_REVIEW',
                serverOrderId: record.idempotencyKey,
              });
            }
            continue;
          }

          // Confirmed COMPLETED on server (including already-approved delayed orders)
          const serverToken =
            res.data?.token_terminal && res.data?.token_seq
              ? `${res.data.token_terminal}-${String(res.data.token_seq).padStart(3, '0')}`
              : record.serverToken || record.localToken;
          const syncedAt =
            typeof res.data?.server_received_at === 'string'
              ? res.data.server_received_at
              : attemptAt;

          await transitionTransaction(record.localId, 'SERVER_CONFIRMED', {
            serverOrderId: res.orderId || record.idempotencyKey,
            serverToken,
            serverBusinessDate:
              typeof res.data?.business_date === 'string'
                ? res.data.business_date
                : record.businessDate,
            serverReceivedAt: syncedAt,
            ...(isApprovedDelayed ? { serverReviewStatus: 'APPROVED' as const } : {}),
            lastError: null,
            lastErrorKind: null,
            requiresAuth: false,
            retryMetadata: {
              ...record.retryMetadata,
              attemptCount: attemptNo,
              lastAttemptAt: attemptAt,
              nextRetryAt: null,
              lastTimeoutUncertain: false,
            },
          });
          await transitionTransaction(record.localId, 'COMPLETED', {
            serverOrderId: res.orderId || record.idempotencyKey,
            ...(isApprovedDelayed ? { serverReviewStatus: 'APPROVED' as const } : {}),
          });
          lastSuccessfulSyncAt = syncedAt;
          await recordLastSyncAt(syncedAt);
          syncedCount += 1;
          emitBroadcast({
            type: 'SYNC_STATE_UPDATED',
            orderId: record.localId,
            state: 'COMPLETED',
            tabId: currentTabId,
            timestamp: syncedAt,
          });
          results.push({
            localId: record.localId,
            idempotencyKey: record.idempotencyKey,
            outcome: 'COMPLETED',
            serverOrderId: res.orderId || record.idempotencyKey,
          });
          continue;
        }

        // Handle structured server error via unified retry/rejection policy
        await handleRecordFailure({
          record,
          attemptNo,
          attemptAt,
          errMsg: res.error || 'Failed to push offline order to database.',
          isThrown: false,
          preservePriorUncertainty: false,
        });
      } catch (err: unknown) {
        const errMsg =
          err instanceof Error ? err.message : 'Unexpected sync transport error.';
        await handleRecordFailure({
          record,
          attemptNo,
          attemptAt,
          errMsg,
          isThrown: true,
          preservePriorUncertainty:
            Boolean(record.retryMetadata.lastTimeoutUncertain) &&
            !lookupConfirmedNotFound,
        });
      }
    }

    if (candidates.length > 0) {
      emitBroadcast({
        type: 'SYNC_BATCH_COMPLETED',
        tabId: currentTabId,
        timestamp: new Date().toISOString(),
      });
    }

    return {
      executed: true,
      lockAcquired: true,
      totalEligible: candidates.length,
      syncedCount,
      pendingOwnerReviewCount,
      retryableFailureCount,
      manualReviewCount,
      authExpired,
      lastSuccessfulSyncAt,
      results,
    };
  });

  if (!lockResult.acquired || !lockResult.value) {
    return {
      executed: false,
      lockAcquired: false,
      totalEligible: 0,
      syncedCount: 0,
      pendingOwnerReviewCount: 0,
      retryableFailureCount: 0,
      manualReviewCount: 0,
      authExpired: false,
      lastSuccessfulSyncAt: null,
      results: [],
    };
  }

  return lockResult.value;
}
