/**
 * Everytime Creamery — Offline Transaction State Machine
 * Phase 3: Durable Transactions & Synchronization Lifecycle
 *
 * Enforces explicit, validated state transitions across the full lifecycle
 * of a counter transaction, reconciling local persistence with the authoritative
 * PostgreSQL order and delayed-offline-review lifecycle.
 */

import type { OrderSyncErrorKind, OrderSyncStatus, PosOrder } from '@/lib/pos/order';

export type TransactionLifecycleState =
  | 'DRAFT'
  | 'LOCAL_PERSISTED'
  | 'PENDING_SYNC'
  | 'SYNCING'
  | 'RETRYABLE_FAILURE'
  | 'SERVER_CONFIRMED'
  | 'PENDING_OWNER_REVIEW'
  | 'COMPLETED'
  | 'SERVER_REJECTED'
  | 'MANUAL_REVIEW';

export type PaymentConfirmationStatus =
  | 'UNCONFIRMED_LOCAL'
  | 'AWAITING_OWNER_REVIEW'
  | 'SERVER_CONFIRMED'
  | 'REJECTED';

export const VALID_TRANSACTION_LIFECYCLE_STATES: ReadonlySet<TransactionLifecycleState> =
  new Set<TransactionLifecycleState>([
    'DRAFT',
    'LOCAL_PERSISTED',
    'PENDING_SYNC',
    'SYNCING',
    'RETRYABLE_FAILURE',
    'SERVER_CONFIRMED',
    'PENDING_OWNER_REVIEW',
    'COMPLETED',
    'SERVER_REJECTED',
    'MANUAL_REVIEW',
  ]);

export function isValidTransactionLifecycleState(
  value: unknown
): value is TransactionLifecycleState {
  return (
    typeof value === 'string' &&
    VALID_TRANSACTION_LIFECYCLE_STATES.has(value as TransactionLifecycleState)
  );
}

const ALLOWED_TRANSITIONS: Record<TransactionLifecycleState, readonly TransactionLifecycleState[]> = {
  DRAFT: ['LOCAL_PERSISTED'],
  LOCAL_PERSISTED: [
    'PENDING_SYNC',
    'SYNCING',
    'SERVER_CONFIRMED',
    'COMPLETED',
    'SERVER_REJECTED',
    'MANUAL_REVIEW',
  ],
  PENDING_SYNC: [
    'SYNCING',
    'SERVER_CONFIRMED',
    'PENDING_OWNER_REVIEW',
    'COMPLETED',
    'RETRYABLE_FAILURE',
    'SERVER_REJECTED',
    'MANUAL_REVIEW',
  ],
  SYNCING: [
    'SERVER_CONFIRMED',
    'PENDING_OWNER_REVIEW',
    'COMPLETED',
    'RETRYABLE_FAILURE',
    'PENDING_SYNC', // Startup recovery after interrupted tab close/crash
    'SERVER_REJECTED',
    'MANUAL_REVIEW',
  ],
  RETRYABLE_FAILURE: [
    'PENDING_SYNC',
    'SYNCING',
    'SERVER_CONFIRMED',
    'PENDING_OWNER_REVIEW',
    'COMPLETED',
    'SERVER_REJECTED',
    'MANUAL_REVIEW',
  ],
  SERVER_CONFIRMED: ['COMPLETED'],
  PENDING_OWNER_REVIEW: [
    'SERVER_CONFIRMED',
    'COMPLETED',
    'SERVER_REJECTED',
    'MANUAL_REVIEW',
  ],
  SERVER_REJECTED: ['MANUAL_REVIEW', 'PENDING_SYNC'],
  // MANUAL_REVIEW must never shortcut directly to SERVER_CONFIRMED or COMPLETED;
  // server reconciliation must proceed through SYNCING/PENDING_SYNC first.
  MANUAL_REVIEW: ['PENDING_SYNC', 'SYNCING'],
  COMPLETED: [],
};

/**
 * Returns true if transitioning from `from` to `to` is permitted by the state machine.
 * Self-transitions are treated as idempotent no-ops except from COMPLETED into non-terminal states.
 */
export function canTransitionTransactionState(
  from: TransactionLifecycleState,
  to: TransactionLifecycleState
): boolean {
  if (from === to) return true;
  const allowed = ALLOWED_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

/**
 * Validates and performs a state transition, throwing an explicit error on any invalid transition.
 */
export function assertValidTransactionTransition(
  from: TransactionLifecycleState,
  to: TransactionLifecycleState,
  contextId?: string
): TransactionLifecycleState {
  if (!canTransitionTransactionState(from, to)) {
    const idLabel = contextId ? ` for transaction ${contextId}` : '';
    throw new Error(
      `Invalid transaction state transition${idLabel}: ${from} -> ${to}`
    );
  }
  return to;
}

/**
 * Returns all permitted next states for a given lifecycle state.
 */
export function getAllowedNextStates(
  state: TransactionLifecycleState
): readonly TransactionLifecycleState[] {
  return ALLOWED_TRANSITIONS[state];
}

/**
 * Returns true if the transaction is still in the local outbox awaiting final resolution.
 */
export function isPendingOutboxState(state: TransactionLifecycleState): boolean {
  return (
    state === 'LOCAL_PERSISTED' ||
    state === 'PENDING_SYNC' ||
    state === 'SYNCING' ||
    state === 'RETRYABLE_FAILURE'
  );
}

/**
 * Returns true if the transaction is eligible for automatic synchronization retries.
 * Strictly excludes MANUAL_REVIEW, SERVER_REJECTED, PENDING_OWNER_REVIEW, and COMPLETED.
 */
export function isAutoSyncEligibleState(state: TransactionLifecycleState): boolean {
  return (
    state === 'LOCAL_PERSISTED' ||
    state === 'PENDING_SYNC' ||
    state === 'RETRYABLE_FAILURE'
  );
}

/**
 * Returns true if the transaction is confirmed finalized on the server.
 */
export function isTerminalCompletedState(state: TransactionLifecycleState): boolean {
  return state === 'COMPLETED' || state === 'SERVER_CONFIRMED';
}

/**
 * Returns true if the transaction requires manual cashier or owner attention.
 */
export function requiresManualAttentionState(state: TransactionLifecycleState): boolean {
  return state === 'SERVER_REJECTED' || state === 'MANUAL_REVIEW';
}

/**
 * Maps a Phase 3 TransactionLifecycleState to the UI/history `OrderSyncStatus`.
 */
export function mapLifecycleStateToOrderSyncStatus(
  state: TransactionLifecycleState,
  serverReviewStatus?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | null
): OrderSyncStatus {
  if (serverReviewStatus === 'REJECTED') {
    return 'REJECTED';
  }
  switch (state) {
    case 'COMPLETED':
    case 'SERVER_CONFIRMED':
      return 'SYNCED';
    case 'PENDING_OWNER_REVIEW':
      return 'PENDING_OWNER_REVIEW';
    case 'SERVER_REJECTED':
      return 'REJECTED';
    case 'LOCAL_PERSISTED':
      return 'LOCAL_ONLY';
    case 'PENDING_SYNC':
    case 'SYNCING':
      return 'PENDING_SYNC';
    case 'RETRYABLE_FAILURE':
    case 'MANUAL_REVIEW':
      return 'SYNC_FAILED';
    case 'DRAFT':
    default:
      return 'LOCAL_ONLY';
  }
}

/**
 * Derives a Phase 3 TransactionLifecycleState from a PosOrder snapshot without
 * mutating the input order.
 *
 * Rules:
 * - Active PROCESSING drafts always map to DRAFT.
 * - Valid explicit non-DRAFT `order.lifecycleState` values are respected directly
 *   (preserving MANUAL_REVIEW, PENDING_OWNER_REVIEW, SERVER_CONFIRMED, COMPLETED, etc.).
 * - Legacy records without an explicit `lifecycleState` fall back safely using
 *   unambiguous status/error metadata and never infer a more permissive state
 *   from incomplete metadata.
 */
export function mapOrderToLifecycleState(
  order: Pick<
    PosOrder,
    | 'status'
    | 'syncStatus'
    | 'syncErrorKind'
    | 'lifecycleState'
    | 'delayedReviewStatus'
    | 'requiresCashierSwitch'
  >
): TransactionLifecycleState {
  if (order.status === 'PROCESSING') {
    return 'DRAFT';
  }

  if (
    isValidTransactionLifecycleState(order.lifecycleState) &&
    order.lifecycleState !== 'DRAFT'
  ) {
    return order.lifecycleState;
  }

  switch (order.syncStatus) {
    case 'SYNCED':
      return 'COMPLETED';
    case 'PENDING_OWNER_REVIEW':
      return 'PENDING_OWNER_REVIEW';
    case 'REJECTED':
      return 'SERVER_REJECTED';
    case 'PENDING_SYNC': {
      if (order.delayedReviewStatus === 'REJECTED') {
        return 'SERVER_REJECTED';
      }
      if (order.delayedReviewStatus === 'PENDING_REVIEW') {
        return 'PENDING_OWNER_REVIEW';
      }
      if (order.requiresCashierSwitch === true) {
        return 'MANUAL_REVIEW';
      }
      return 'PENDING_SYNC';
    }
    case 'SYNC_FAILED': {
      if (order.delayedReviewStatus === 'REJECTED') {
        return 'SERVER_REJECTED';
      }
      if (order.delayedReviewStatus === 'PENDING_REVIEW') {
        return 'PENDING_OWNER_REVIEW';
      }
      if (order.requiresCashierSwitch === true) {
        return 'MANUAL_REVIEW';
      }
      const kind: OrderSyncErrorKind | undefined = order.syncErrorKind;
      if (kind === 'network' || kind === 'auth_expired') {
        return 'RETRYABLE_FAILURE';
      }
      if (kind === 'delayed_review') {
        return 'PENDING_OWNER_REVIEW';
      }
      // Validation, rejected, legacy_incompatible, unknown, or missing error kind:
      // fail closed to MANUAL_REVIEW rather than inferring a permissive retryable state.
      return 'MANUAL_REVIEW';
    }
    case 'LEGACY_LOCAL_ONLY':
    case 'LOCAL_ONLY':
    default: {
      if (order.delayedReviewStatus === 'REJECTED') {
        return 'SERVER_REJECTED';
      }
      if (order.delayedReviewStatus === 'PENDING_REVIEW') {
        return 'PENDING_OWNER_REVIEW';
      }
      if (order.requiresCashierSwitch === true) {
        return 'MANUAL_REVIEW';
      }
      return 'LOCAL_PERSISTED';
    }
  }
}

export interface OrderLifecycleCounts {
  localPersisted: number;
  pendingSync: number;
  syncing: number;
  retryableFailure: number;
  authRequired: number;
  pendingOwnerReview: number;
  manualReview: number;
  serverConfirmed: number;
  completed: number;
  serverRejected: number;
  /** Non-overlapping sum of outbox states awaiting sync (excludes MANUAL_REVIEW, SERVER_REJECTED, PENDING_OWNER_REVIEW, finalized). */
  outboxPendingTotal: number;
  /** Non-overlapping sum of states requiring manual attention (MANUAL_REVIEW + SERVER_REJECTED). */
  manualAttentionTotal: number;
  /** Non-overlapping count of finalized orders (SERVER_CONFIRMED + COMPLETED). */
  finalizedTotal: number;
}

/**
 * Classifies operational orders into mutually exclusive lifecycle buckets so
 * no order is double-counted across pending sync, auth required, manual review,
 * owner review, rejected, or finalized counters.
 *
 * Excludes PROCESSING drafts and LEGACY_LOCAL_ONLY pre-cloud records.
 */
export function summarizeOrderLifecycleCounts(
  orders: ReadonlyArray<
    Pick<
      PosOrder,
      | 'status'
      | 'syncStatus'
      | 'syncErrorKind'
      | 'lifecycleState'
      | 'delayedReviewStatus'
      | 'requiresCashierSwitch'
      | 'syncRequiresAuth'
    > & { id?: string }
  >
): OrderLifecycleCounts {
  const counts: OrderLifecycleCounts = {
    localPersisted: 0,
    pendingSync: 0,
    syncing: 0,
    retryableFailure: 0,
    authRequired: 0,
    pendingOwnerReview: 0,
    manualReview: 0,
    serverConfirmed: 0,
    completed: 0,
    serverRejected: 0,
    outboxPendingTotal: 0,
    manualAttentionTotal: 0,
    finalizedTotal: 0,
  };

  for (const order of orders) {
    if (order.status === 'PROCESSING') continue;
    if (order.syncStatus === 'LEGACY_LOCAL_ONLY') continue;
    if (
      typeof order.id === 'string' &&
      order.id.length > 0 &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(order.id)
    ) {
      continue;
    }

    const state = mapOrderToLifecycleState(order);
    switch (state) {
      case 'LOCAL_PERSISTED':
        counts.localPersisted += 1;
        break;
      case 'PENDING_SYNC':
        counts.pendingSync += 1;
        break;
      case 'SYNCING':
        counts.syncing += 1;
        break;
      case 'RETRYABLE_FAILURE': {
        const isAuthRequired =
          Boolean(order.syncRequiresAuth) || order.syncErrorKind === 'auth_expired';
        if (isAuthRequired) {
          counts.authRequired += 1;
        } else {
          counts.retryableFailure += 1;
        }
        break;
      }
      case 'PENDING_OWNER_REVIEW':
        counts.pendingOwnerReview += 1;
        break;
      case 'MANUAL_REVIEW':
        counts.manualReview += 1;
        break;
      case 'SERVER_CONFIRMED':
        counts.serverConfirmed += 1;
        break;
      case 'COMPLETED':
        counts.completed += 1;
        break;
      case 'SERVER_REJECTED':
        counts.serverRejected += 1;
        break;
      case 'DRAFT':
      default:
        break;
    }
  }

  counts.outboxPendingTotal =
    counts.localPersisted +
    counts.pendingSync +
    counts.syncing +
    counts.retryableFailure +
    counts.authRequired;
  counts.manualAttentionTotal = counts.manualReview + counts.serverRejected;
  counts.finalizedTotal = counts.serverConfirmed + counts.completed;

  return counts;
}

export type ManualReviewRecoveryReasonCode =
  | 'CASHIER_MISMATCH'
  | 'RETRY_LIMIT_EXHAUSTED';

export interface ManualReviewRecoveryEligibility {
  eligible: boolean;
  reasonCode?: ManualReviewRecoveryReasonCode;
  rejectionReason?: string;
}

const MAX_RETRIES_REACHED_REGEX = /^max automatic retries \(\d+\) reached:/i;

/**
 * Explicit allowlist determining whether a MANUAL_REVIEW transaction is eligible
 * for controlled recovery. Fails closed for permanent validation failures,
 * server/owner rejections, unknown server states, pending owner review, and
 * terminal completed orders.
 */
export function classifyManualReviewRecoveryEligibility(input: {
  state?: TransactionLifecycleState | string | null;
  lastError?: string | null;
  lastErrorKind?: OrderSyncErrorKind | null;
  requiresCashierSwitch?: boolean | null;
  serverReviewStatus?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | null;
}): ManualReviewRecoveryEligibility {
  if (input.state && input.state !== 'MANUAL_REVIEW') {
    return {
      eligible: false,
      rejectionReason: `Order is in state ${input.state}, not MANUAL_REVIEW.`,
    };
  }

  if (input.serverReviewStatus === 'APPROVED') {
    return {
      eligible: false,
      rejectionReason: 'Order is already approved by the owner.',
    };
  }

  if (input.serverReviewStatus === 'PENDING_REVIEW') {
    return {
      eligible: false,
      rejectionReason: 'Order is already awaiting Owner review and cannot be resubmitted.',
    };
  }

  if (
    input.serverReviewStatus === 'REJECTED' ||
    input.lastErrorKind === 'rejected'
  ) {
    return {
      eligible: false,
      rejectionReason: 'Rejected orders cannot be recovered via retry.',
    };
  }

  const rawError = (input.lastError || '').trim();
  const normalizedError = rawError.toLowerCase();

  if (
    normalizedError.includes('unrecognized location/status') ||
    normalizedError.includes('non-completed status') ||
    normalizedError.includes('belongs to a different store')
  ) {
    return {
      eligible: false,
      rejectionReason:
        'Orders with unknown server status or store mismatch cannot be recovered automatically.',
    };
  }

  // Allowlist #1: Cashier/session ownership conflict (requiresCashierSwitch === true)
  if (input.requiresCashierSwitch === true) {
    return {
      eligible: true,
      reasonCode: 'CASHIER_MISMATCH',
    };
  }

  // Allowlist #2: Transient network/timeout retry limit exhausted
  if (
    input.lastErrorKind === 'network' &&
    MAX_RETRIES_REACHED_REGEX.test(rawError)
  ) {
    return {
      eligible: true,
      reasonCode: 'RETRY_LIMIT_EXHAUSTED',
    };
  }

  return {
    eligible: false,
    rejectionReason:
      'This manual-review reason is not eligible for automated recovery and requires owner investigation.',
  };
}

export interface ManualReviewActorCheck {
  role?: 'staff' | 'owner' | null;
  authType?: 'supabase' | 'staff_pin' | null;
  storeId?: string | null;
  staffMemberId?: string | null;
  actorId?: string | null;
}

/**
 * UI/client-side fail-closed authorization check for showing manual-review
 * recovery controls. Server-side authorization in `recoverManualReviewOrderAction`
 * remains strictly authoritative.
 */
export function canActorRecoverManualReviewOrder(
  order: Pick<
    PosOrder,
    | 'status'
    | 'syncStatus'
    | 'syncError'
    | 'syncErrorKind'
    | 'lifecycleState'
    | 'delayedReviewStatus'
    | 'requiresCashierSwitch'
    | 'staffMemberId'
    | 'billingSessionId'
  > & { storeId?: string | null; cashierId?: string | null },
  actor?: ManualReviewActorCheck | null
): {
  allowed: boolean;
  reasonCode?: ManualReviewRecoveryReasonCode;
  reason?: string;
} {
  const state = mapOrderToLifecycleState(order);
  const eligibility = classifyManualReviewRecoveryEligibility({
    state,
    lastError: order.syncError ?? null,
    lastErrorKind: order.syncErrorKind ?? null,
    requiresCashierSwitch: order.requiresCashierSwitch ?? false,
    serverReviewStatus: order.delayedReviewStatus ?? null,
  });

  if (!eligibility.eligible) {
    return { allowed: false, reason: eligibility.rejectionReason };
  }

  if (!actor || !actor.role || !actor.authType) {
    return {
      allowed: false,
      reason: 'Authenticated session is required to recover a manual-review order.',
    };
  }

  if (actor.storeId && order.storeId && actor.storeId !== order.storeId) {
    return {
      allowed: false,
      reason: 'Order belongs to a different store.',
    };
  }

  if (actor.authType === 'supabase' && actor.role === 'owner') {
    if (!actor.storeId) {
      return {
        allowed: false,
        reason: 'Owner store assignment is required.',
      };
    }
    return { allowed: true, reasonCode: eligibility.reasonCode };
  }

  if (actor.authType === 'staff_pin') {
    if (!actor.staffMemberId || !order.staffMemberId) {
      return {
        allowed: false,
        reason:
          'Original cashier ownership could not be established. Store Owner recovery is required.',
      };
    }
    if (actor.staffMemberId !== order.staffMemberId) {
      return {
        allowed: false,
        reason:
          'Only the original cashier or Store Owner can recover this order.',
      };
    }
    return { allowed: true, reasonCode: eligibility.reasonCode };
  }

  // Supabase-authenticated staff
  if (actor.authType === 'supabase' && actor.role === 'staff') {
    if (order.cashierId) {
      if (!actor.actorId || actor.actorId !== order.cashierId) {
        return {
          allowed: false,
          reason:
            'Only the original cashier or Store Owner can recover this order.',
        };
      }
      return { allowed: true, reasonCode: eligibility.reasonCode };
    }
    if (order.staffMemberId && actor.staffMemberId) {
      if (actor.staffMemberId !== order.staffMemberId) {
        return {
          allowed: false,
          reason:
            'Only the original cashier or Store Owner can recover this order.',
        };
      }
      return { allowed: true, reasonCode: eligibility.reasonCode };
    }
    return {
      allowed: false,
      reason:
        'Original cashier ownership could not be established. Store Owner recovery is required.',
    };
  }

  return {
    allowed: false,
    reason: 'Unauthorized actor cannot recover manual-review order.',
  };
}

export interface StaleAuthClearActor {
  role?: 'staff' | 'owner' | null;
  authType?: 'supabase' | 'staff_pin' | null;
  storeId?: string | null;
  staffMemberId?: string | null;
  actorId?: string | null;
}

export interface StaleAuthRecordCandidate {
  state: TransactionLifecycleState;
  storeId: string | null;
  requiresAuth: boolean;
  lastErrorKind: OrderSyncErrorKind | null;
  requiresCashierSwitch?: boolean;
  serverReviewStatus: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | null;
  cashierRef: {
    cashierId: string | null;
    staffMemberId: string | null;
    authType: 'supabase' | 'staff_pin' | null;
  };
}

/**
 * Pure fail-closed eligibility check determining whether an offline transaction
 * record has a stale authentication requirement that may be cleared for a
 * server-verified Staff actor after relogin.
 *
 * Security & lifecycle invariants:
 * - Only outbox auto-sync-eligible states (`LOCAL_PERSISTED`, `PENDING_SYNC`,
 *   `RETRYABLE_FAILURE`) are eligible; `MANUAL_REVIEW`, `SYNCING`,
 *   `SERVER_REJECTED`, `PENDING_OWNER_REVIEW`, `SERVER_CONFIRMED`, `COMPLETED`,
 *   and `DRAFT` are strictly excluded.
 * - Requires a server-verified Staff actor (`role === 'staff'`) with matching
 *   non-empty `storeId` and exact cashier identity ownership.
 * - Never allows one Staff member (or an Owner login) to clear another Staff
 *   member's authentication requirement.
 */
export function isStaleAuthRequirementEligibleForClearing(
  record: StaleAuthRecordCandidate,
  actor?: StaleAuthClearActor | null
): boolean {
  if (!isAutoSyncEligibleState(record.state)) {
    return false;
  }

  if (record.requiresCashierSwitch === true) {
    return false;
  }

  if (
    record.serverReviewStatus === 'PENDING_REVIEW' ||
    record.serverReviewStatus === 'APPROVED' ||
    record.serverReviewStatus === 'REJECTED'
  ) {
    return false;
  }

  const hasStaleAuthRequirement =
    Boolean(record.requiresAuth) || record.lastErrorKind === 'auth_expired';
  if (!hasStaleAuthRequirement) {
    return false;
  }

  if (!actor || actor.role !== 'staff' || !actor.authType) {
    return false;
  }

  if (!actor.storeId || !record.storeId || actor.storeId !== record.storeId) {
    return false;
  }

  if (actor.authType === 'staff_pin') {
    if (!actor.staffMemberId) {
      return false;
    }
    // PIN Staff login cannot authorize orders owned by a Supabase Staff identity
    if (record.cashierRef.cashierId || record.cashierRef.authType === 'supabase') {
      return false;
    }
    return (
      Boolean(record.cashierRef.staffMemberId) &&
      record.cashierRef.staffMemberId === actor.staffMemberId
    );
  }

  if (actor.authType === 'supabase') {
    // Supabase Staff login cannot authorize PIN-only staff orders unless matched
    // via a verified Supabase cashierId (or explicit non-PIN staffMemberId).
    if (record.cashierRef.authType === 'staff_pin') {
      return false;
    }
    if (record.cashierRef.cashierId) {
      return (
        Boolean(actor.actorId) &&
        record.cashierRef.cashierId === actor.actorId
      );
    }
    if (record.cashierRef.staffMemberId && actor.staffMemberId) {
      return record.cashierRef.staffMemberId === actor.staffMemberId;
    }
    return false;
  }

  return false;
}
