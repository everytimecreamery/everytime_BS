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
  MANUAL_REVIEW: ['PENDING_SYNC', 'SYNCING', 'SERVER_CONFIRMED', 'COMPLETED'],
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
 * Derives a Phase 3 TransactionLifecycleState from a PosOrder snapshot.
 */
export function mapOrderToLifecycleState(
  order: Pick<PosOrder, 'status' | 'syncStatus' | 'syncErrorKind'>
): TransactionLifecycleState {
  if (order.status === 'PROCESSING') {
    return 'DRAFT';
  }
  switch (order.syncStatus) {
    case 'SYNCED':
      return 'COMPLETED';
    case 'PENDING_OWNER_REVIEW':
      return 'PENDING_OWNER_REVIEW';
    case 'REJECTED':
      return 'SERVER_REJECTED';
    case 'PENDING_SYNC':
      return 'PENDING_SYNC';
    case 'SYNC_FAILED': {
      const kind: OrderSyncErrorKind | undefined = order.syncErrorKind;
      if (kind === 'validation' || kind === 'rejected') {
        return 'MANUAL_REVIEW';
      }
      return 'RETRYABLE_FAILURE';
    }
    case 'LOCAL_ONLY':
    default:
      return 'LOCAL_PERSISTED';
  }
}
