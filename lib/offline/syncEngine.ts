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
import type { ActionErrorCode, SplitPaymentTenderInput } from '@/app/actions/orders';
import {
  classifySyncError,
  lookupOrderSyncStatus,
  recoverManualReviewOrderInDatabase,
  syncOfflineOrderToDatabase,
  type LookupOrderSyncStatusResult,
  type PushOrderResult,
} from '@/lib/supabase/orders';
import {
  clearStaleAuthRequirementsInIndexedDB,
  getAllOfflineTransactionRecords,
  mergeManualReviewAuditEntries,
  offlineRecordToPosOrder,
  recoverInterruptedSyncingTransactions,
  saveSyncMetadata,
  transitionOfflineTransactionRecord,
  type ManualReviewAuditEntry,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import {
  classifyManualReviewRecoveryEligibility,
  isAutoSyncEligibleState,
  isStaleAuthRequirementEligibleForClearing,
  type ManualReviewRecoveryReasonCode,
  type TransactionLifecycleState,
} from '@/lib/offline/stateMachine';

export const SYNC_LEASE_STORAGE_KEY = 'everytime_pos_sync_lease_v1';
export const SYNC_BROADCAST_CHANNEL = 'everytime_pos_sync_channel';
export const LAST_SUCCESSFUL_SYNC_METADATA_KEY = 'last_successful_sync_at';

export const BASE_BACKOFF_MS = 2_000;
export const MAX_BACKOFF_MS = 120_000;
export const MAX_AUTO_RETRY_ATTEMPTS = 10;
const DEFAULT_LEASE_TTL_MS = 30_000;

/**
 * Bounded retry budget for the post-relogin stale-auth clear while the shared
 * sync lock is busy. The clear must never skip silently and must never run
 * concurrently with an in-flight sync batch.
 */
export const STALE_AUTH_CLEAR_LOCK_ATTEMPTS = 3;
const STALE_AUTH_CLEAR_LOCK_WAIT_MS = 5_000;

/**
 * Shared authentication-failure guard for EVERY synchronization entry point
 * (background, manual, forced, order-specific/batch). A record that recorded an
 * authentication failure must never be submitted again until the explicit
 * stale-auth clear runs after a server-verified Staff relogin.
 */
export function isAuthRequirementBlocked(record: {
  requiresAuth?: boolean | null;
  lastErrorKind?: OrderSyncErrorKind | null;
}): boolean {
  return Boolean(record.requiresAuth) || record.lastErrorKind === 'auth_expired';
}

export const AUTH_REQUIRED_SYNC_BLOCKED_REASON =
  'Authentication required: this offline order stays locked until the original Staff member signs in again and the stale authentication requirement is cleared.';

export interface SyncActorContext {
  storeId: string | null;
  authType: 'supabase' | 'staff_pin' | null;
  staffMemberId: string | null;
  actorId?: string | null;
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
  recoverManualReviewOrder?: typeof recoverManualReviewOrderInDatabase;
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
let inTabSyncLockActive = false;
const inTabLockReleaseWaiters = new Set<() => void>();

function notifyInTabSyncLockReleased(): void {
  for (const resolve of inTabLockReleaseWaiters) {
    resolve();
  }
  inTabLockReleaseWaiters.clear();
}

function waitForInTabSyncLockRelease(): Promise<void> {
  return new Promise((resolve) => {
    inTabLockReleaseWaiters.add(resolve);
  });
}

async function waitForInTabSyncLockReleaseBounded(waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      waitForInTabSyncLockRelease(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Bounded retry for lock-guarded maintenance work. When this tab's own sync
 * batch holds the single-flight lock, wait for its release instead of skipping.
 * Cross-tab contention is never polled; the caller retries on the next trigger.
 */
async function runWithBoundedLockRetry<T>(
  lockRunner: <U>(fn: () => Promise<U>) => Promise<{ acquired: boolean; value?: U }>,
  task: () => Promise<T>,
  options: { maxAttempts: number; waitMs: number }
): Promise<{ acquired: boolean; value?: T }> {
  let result = await lockRunner(task);
  for (let attempt = 1; attempt < options.maxAttempts && !result.acquired; attempt += 1) {
    if (!inTabSyncLockActive) break;
    await waitForInTabSyncLockReleaseBounded(options.waitMs);
    result = await lockRunner(task);
  }
  return result;
}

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
 * Acquires an exclusive single-flight (in-tab) and multi-tab sync lock using
 * Web Locks API when available, falling back to a localStorage TTL lease lock.
 */
export async function withMultiTabSyncLock<T>(
  fn: () => Promise<T>
): Promise<{ acquired: boolean; value?: T }> {
  if (inTabSyncLockActive) {
    return { acquired: false };
  }
  inTabSyncLockActive = true;
  try {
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
  } finally {
    inTabSyncLockActive = false;
    notifyInTabSyncLockReleased();
  }
}

function authorizeManualReviewRecovery(
  record: OfflineTransactionRecord,
  actor?: SyncActorContext
): {
  authorized: boolean;
  reason?: string;
  reasonCode?: ManualReviewRecoveryReasonCode;
  ineligible?: boolean;
} {
  const eligibility = classifyManualReviewRecoveryEligibility({
    state: record.state,
    lastError: record.lastError,
    lastErrorKind: record.lastErrorKind,
    requiresCashierSwitch: record.requiresCashierSwitch ?? false,
    serverReviewStatus: record.serverReviewStatus,
  });

  if (!eligibility.eligible) {
    return {
      authorized: false,
      ineligible: true,
      reason:
        eligibility.rejectionReason ||
        'Order is not eligible for manual-review recovery.',
    };
  }

  if (!actor || !actor.authType || !actor.role) {
    return {
      authorized: false,
      reason:
        'Authentication required: sign in as the original cashier or Store Owner to recover this order.',
    };
  }

  if (!actor.storeId) {
    return {
      authorized: false,
      reason: 'Unauthorized: Store assignment missing for recovery actor.',
    };
  }

  if (record.storeId && actor.storeId !== record.storeId) {
    return {
      authorized: false,
      reason:
        'Transaction belongs to a different store and cannot be recovered from this account.',
    };
  }

  if (actor.authType === 'supabase' && actor.role === 'owner') {
    return { authorized: true, reasonCode: eligibility.reasonCode };
  }

  if (actor.authType === 'staff_pin') {
    if (!actor.staffMemberId || !record.cashierRef.staffMemberId) {
      return {
        authorized: false,
        reason:
          'Original cashier ownership could not be established. Authorized Store Owner recovery is required.',
      };
    }
    if (actor.staffMemberId !== record.cashierRef.staffMemberId) {
      const cashierName = record.cashierRef.staffMemberName || 'original cashier';
      return {
        authorized: false,
        reason: `Pending offline order ${record.localToken} was created by ${cashierName}. Sign in as ${cashierName} or Store Owner to recover it.`,
      };
    }
    return { authorized: true, reasonCode: eligibility.reasonCode };
  }

  if (actor.authType === 'supabase' && actor.role === 'staff') {
    if (record.cashierRef.cashierId) {
      if (!actor.actorId || actor.actorId !== record.cashierRef.cashierId) {
        return {
          authorized: false,
          reason:
            'Only the original cashier or Store Owner can recover this manual-review order.',
        };
      }
      return { authorized: true, reasonCode: eligibility.reasonCode };
    }
    if (record.cashierRef.staffMemberId && actor.staffMemberId) {
      if (actor.staffMemberId !== record.cashierRef.staffMemberId) {
        return {
          authorized: false,
          reason:
            'Only the original cashier or Store Owner can recover this manual-review order.',
        };
      }
      return { authorized: true, reasonCode: eligibility.reasonCode };
    }
    return {
      authorized: false,
      reason:
        'Original cashier ownership could not be established. Authorized Store Owner recovery is required.',
    };
  }

  return {
    authorized: false,
    reason: 'Unauthorized actor cannot recover manual-review order.',
  };
}

export const MANUAL_REVIEW_AUTHZ_DENIAL_REGEX =
  /manual-review recovery denied|only the original cashier|ownership|different store|another store|cross-store|store assignment missing|not assigned to a store|does not belong to (?:cashier'?s assigned |this |specified )?store|does not match existing (?:completed|delayed) order attribution|active staff or owner profile is required|original billing session|billing session (?:does not exist|not found|belongs to)|cashier attribution|attribution does not match|impersonation|ineligible|cannot be recovered|not eligible for.*recovery|forbidden:/i;

function isManualReviewAuthzDenial(
  errorCode?: ActionErrorCode,
  errorMessage?: string | null
): boolean {
  if (errorCode === 'AUTH_REQUIRED') {
    return false;
  }
  if (
    errorCode === 'AUTHZ_DENIED' ||
    errorCode === 'INELIGIBLE_RECOVERY'
  ) {
    return true;
  }
  return Boolean(
    errorMessage && MANUAL_REVIEW_AUTHZ_DENIAL_REGEX.test(errorMessage)
  );
}

function isActorAuthorizedForRecord(
  record: OfflineTransactionRecord,
  actor?: SyncActorContext
): { authorized: boolean; reason?: string; requiresCashierSwitch?: boolean } {
  const cashierName = record.cashierRef.staffMemberName || 'original cashier';
  const cashierMismatch = {
    authorized: false,
    requiresCashierSwitch: true,
    reason: `Pending offline order ${record.localToken} was created by ${cashierName}. Sign in as ${cashierName} or Store Owner to synchronize it.`,
  };

  // Fail closed: without a verified actor, a resolved store, and a resolvable
  // cashier identity + auth type, this record must never be submitted.
  //
  // Operational consequence for legacy records that lack stored attribution:
  // a record with no auth type, no store, or no cashier/staff identity can
  // never be matched to an account. It stays out of automatic sync and moves to
  // MANUAL_REVIEW with `requiresCashierSwitch`. Sync only resumes after an
  // authorized Staff/Owner session whose attribution matches the record, or via
  // the Owner manual-review recovery path. Nothing is guessed or reassigned, and
  // no financial or attribution data is rewritten to make it eligible.
  if (!actor || !actor.authType || !actor.role) {
    return {
      authorized: false,
      requiresCashierSwitch: true,
      reason:
        'Authentication required: no verified Staff or Owner session is available to synchronize this offline order.',
    };
  }

  if (!actor.storeId || !record.storeId) {
    return {
      authorized: false,
      requiresCashierSwitch: true,
      reason:
        'Store attribution is missing for this transaction or account, so synchronization is blocked.',
    };
  }

  if (actor.storeId !== record.storeId) {
    return {
      authorized: false,
      reason: 'Transaction belongs to a different store and cannot be synced from this account.',
    };
  }

  if (actor.authType === 'supabase' && actor.role === 'owner') {
    return { authorized: true };
  }

  if (actor.authType === 'staff_pin') {
    if (!actor.staffMemberId) return cashierMismatch;
    if (record.cashierRef.authType !== 'staff_pin') return cashierMismatch;
    if (
      !record.cashierRef.staffMemberId ||
      record.cashierRef.staffMemberId !== actor.staffMemberId
    ) {
      return cashierMismatch;
    }
    return { authorized: true };
  }

  if (actor.authType === 'supabase' && actor.role === 'staff') {
    if (record.cashierRef.authType !== 'supabase') return cashierMismatch;
    if (record.cashierRef.cashierId) {
      if (!actor.actorId || actor.actorId !== record.cashierRef.cashierId) {
        return cashierMismatch;
      }
      return { authorized: true };
    }
    if (record.cashierRef.staffMemberId) {
      if (
        !actor.staffMemberId ||
        actor.staffMemberId !== record.cashierRef.staffMemberId
      ) {
        return cashierMismatch;
      }
      return { authorized: true };
    }
    return cashierMismatch;
  }

  return cashierMismatch;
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
  const recoverManualReviewOrder =
    deps.recoverManualReviewOrder ??
    (deps.submitOfflineOrder ? undefined : recoverManualReviewOrderInDatabase);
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
    // Every entry point (background, manual, forced, order-specific) requires a
    // verified actor. An unauthenticated or unverified actor submits nothing and
    // never mutates a stored record.
    if (!actor || !actor.authType || !actor.role) {
      const unauthorizedResults: SyncRunItemResult[] = [];
      if (specificOrderId) {
        const requested = (await loadTransactions()).find(
          (rec) => rec.localId === specificOrderId
        );
        unauthorizedResults.push({
          localId: requested?.localId ?? specificOrderId,
          idempotencyKey: requested?.idempotencyKey ?? specificOrderId,
          outcome: 'SKIPPED_ACTOR_MISMATCH',
          error:
            'Authentication required: no verified Staff or Owner session is available to synchronize this offline order.',
        });
      }
      return {
        executed: true,
        lockAcquired: true,
        totalEligible: 0,
        syncedCount: 0,
        pendingOwnerReviewCount: 0,
        retryableFailureCount: 0,
        manualReviewCount: 0,
        authExpired: false,
        lastSuccessfulSyncAt: null,
        results: unauthorizedResults,
      };
    }

    const allRecords = await loadTransactions();
    const requestedRecord = specificOrderId
      ? allRecords.find((rec) => rec.localId === specificOrderId)
      : undefined;

    // Shared boundary: an order that recorded an authentication failure is never
    // submitted, regardless of how synchronization was triggered.
    if (requestedRecord && isAuthRequirementBlocked(requestedRecord)) {
      return {
        executed: true,
        lockAcquired: true,
        totalEligible: 0,
        syncedCount: 0,
        pendingOwnerReviewCount: 0,
        retryableFailureCount: 0,
        manualReviewCount: 1,
        authExpired: true,
        lastSuccessfulSyncAt: null,
        results: [
          {
            localId: requestedRecord.localId,
            idempotencyKey: requestedRecord.idempotencyKey,
            outcome: 'AUTH_REQUIRED',
            error: AUTH_REQUIRED_SYNC_BLOCKED_REASON,
          },
        ],
      };
    }

    const candidates = allRecords.filter((rec) => {
      if (specificOrderId && rec.localId !== specificOrderId) return false;
      if (isAuthRequirementBlocked(rec)) return false;
      if (specificOrderId && rec.state === 'MANUAL_REVIEW') return true;
      if (!isAutoSyncEligibleState(rec.state)) return false;
      return true;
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
      errorCode?: ActionErrorCode;
      isThrown: boolean;
      preservePriorUncertainty: boolean;
      isManualReviewRecovery?: boolean;
      manualRecoveryReasonCode?: ManualReviewRecoveryReasonCode;
      recoveryAttemptAudit?: ManualReviewAuditEntry[];
    }) => {
      const {
        record: rec,
        attemptNo: currentAttemptNo,
        attemptAt: currentAttemptAt,
        errMsg,
        errorCode,
        isThrown,
        preservePriorUncertainty,
        isManualReviewRecovery = false,
        manualRecoveryReasonCode,
        recoveryAttemptAudit,
      } = failure;

      const isAuthzDenial =
        isManualReviewRecovery && isManualReviewAuthzDenial(errorCode, errMsg);
      const rawKind: OrderSyncErrorKind =
        errorCode === 'AUTH_REQUIRED'
          ? 'auth_expired'
          : errorCode === 'OWNER_REJECTED' || errorCode === 'ORDER_NOT_COMPLETED'
            ? 'rejected'
            : isAuthzDenial
              ? 'validation'
              : classifySyncError(errMsg);
      const effectiveKind: OrderSyncErrorKind =
        isThrown && rawKind === 'unknown' ? 'network' : rawKind;
      const uncertain =
        preservePriorUncertainty ||
        effectiveKind === 'network' ||
        isUncertainTimeoutError(errMsg);

      if (isManualReviewRecovery) {
        const deniedAudit = mergeManualReviewAuditEntries(
          recoveryAttemptAudit || rec.manualReviewAudit,
          [
            {
              timestamp: currentAttemptAt,
              action: 'RECOVERY_DENIED',
              actorRole: actor?.role ?? null,
              actorId: actor?.actorId ?? null,
              staffMemberId: actor?.staffMemberId ?? null,
              reasonCode: manualRecoveryReasonCode ?? null,
              outcome: errMsg,
            },
          ]
        );
        const preservedUncertainty = Boolean(
          uncertain || rec.retryMetadata.lastTimeoutUncertain
        );

        // 1. Authorization or ineligibility denial: stay MANUAL_REVIEW, NEVER authExpired/requiresAuth
        if (isAuthzDenial) {
          const isIneligible =
            errorCode === 'INELIGIBLE_RECOVERY' ||
            /ineligible|cannot be recovered|not eligible for.*recovery/i.test(errMsg);
          const preserveRetryExhaustedMeta =
            !isIneligible && manualRecoveryReasonCode === 'RETRY_LIMIT_EXHAUSTED';

          await transitionTransaction(rec.localId, 'MANUAL_REVIEW', {
            lastError: preserveRetryExhaustedMeta ? rec.lastError : errMsg,
            lastErrorKind: preserveRetryExhaustedMeta
              ? rec.lastErrorKind ?? 'network'
              : 'validation',
            requiresAuth: false,
            requiresCashierSwitch: Boolean(rec.requiresCashierSwitch),
            retryMetadata: {
              ...rec.retryMetadata,
              attemptCount: rec.retryMetadata.attemptCount,
              lastAttemptAt: currentAttemptAt,
              nextRetryAt: null,
              lastTimeoutUncertain: Boolean(
                preservePriorUncertainty || rec.retryMetadata.lastTimeoutUncertain
              ),
            },
            ...(deniedAudit ? { manualReviewAudit: deniedAudit } : {}),
          });
          manualReviewCount += 1;
          results.push({
            localId: rec.localId,
            idempotencyKey: rec.idempotencyKey,
            outcome: isIneligible ? 'MANUAL_REVIEW' : 'SKIPPED_ACTOR_MISMATCH',
            error: errMsg,
          });
          return;
        }

        // 2. Genuine session expiration during manual-review recovery:
        //    flag authExpired + requiresAuth, but keep in MANUAL_REVIEW with nextRetryAt=null
        if (effectiveKind === 'auth_expired') {
          authExpired = true;
          const preserveRetryExhaustedMeta =
            manualRecoveryReasonCode === 'RETRY_LIMIT_EXHAUSTED';
          await transitionTransaction(rec.localId, 'MANUAL_REVIEW', {
            lastError: preserveRetryExhaustedMeta ? rec.lastError : errMsg,
            lastErrorKind: preserveRetryExhaustedMeta
              ? rec.lastErrorKind ?? 'network'
              : 'auth_expired',
            requiresAuth: true,
            requiresCashierSwitch: Boolean(rec.requiresCashierSwitch),
            retryMetadata: {
              ...rec.retryMetadata,
              attemptCount: currentAttemptNo,
              lastAttemptAt: currentAttemptAt,
              nextRetryAt: null,
              lastTimeoutUncertain: preservedUncertainty,
            },
            ...(deniedAudit ? { manualReviewAudit: deniedAudit } : {}),
          });
          manualReviewCount += 1;
          results.push({
            localId: rec.localId,
            idempotencyKey: rec.idempotencyKey,
            outcome: 'AUTH_REQUIRED',
            error: errMsg,
          });
          return;
        }

        // 3. Transient network/timeout/lookup/internal failure during manual-review recovery:
        //    NEVER downgrade to RETRYABLE_FAILURE or schedule automatic background retries.
        if (
          effectiveKind === 'network' ||
          effectiveKind === 'unknown' ||
          errorCode === 'INTERNAL_ERROR'
        ) {
          const maxAttempts =
            rec.retryMetadata.maxAttempts > 0
              ? rec.retryMetadata.maxAttempts
              : MAX_AUTO_RETRY_ATTEMPTS;
          const preservedLastError =
            manualRecoveryReasonCode === 'RETRY_LIMIT_EXHAUSTED' &&
            !/^max automatic retries \(\d+\) reached:/i.test(errMsg)
              ? `Max automatic retries (${maxAttempts}) reached: ${errMsg}`
              : errMsg;

          await transitionTransaction(rec.localId, 'MANUAL_REVIEW', {
            lastError: preservedLastError,
            lastErrorKind:
              manualRecoveryReasonCode === 'RETRY_LIMIT_EXHAUSTED'
                ? 'network'
                : effectiveKind,
            requiresAuth: false,
            requiresCashierSwitch: Boolean(rec.requiresCashierSwitch),
            retryMetadata: {
              ...rec.retryMetadata,
              attemptCount: currentAttemptNo,
              lastAttemptAt: currentAttemptAt,
              nextRetryAt: null,
              lastTimeoutUncertain: preservedUncertainty,
            },
            ...(deniedAudit ? { manualReviewAudit: deniedAudit } : {}),
          });
          manualReviewCount += 1;
          results.push({
            localId: rec.localId,
            idempotencyKey: rec.idempotencyKey,
            outcome: 'MANUAL_REVIEW',
            error: errMsg,
          });
          return;
        }

        // 4. Permanent server rejection or validation failure during manual-review recovery
        const isOwnerRejected =
          errorCode === 'OWNER_REJECTED' ||
          (effectiveKind === 'rejected' && /owner rejected/i.test(errMsg));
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
          requiresCashierSwitch: false,
          ...(isOwnerRejected
            ? { serverReviewStatus: 'REJECTED' as const }
            : {}),
          retryMetadata: rejectionRetryMeta,
          ...(deniedAudit ? { manualReviewAudit: deniedAudit } : {}),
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
        return;
      }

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

      const isManualReviewRecovery =
        Boolean(specificOrderId) &&
        record.localId === specificOrderId &&
        record.state === 'MANUAL_REVIEW';

      let manualRecoveryReasonCode: ManualReviewRecoveryReasonCode | undefined;

      if (isManualReviewRecovery) {
        // Fail closed BEFORE mutating stored record or touching the network
        const recoveryAuth = authorizeManualReviewRecovery(record, actor);
        if (!recoveryAuth.authorized) {
          manualReviewCount += 1;
          results.push({
            localId: record.localId,
            idempotencyKey: record.idempotencyKey,
            outcome: recoveryAuth.ineligible
              ? 'MANUAL_REVIEW'
              : 'SKIPPED_ACTOR_MISMATCH',
            error: recoveryAuth.reason,
          });
          continue;
        }
        manualRecoveryReasonCode = recoveryAuth.reasonCode;
      } else {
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
      }

      // Transition to SYNCING before touching the network
      const attemptNo = (record.retryMetadata.attemptCount || 0) + 1;
      const attemptAt = new Date(nowMs).toISOString();
      const recoveryAttemptAudit: ManualReviewAuditEntry[] | undefined =
        isManualReviewRecovery
          ? mergeManualReviewAuditEntries(record.manualReviewAudit, [
              {
                timestamp: attemptAt,
                action: 'RECOVERY_ATTEMPT',
                actorRole: actor?.role ?? null,
                actorId: actor?.actorId ?? null,
                staffMemberId: actor?.staffMemberId ?? null,
                reasonCode: manualRecoveryReasonCode ?? null,
                previousError: record.lastError,
              },
            ])
          : undefined;
      const buildResolvedAudit = (
        timestamp: string,
        outcome: string
      ): ManualReviewAuditEntry[] | undefined =>
        isManualReviewRecovery
          ? mergeManualReviewAuditEntries(
              recoveryAttemptAudit || record.manualReviewAudit,
              [
                {
                  timestamp,
                  action: 'RECOVERY_RESOLVED',
                  actorRole: actor?.role ?? null,
                  actorId: actor?.actorId ?? null,
                  staffMemberId: actor?.staffMemberId ?? null,
                  reasonCode: manualRecoveryReasonCode ?? null,
                  outcome,
                },
              ]
            )
          : undefined;
      const buildDeniedAudit = (
        timestamp: string,
        outcome: string
      ): ManualReviewAuditEntry[] | undefined =>
        isManualReviewRecovery
          ? mergeManualReviewAuditEntries(
              recoveryAttemptAudit || record.manualReviewAudit,
              [
                {
                  timestamp,
                  action: 'RECOVERY_DENIED',
                  actorRole: actor?.role ?? null,
                  actorId: actor?.actorId ?? null,
                  staffMemberId: actor?.staffMemberId ?? null,
                  reasonCode: manualRecoveryReasonCode ?? null,
                  outcome,
                },
              ]
            )
          : undefined;
      await transitionTransaction(record.localId, 'SYNCING', {
        retryMetadata: {
          ...record.retryMetadata,
          attemptCount: attemptNo,
          lastAttemptAt: attemptAt,
        },
        syncOriginState: isManualReviewRecovery ? 'MANUAL_REVIEW' : 'OUTBOX',
        requiresCashierSwitch: isManualReviewRecovery
          ? Boolean(record.requiresCashierSwitch)
          : false,
        ...(recoveryAttemptAudit
          ? { manualReviewAudit: recoveryAttemptAudit }
          : {}),
      });

      let lookupConfirmedNotFound = false;

      try {
        // Step A: Run pre-flight server lookup when previous attempt had an uncertain timeout/network
        // failure OR whenever recovering a MANUAL_REVIEW transaction (guarantees duplicate prevention).
        if (record.retryMetadata.lastTimeoutUncertain || isManualReviewRecovery) {
          const lookup = await lookupOrderStatus(record.idempotencyKey);

          if (!lookup.success) {
            await handleRecordFailure({
              record,
              attemptNo,
              attemptAt,
              errMsg:
                lookup.error ||
                'Failed to verify existing server order status before retry.',
              errorCode: lookup.errorCode,
              isThrown: false,
              preservePriorUncertainty: true,
              isManualReviewRecovery,
              manualRecoveryReasonCode,
              recoveryAttemptAudit,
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
                const resolvedAudit = buildResolvedAudit(
                  syncedIso,
                  'COMPLETED_VIA_PREFLIGHT_LOOKUP'
                );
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
                  requiresCashierSwitch: false,
                  retryMetadata: {
                    ...record.retryMetadata,
                    attemptCount: attemptNo,
                    lastAttemptAt: attemptAt,
                    nextRetryAt: null,
                    lastTimeoutUncertain: false,
                  },
                  ...(resolvedAudit ? { manualReviewAudit: resolvedAudit } : {}),
                });
                await transitionTransaction(record.localId, 'COMPLETED', {
                  serverOrderId: record.idempotencyKey,
                  requiresCashierSwitch: false,
                  ...(resolvedAudit ? { manualReviewAudit: resolvedAudit } : {}),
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
              const nonCompletedDeniedAudit = buildDeniedAudit(
                attemptAt,
                nonCompletedReason
              );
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
                requiresCashierSwitch: false,
                retryMetadata: nonCompletedRetryMeta,
                ...(nonCompletedDeniedAudit
                  ? { manualReviewAudit: nonCompletedDeniedAudit }
                  : {}),
              });
              await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
                lastError: nonCompletedReason,
                lastErrorKind: 'rejected',
                requiresAuth: false,
                requiresCashierSwitch: false,
                retryMetadata: nonCompletedRetryMeta,
                ...(nonCompletedDeniedAudit
                  ? { manualReviewAudit: nonCompletedDeniedAudit }
                  : {}),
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
                const approvedAudit = buildResolvedAudit(
                  syncedIso,
                  'APPROVED_VIA_PREFLIGHT_LOOKUP'
                );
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
                  requiresCashierSwitch: false,
                  retryMetadata: {
                    ...record.retryMetadata,
                    attemptCount: attemptNo,
                    lastAttemptAt: attemptAt,
                    nextRetryAt: null,
                    lastTimeoutUncertain: false,
                  },
                  ...(approvedAudit ? { manualReviewAudit: approvedAudit } : {}),
                });
                await transitionTransaction(record.localId, 'COMPLETED', {
                  serverOrderId: record.idempotencyKey,
                  serverReviewStatus: 'APPROVED',
                  requiresCashierSwitch: false,
                  ...(approvedAudit ? { manualReviewAudit: approvedAudit } : {}),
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
                const rejectedDeniedAudit = buildDeniedAudit(
                  attemptAt,
                  `Owner Rejected: ${reason}`
                );
                await transitionTransaction(record.localId, 'SERVER_REJECTED', {
                  serverReviewStatus: 'REJECTED',
                  lastError: `Owner Rejected: ${reason}`,
                  lastErrorKind: 'rejected',
                  requiresAuth: false,
                  requiresCashierSwitch: false,
                  retryMetadata: rejectedRetryMeta,
                  ...(rejectedDeniedAudit
                    ? { manualReviewAudit: rejectedDeniedAudit }
                    : {}),
                });
                await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
                  serverReviewStatus: 'REJECTED',
                  lastError: `Owner Rejected: ${reason}`,
                  lastErrorKind: 'rejected',
                  requiresAuth: false,
                  requiresCashierSwitch: false,
                  retryMetadata: rejectedRetryMeta,
                  ...(rejectedDeniedAudit
                    ? { manualReviewAudit: rejectedDeniedAudit }
                    : {}),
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
              const pendingReviewAudit = buildResolvedAudit(
                recvAt,
                'PENDING_OWNER_REVIEW_VIA_PREFLIGHT_LOOKUP'
              );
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
                requiresCashierSwitch: false,
                retryMetadata: {
                  ...record.retryMetadata,
                  attemptCount: attemptNo,
                  lastAttemptAt: attemptAt,
                  nextRetryAt: null,
                  lastTimeoutUncertain: false,
                },
                ...(pendingReviewAudit
                  ? { manualReviewAudit: pendingReviewAudit }
                  : {}),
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
            const unknownDeniedAudit = buildDeniedAudit(
              attemptAt,
              unknownFoundMsg
            );
            await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
              lastError: unknownFoundMsg,
              lastErrorKind: 'unknown',
              requiresAuth: false,
              requiresCashierSwitch: false,
              retryMetadata: {
                ...record.retryMetadata,
                attemptCount: attemptNo,
                lastAttemptAt: attemptAt,
                nextRetryAt: null,
                lastTimeoutUncertain: true,
              },
              ...(unknownDeniedAudit
                ? { manualReviewAudit: unknownDeniedAudit }
                : {}),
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
            const catalogDeniedAudit = buildDeniedAudit(attemptAt, msg);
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
              requiresCashierSwitch: false,
              retryMetadata: catalogRetryMeta,
              ...(catalogDeniedAudit
                ? { manualReviewAudit: catalogDeniedAudit }
                : {}),
            });
            await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
              lastError: msg,
              lastErrorKind: 'validation',
              requiresAuth: false,
              requiresCashierSwitch: false,
              retryMetadata: catalogRetryMeta,
              ...(catalogDeniedAudit
                ? { manualReviewAudit: catalogDeniedAudit }
                : {}),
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
            const catalogDeniedAudit = buildDeniedAudit(attemptAt, msg);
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
              requiresCashierSwitch: false,
              retryMetadata: catalogRetryMeta,
              ...(catalogDeniedAudit
                ? { manualReviewAudit: catalogDeniedAudit }
                : {}),
            });
            await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
              lastError: msg,
              lastErrorKind: 'validation',
              requiresAuth: false,
              requiresCashierSwitch: false,
              retryMetadata: catalogRetryMeta,
              ...(catalogDeniedAudit
                ? { manualReviewAudit: catalogDeniedAudit }
                : {}),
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
          // Never recalculate or alter financial fields during MANUAL_REVIEW recovery
          if (analysis.changed && !isManualReviewRecovery) {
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
        // For MANUAL_REVIEW recovery, route through the server-authorized recovery action.
        const splitPaymentsArg =
          record.paymentBreakdown.length > 1
            ? record.paymentBreakdown.map((p) => ({
                method: p.method,
                amountPaise: p.amountPaise,
                upiUtr: p.upiUtr,
              }))
            : undefined;
        const res =
          isManualReviewRecovery && recoverManualReviewOrder
            ? await recoverManualReviewOrder(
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
                  ...(record.storeId ? { storeId: record.storeId } : {}),
                  ...(record.cashierRef.cashierId
                    ? { cashierId: record.cashierRef.cashierId }
                    : {}),
                  ...(record.cashierRef.staffMemberId
                    ? { staffMemberId: record.cashierRef.staffMemberId }
                    : {}),
                  ...(preparedOrder.upiUtr ? { upiUtr: preparedOrder.upiUtr } : {}),
                  recoveryContext: {
                    lastError: record.lastError,
                    lastErrorKind: record.lastErrorKind,
                    requiresCashierSwitch: Boolean(record.requiresCashierSwitch),
                    serverReviewStatus: record.serverReviewStatus,
                  },
                }
              )
            : await submitOfflineOrder(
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
              const rejectedDeniedAudit = buildDeniedAudit(
                attemptAt,
                `Owner Rejected: ${reason}`
              );
              await transitionTransaction(record.localId, 'SERVER_REJECTED', {
                serverReviewStatus: 'REJECTED',
                lastError: `Owner Rejected: ${reason}`,
                lastErrorKind: 'rejected',
                requiresAuth: false,
                requiresCashierSwitch: false,
                retryMetadata: rejectedRetryMeta,
                ...(rejectedDeniedAudit
                  ? { manualReviewAudit: rejectedDeniedAudit }
                  : {}),
              });
              await transitionTransaction(record.localId, 'MANUAL_REVIEW', {
                serverReviewStatus: 'REJECTED',
                lastError: `Owner Rejected: ${reason}`,
                lastErrorKind: 'rejected',
                requiresAuth: false,
                requiresCashierSwitch: false,
                retryMetadata: rejectedRetryMeta,
                ...(rejectedDeniedAudit
                  ? { manualReviewAudit: rejectedDeniedAudit }
                  : {}),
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
              const resolvedPendingAudit = buildResolvedAudit(
                recvAt,
                'PENDING_OWNER_REVIEW'
              );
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
                requiresCashierSwitch: false,
                retryMetadata: {
                  ...record.retryMetadata,
                  attemptCount: attemptNo,
                  lastAttemptAt: attemptAt,
                  nextRetryAt: null,
                  lastTimeoutUncertain: false,
                },
                ...(resolvedPendingAudit
                  ? { manualReviewAudit: resolvedPendingAudit }
                  : {}),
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

          const resolvedCompletedAudit = buildResolvedAudit(
            syncedAt,
            isApprovedDelayed ? 'APPROVED_DELAYED_ORDER' : 'COMPLETED'
          );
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
            requiresCashierSwitch: false,
            retryMetadata: {
              ...record.retryMetadata,
              attemptCount: attemptNo,
              lastAttemptAt: attemptAt,
              nextRetryAt: null,
              lastTimeoutUncertain: false,
            },
            ...(resolvedCompletedAudit
              ? { manualReviewAudit: resolvedCompletedAudit }
              : {}),
          });
          await transitionTransaction(record.localId, 'COMPLETED', {
            serverOrderId: res.orderId || record.idempotencyKey,
            ...(isApprovedDelayed ? { serverReviewStatus: 'APPROVED' as const } : {}),
            requiresCashierSwitch: false,
            ...(resolvedCompletedAudit
              ? { manualReviewAudit: resolvedCompletedAudit }
              : {}),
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

        // Handle structured server error via unified retry/rejection/manual-review policy
        await handleRecordFailure({
          record,
          attemptNo,
          attemptAt,
          errMsg: res.error || 'Failed to push offline order to database.',
          errorCode: res.errorCode,
          isThrown: false,
          preservePriorUncertainty:
            isManualReviewRecovery && !lookupConfirmedNotFound,
          isManualReviewRecovery,
          manualRecoveryReasonCode,
          recoveryAttemptAudit,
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
            (Boolean(record.retryMetadata.lastTimeoutUncertain) ||
              isManualReviewRecovery) &&
            !lookupConfirmedNotFound,
          isManualReviewRecovery,
          manualRecoveryReasonCode,
          recoveryAttemptAudit,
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

/**
 * Explicit entry point for recovering a single eligible MANUAL_REVIEW transaction.
 * Enforces eligibility, actor/ownership verification, pre-flight lookup, and
 * single-flight locking without touching any other outbox items.
 */
export async function recoverManualReviewTransaction(params: {
  orderId: string;
  actor?: SyncActorContext;
  catalogItems?: MenuItem[];
  catalogIsAuthoritative?: boolean;
  nowMs?: number;
  deps?: SyncEngineDependencies;
}): Promise<SyncBatchResult> {
  return runOfflineSyncBatch({
    actor: params.actor,
    catalogItems: params.catalogItems,
    catalogIsAuthoritative: params.catalogIsAuthoritative,
    specificOrderId: params.orderId,
    force: true,
    nowMs: params.nowMs,
    deps: params.deps,
  });
}

export interface ClearStaleAuthRequirementsResult {
  executed: boolean;
  lockAcquired: boolean;
  /** True when the durable IndexedDB clear failed; callers must not clear mirrors. */
  failed: boolean;
  error?: string;
  clearedIds: string[];
  skippedIds: string[];
  updatedRecords: OfflineTransactionRecord[];
}

/**
 * Clears stale authentication requirements (`requiresAuth` / `auth_expired`) for
 * eligible outbox transactions belonging to a server-verified Staff actor after
 * a successful relogin.
 *
 * Security & lifecycle guarantees:
 * - Strictly fail-closed unless `serverVerified === true` AND `actor` represents
 *   an authenticated Staff identity (`role === 'staff'`) with verified `storeId`
 *   and cashier identifier (`staffMemberId` for `staff_pin`; `actorId` or
 *   `staffMemberId` for `supabase`).
 * - Coordinates via the multi-tab sync lock so clearing never races with an
 *   in-flight sync batch.
 * - Recovers interrupted `SYNCING` records first (preserving Task 1.2's
 *   `syncOriginState` so interrupted manual-review recoveries always return to
 *   `MANUAL_REVIEW` and are never downgraded to `PENDING_SYNC`).
 * - Never touches `MANUAL_REVIEW` records, other Staff members' records, or
 *   records from another store.
 */
export async function clearStaleAuthRequirementsAfterStaffRelogin(params: {
  actor: SyncActorContext | null | undefined;
  serverVerified: boolean;
  deps?: Pick<
    SyncEngineDependencies,
    'loadTransactions' | 'transitionTransaction' | 'acquireLock' | 'broadcastUpdate'
  >;
}): Promise<ClearStaleAuthRequirementsResult> {
  const emptyUnexecuted: ClearStaleAuthRequirementsResult = {
    executed: false,
    lockAcquired: false,
    failed: false,
    clearedIds: [],
    skippedIds: [],
    updatedRecords: [],
  };

  const { actor, serverVerified, deps = {} } = params;
  if (serverVerified !== true) {
    return emptyUnexecuted;
  }
  if (!actor || actor.role !== 'staff' || !actor.authType || !actor.storeId) {
    return emptyUnexecuted;
  }
  if (actor.authType === 'staff_pin' && !actor.staffMemberId) {
    return emptyUnexecuted;
  }
  if (actor.authType === 'supabase' && !actor.actorId && !actor.staffMemberId) {
    return emptyUnexecuted;
  }

  const emitBroadcast =
    deps.broadcastUpdate ??
    ((ev) => broadcastSyncEvent({ type: ev.type, orderId: ev.orderId, state: ev.state }));

  const lockTask = async (): Promise<ClearStaleAuthRequirementsResult> => {
    const useCustomDeps = Boolean(deps.loadTransactions && deps.transitionTransaction);
    let clearedIds: string[] = [];
    let skippedIds: string[] = [];
    let updatedRecords: OfflineTransactionRecord[] = [];

    if (useCustomDeps) {
      const allRecords = await deps.loadTransactions!();
      for (const rec of allRecords) {
        const hasStaleAuth =
          Boolean(rec.requiresAuth) || rec.lastErrorKind === 'auth_expired';
        if (!hasStaleAuth) {
          continue;
        }
        if (!isStaleAuthRequirementEligibleForClearing(rec, actor)) {
          skippedIds.push(rec.localId);
          continue;
        }
        const updated = await deps.transitionTransaction!(rec.localId, 'PENDING_SYNC', {
          requiresAuth: false,
          lastError: null,
          lastErrorKind: null,
          syncOriginState: null,
          retryMetadata: {
            ...rec.retryMetadata,
            nextRetryAt: null,
          },
        });
        if (!updated) {
          // The transition did not persist (for example a stale state guard or a
          // rejected write). The record still carries its auth requirement, so it
          // must not be reported as cleared anywhere downstream.
          skippedIds.push(rec.localId);
          continue;
        }
        clearedIds.push(rec.localId);
        updatedRecords.push(updated);
      }
    } else {
      // Recover interrupted SYNCING transactions first so Task 1.2's durable
      // syncOriginState protections keep interrupted MANUAL_REVIEW recoveries in MANUAL_REVIEW.
      await recoverInterruptedSyncingTransactions();
      const res = await clearStaleAuthRequirementsInIndexedDB(actor, {
        serverVerified: true,
      });
      if (!res.ok) {
        // Fail closed: nothing changed durably, so callers must keep the
        // localStorage mirror and the auth banner untouched.
        return {
          executed: true,
          lockAcquired: true,
          failed: true,
          error:
            res.error ||
            'Failed to clear stale authentication requirements in offline storage.',
          clearedIds: [],
          skippedIds: [],
          updatedRecords: [],
        };
      }
      if (res.data) {
        clearedIds = res.data.clearedIds;
        skippedIds = res.data.skippedIds;
        updatedRecords = res.data.updatedRecords;
      }
    }

    if (clearedIds.length > 0) {
      const nowIso = new Date().toISOString();
      for (const orderId of clearedIds) {
        emitBroadcast({
          type: 'SYNC_STATE_UPDATED',
          orderId,
          state: 'PENDING_SYNC',
          tabId: currentTabId,
          timestamp: nowIso,
        });
      }
    }

    return {
      executed: true,
      lockAcquired: true,
      failed: false,
      clearedIds,
      skippedIds,
      updatedRecords,
    };
  };

  const lockResult = deps.acquireLock
    ? await deps.acquireLock(lockTask)
    : await runWithBoundedLockRetry(withMultiTabSyncLock, lockTask, {
        maxAttempts: STALE_AUTH_CLEAR_LOCK_ATTEMPTS,
        waitMs: STALE_AUTH_CLEAR_LOCK_WAIT_MS,
      });

  if (!lockResult.acquired || !lockResult.value) {
    return emptyUnexecuted;
  }

  return lockResult.value;
}
