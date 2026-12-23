/**
 * Everytime Creamery — Durable IndexedDB Offline Transaction Store
 * Phase 3: Versioned Local Persistence & Outbox Storage
 *
 * Security invariants:
 * - Never stores staff PINs, owner passwords, access/refresh tokens,
 *   service-role keys, raw cookies, or live checkout authorization tokens.
 * - Enforces state-machine transition validation on updates inside readwrite
 *   IndexedDB transactions to prevent accidental overwrites or regressions.
 * - Fails loudly on write/quota errors rather than pretending persistence succeeded.
 */

import type { POSCartItem } from '@/lib/pos/cart';
import type {
  ManualReviewAuditEntry,
  OrderSyncErrorKind,
  PaymentMethod,
  PosOrder,
} from '@/lib/pos/order';
import {
  assertValidTransactionTransition,
  isStaleAuthRequirementEligibleForClearing,
  mapLifecycleStateToOrderSyncStatus,
  type PaymentConfirmationStatus,
  type StaleAuthClearActor,
  type TransactionLifecycleState,
} from '@/lib/offline/stateMachine';
import { resolveBusinessDate } from '@/lib/business-day';
import { getOrderPaymentSummary } from '@/lib/pos/payments';
import { isValidUUID } from '@/lib/utils';

export type { ManualReviewAuditEntry };

export const OFFLINE_DB_NAME = 'everytime_pos_offline_db';
export const OFFLINE_DB_VERSION = 1;
export const OFFLINE_RECORD_SCHEMA_VERSION = 1;

export const STORE_TRANSACTIONS = 'transactions';
export const STORE_DRAFT_TICKETS = 'draft_tickets';
export const STORE_SESSION_CONTEXT = 'session_context';
export const STORE_SYNC_METADATA = 'sync_metadata';

/**
 * Minimum number of offline transaction records that retention pruning must always keep.
 * The floor can never be lowered below this value by a caller.
 */
export const OFFLINE_MIN_RETENTION_RECORDS = 200;

/** Number of business days (current + previous) that retention pruning must preserve. */
export const OFFLINE_PROTECTED_BUSINESS_DAYS = 2;

export type LocalPersistenceErrorCode =
  | 'IDB_UNAVAILABLE'
  | 'QUOTA_EXCEEDED'
  | 'INVALID_TRANSITION'
  | 'VALIDATION_ERROR'
  | 'WRITE_FAILED';

export interface LocalPersistenceResult<T = void> {
  ok: boolean;
  data?: T;
  error?: string;
  errorCode?: LocalPersistenceErrorCode;
  /** Set only when the write first failed on quota exhaustion and the single emergency recovery path ran. */
  quotaRecovery?: {
    attempted: true;
    prunedCount: number;
    retrySucceeded: boolean;
  };
}

export interface CashierAttributionRef {
  cashierId: string | null;
  staffMemberId: string | null;
  staffMemberName: string | null;
  authType: 'supabase' | 'staff_pin' | null;
}

export interface TransactionRetryMetadata {
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  lastAttemptAt: string | null;
  lastTimeoutUncertain: boolean;
}

export interface TransactionPricingSnapshot {
  subtotalPaise: number;
  discountPaise: number;
  discountPercent: number;
  discountType: PosOrder['discount']['type'];
  taxPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
}

export interface TransactionPaymentLine {
  method: 'cash' | 'upi' | 'card';
  amountPaise: number;
  upiUtr: string | null;
}

/**
 * Merges local diagnostic manual-review audit entries without overwriting historical
 * entries, deduplicating by timestamp, action, actor identity, reason code, and outcome.
 * Note: IndexedDB/localStorage audit entries are local diagnostic history (not tamper-proof);
 * authoritative audit trails are append-only in PostgreSQL.
 */
export function mergeManualReviewAuditEntries(
  existing?: readonly ManualReviewAuditEntry[] | null,
  incoming?: readonly ManualReviewAuditEntry[] | null
): ManualReviewAuditEntry[] | undefined {
  const base = Array.isArray(existing) ? existing.map((e) => ({ ...e })) : [];
  const next = Array.isArray(incoming) ? incoming : [];

  if (base.length === 0 && next.length === 0) {
    return undefined;
  }

  for (const entry of next) {
    const isDuplicate = base.some(
      (prev) =>
        prev.timestamp === entry.timestamp &&
        prev.action === entry.action &&
        (prev.actorRole ?? null) === (entry.actorRole ?? null) &&
        (prev.actorId ?? null) === (entry.actorId ?? null) &&
        (prev.staffMemberId ?? null) === (entry.staffMemberId ?? null) &&
        (prev.reasonCode ?? null) === (entry.reasonCode ?? null) &&
        (prev.outcome ?? null) === (entry.outcome ?? null)
    );
    if (!isDuplicate) {
      base.push({ ...entry });
    }
  }

  return base;
}

export interface OfflineTransactionRecord {
  schemaVersion: number;
  localId: string;
  idempotencyKey: string;
  storeId: string | null;
  terminalId: string | null;
  cashierRef: CashierAttributionRef;
  billingSessionId: string | null;
  businessDate: string;
  createdAt: string;
  completedAt: string;
  cartSnapshot: POSCartItem[];
  pricingSnapshot: TransactionPricingSnapshot;
  paymentBreakdown: TransactionPaymentLine[];
  paymentMethod: PaymentMethod;
  tenderedPaise?: number;
  changePaise?: number;
  paymentConfirmationStatus: PaymentConfirmationStatus;
  state: TransactionLifecycleState;
  retryMetadata: TransactionRetryMetadata;
  lastError: string | null;
  lastErrorKind: OrderSyncErrorKind | null;
  serverOrderId: string | null;
  serverToken: string | null;
  serverBusinessDate: string | null;
  serverReceivedAt: string | null;
  serverReviewStatus: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | null;
  requiresAuth: boolean;
  requiresCashierSwitch?: boolean;
  /** Durable origin marker recorded while in SYNCING so interrupted manual-review recoveries always return to MANUAL_REVIEW, never PENDING_SYNC. */
  syncOriginState?: 'MANUAL_REVIEW' | 'OUTBOX' | null;
  manualReviewAudit?: ManualReviewAuditEntry[];
  localToken: string;
  updatedAt: string;
}

export interface CachedTerminalSessionContext {
  key: string; // e.g. 'active_staff_session_context'
  storeId: string;
  terminalId: string;
  terminalNumber: string;
  deviceName: string | null;
  billingSessionId: string;
  billingStartedAt: string;
  staffMemberId: string | null;
  staffMemberName: string | null;
  cashierCode: string | null;
  actorId: string | null;
  authType: 'supabase' | 'staff_pin';
  cachedAt: string;
}

export interface OfflineSyncMetadataEntry {
  key: string;
  value: string | number | boolean | null;
  updatedAt: string;
}

const FORBIDDEN_CREDENTIAL_KEYS_NORMALIZED = new Set([
  'pin',
  'staffpin',
  'pinhash',
  'password',
  'ownerpassword',
  'accesstoken',
  'refreshtoken',
  'servicerolekey',
  'livecheckouttoken',
  'tokenhash',
  'cookie',
  'cookies',
  'authorization',
]);

/**
 * Recursively strips any forbidden credential keys so sensitive auth material
 * can never be persisted to IndexedDB.
 */
export function sanitizeForLocalPersistence<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForLocalPersistence(item)) as unknown as T;
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = k.replace(/_/g, '').toLowerCase();
    if (FORBIDDEN_CREDENTIAL_KEYS_NORMALIZED.has(normalizedKey)) {
      continue;
    }
    clean[k] = sanitizeForLocalPersistence(v);
  }
  return clean as T;
}

function getIndexedDBFactory(): IDBFactory | null {
  if (typeof globalThis === 'undefined') return null;
  const candidate = (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB;
  if (!candidate || typeof candidate.open !== 'function') {
    return null;
  }
  return candidate;
}

export function isIndexedDBAvailable(): boolean {
  return getIndexedDBFactory() !== null;
}

function classifyIdbError(err: unknown): {
  errorCode: LocalPersistenceErrorCode;
  message: string;
} {
  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name: unknown }).name)
      : '';
  const msg =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message: unknown }).message)
        : 'IndexedDB operation failed.';

  if (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    /quota/i.test(msg)
  ) {
    return {
      errorCode: 'QUOTA_EXCEEDED',
      message: `Local browser storage quota exceeded: ${msg}`,
    };
  }
  if (name === 'SecurityError' || /not available|blocked|disabled/i.test(msg)) {
    return {
      errorCode: 'IDB_UNAVAILABLE',
      message: `IndexedDB is unavailable: ${msg}`,
    };
  }
  return {
    errorCode: 'WRITE_FAILED',
    message: msg,
  };
}

/**
 * Applies schema creation & version upgrades for the offline IndexedDB database.
 * Exported separately so automated tests can verify schema migrations deterministically.
 */
export function upgradeOfflineDatabaseSchema(
  db: IDBDatabase,
  oldVersion: number,
  _newVersion: number | null,
  upgradeTx?: IDBTransaction | null
): void {
  if (oldVersion < 1) {
    if (!db.objectStoreNames.contains(STORE_TRANSACTIONS)) {
      const txStore = db.createObjectStore(STORE_TRANSACTIONS, {
        keyPath: 'localId',
      });
      txStore.createIndex('idempotencyKey', 'idempotencyKey', { unique: true });
      txStore.createIndex('state', 'state', { unique: false });
      txStore.createIndex('createdAt', 'createdAt', { unique: false });
      txStore.createIndex('businessDate', 'businessDate', { unique: false });
      txStore.createIndex('storeId', 'storeId', { unique: false });
    }

    if (!db.objectStoreNames.contains(STORE_DRAFT_TICKETS)) {
      db.createObjectStore(STORE_DRAFT_TICKETS, { keyPath: 'id' });
    }

    if (!db.objectStoreNames.contains(STORE_SESSION_CONTEXT)) {
      db.createObjectStore(STORE_SESSION_CONTEXT, { keyPath: 'key' });
    }

    if (!db.objectStoreNames.contains(STORE_SYNC_METADATA)) {
      db.createObjectStore(STORE_SYNC_METADATA, { keyPath: 'key' });
    }
  } else if (upgradeTx) {
    // Future schema migrations (v2+) will migrate existing records inside upgradeTx
    if (db.objectStoreNames.contains(STORE_TRANSACTIONS)) {
      const txStore = upgradeTx.objectStore(STORE_TRANSACTIONS);
      if (!txStore.indexNames.contains('idempotencyKey')) {
        txStore.createIndex('idempotencyKey', 'idempotencyKey', { unique: true });
      }
      if (!txStore.indexNames.contains('state')) {
        txStore.createIndex('state', 'state', { unique: false });
      }
    }
  }
}

export function openOfflineDatabase(
  dbName: string = OFFLINE_DB_NAME,
  version: number = OFFLINE_DB_VERSION
): Promise<LocalPersistenceResult<IDBDatabase>> {
  const factory = getIndexedDBFactory();
  if (!factory) {
    return Promise.resolve({
      ok: false,
      errorCode: 'IDB_UNAVAILABLE',
      error: 'IndexedDB is unavailable in this browser environment.',
    });
  }

  return new Promise((resolve) => {
    try {
      const request = factory.open(dbName, version);

      request.onupgradeneeded = (event) => {
        const db = request.result;
        const oldVer = typeof event.oldVersion === 'number' ? event.oldVersion : 0;
        const newVer = typeof event.newVersion === 'number' ? event.newVersion : version;
        upgradeOfflineDatabaseSchema(db, oldVer, newVer, request.transaction);
      };

      request.onsuccess = () => {
        resolve({ ok: true, data: request.result });
      };

      request.onerror = () => {
        const classified = classifyIdbError(request.error);
        resolve({
          ok: false,
          errorCode: classified.errorCode,
          error: classified.message,
        });
      };

      request.onblocked = () => {
        resolve({
          ok: false,
          errorCode: 'WRITE_FAILED',
          error: 'IndexedDB upgrade blocked by another open browser tab.',
        });
      };
    } catch (err) {
      const classified = classifyIdbError(err);
      resolve({
        ok: false,
        errorCode: classified.errorCode,
        error: classified.message,
      });
    }
  });
}

function idbRequestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function idbTxCompletePromise(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

/**
 * Builds a typed OfflineTransactionRecord from a completed PosOrder snapshot.
 */
export function buildOfflineTransactionRecord(params: {
  order: PosOrder;
  state: TransactionLifecycleState;
  storeId?: string | null;
  cashierId?: string | null;
  authType?: 'supabase' | 'staff_pin' | null;
  maxAttempts?: number;
  lastTimeoutUncertain?: boolean;
}): OfflineTransactionRecord {
  const { order, state } = params;
  const now = new Date().toISOString();
  const completedAt = order.completedAt || now;
  const businessDate = order.businessDate || resolveBusinessDate(completedAt);
  const paymentSummary = getOrderPaymentSummary(order);
  const paymentBreakdown: TransactionPaymentLine[] = paymentSummary.tenders.map((t) => ({
    method: t.method,
    amountPaise: t.amountPaise,
    upiUtr: t.upiUtr,
  }));

  const paymentConfirmationStatus: PaymentConfirmationStatus =
    state === 'COMPLETED' || state === 'SERVER_CONFIRMED'
      ? 'SERVER_CONFIRMED'
      : state === 'PENDING_OWNER_REVIEW'
        ? 'AWAITING_OWNER_REVIEW'
        : state === 'SERVER_REJECTED'
          ? 'REJECTED'
          : 'UNCONFIRMED_LOCAL';

  const initialAudit = mergeManualReviewAuditEntries(order.manualReviewAudit, null);

  return sanitizeForLocalPersistence({
    schemaVersion: OFFLINE_RECORD_SCHEMA_VERSION,
    localId: order.id,
    idempotencyKey: order.id,
    storeId: params.storeId ?? order.storeId ?? null,
    terminalId: order.terminalId ?? null,
    cashierRef: {
      cashierId: params.cashierId ?? order.cashierId ?? null,
      staffMemberId: order.staffMemberId ?? null,
      staffMemberName: order.staffMemberName ?? null,
      // Keep the recorded auth mode when no explicit one is supplied so identity
      // attribution never silently degrades to inference.
      authType: params.authType ?? order.cashierAuthType ?? null,
    },
    billingSessionId: order.billingSessionId ?? null,
    businessDate,
    createdAt: order.createdAt || completedAt,
    completedAt,
    cartSnapshot: order.items.map((it) => ({ ...it })),
    pricingSnapshot: {
      subtotalPaise: order.subtotalPaise,
      discountPaise: order.discountPaise,
      discountPercent: order.discount?.percent ?? 0,
      discountType: order.discount?.type ?? 'none',
      taxPaise: order.taxPreviewPaise,
      cgstPaise: order.cgstPaise ?? Math.floor((order.taxPreviewPaise + 1) / 2),
      sgstPaise:
        order.sgstPaise ??
        order.taxPreviewPaise - Math.floor((order.taxPreviewPaise + 1) / 2),
      totalPaise: order.totalPaise,
    },
    paymentBreakdown,
    paymentMethod: order.paymentMethod || 'CASH',
    tenderedPaise: order.tenderedPaise,
    changePaise: order.changePaise,
    paymentConfirmationStatus,
    state,
    retryMetadata: {
      attemptCount: 0,
      maxAttempts: params.maxAttempts ?? 10,
      nextRetryAt: null,
      lastAttemptAt: order.lastSyncAttemptAt ?? null,
      lastTimeoutUncertain: Boolean(
        params.lastTimeoutUncertain ?? order.lastTimeoutUncertain
      ),
    },
    lastError: order.syncError ?? null,
    lastErrorKind: order.syncErrorKind ?? null,
    serverOrderId: state === 'COMPLETED' || state === 'SERVER_CONFIRMED' ? order.id : null,
    serverToken: state === 'COMPLETED' || state === 'SERVER_CONFIRMED' ? order.token : null,
    serverBusinessDate:
      state === 'COMPLETED' || state === 'SERVER_CONFIRMED' ? businessDate : null,
    serverReceivedAt: order.syncedAt ?? null,
    serverReviewStatus: order.delayedReviewStatus ?? null,
    requiresAuth: Boolean(order.syncRequiresAuth),
    requiresCashierSwitch: Boolean(order.requiresCashierSwitch),
    ...(initialAudit ? { manualReviewAudit: initialAudit } : {}),
    localToken: order.token,
    updatedAt: now,
  });
}

/**
 * Converts a durable OfflineTransactionRecord back into a PosOrder for UI & reporting parity.
 */
export function offlineRecordToPosOrder(record: OfflineTransactionRecord): PosOrder {
  const syncStatus = mapLifecycleStateToOrderSyncStatus(
    record.state,
    record.serverReviewStatus
  );
  const primaryUtr =
    record.paymentBreakdown.find((p) => p.method === 'upi' && p.upiUtr)?.upiUtr ?? null;

  return {
    id: record.localId,
    token: record.serverToken || record.localToken,
    status: 'COMPLETED',
    items: record.cartSnapshot.map((it) => ({ ...it })),
    subtotalPaise: record.pricingSnapshot.subtotalPaise,
    discountPaise: record.pricingSnapshot.discountPaise,
    taxPreviewPaise: record.pricingSnapshot.taxPaise,
    cgstPaise: record.pricingSnapshot.cgstPaise,
    sgstPaise: record.pricingSnapshot.sgstPaise,
    totalPaise: record.pricingSnapshot.totalPaise,
    totalPayablePaise: record.pricingSnapshot.totalPaise,
    totalQuantity: record.cartSnapshot.reduce((sum, it) => sum + it.quantity, 0),
    discount: {
      type: record.pricingSnapshot.discountType,
      percent: record.pricingSnapshot.discountPercent,
    },
    taxConfig: { ratePercent: 5, isProvisional: true },
    paymentStatus: 'PAID',
    paymentMethod: record.paymentMethod,
    tenderedPaise: record.tenderedPaise,
    changePaise: record.changePaise,
    upiUtr: primaryUtr,
    payments: record.paymentBreakdown.map((p) => ({ ...p })),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    completedAt: record.completedAt,
    businessDate: record.serverBusinessDate || record.businessDate,
    storeId: record.storeId ?? null,
    terminalId: record.terminalId,
    billingSessionId: record.billingSessionId,
    cashierId: record.cashierRef.cashierId ?? null,
    staffMemberId: record.cashierRef.staffMemberId,
    staffMemberName: record.cashierRef.staffMemberName,
    cashierAuthType: record.cashierRef.authType ?? null,
    syncStatus,
    lifecycleState: record.state,
    syncRetryCount: record.retryMetadata.attemptCount,
    nextRetryAt: record.retryMetadata.nextRetryAt,
    lastTimeoutUncertain: record.retryMetadata.lastTimeoutUncertain,
    requiresCashierSwitch: record.requiresCashierSwitch,
    ...(Array.isArray(record.manualReviewAudit) && record.manualReviewAudit.length > 0
      ? { manualReviewAudit: record.manualReviewAudit.map((e) => ({ ...e })) }
      : {}),
    syncError: record.lastError,
    syncErrorKind: record.lastErrorKind ?? undefined,
    syncRequiresAuth: record.requiresAuth,
    syncedAt:
      record.state === 'COMPLETED' || record.state === 'SERVER_CONFIRMED'
        ? record.serverReceivedAt || record.updatedAt
        : null,
    lastSyncAttemptAt: record.retryMetadata.lastAttemptAt,
    delayedReviewStatus: record.serverReviewStatus ?? undefined,
    rejectionReason:
      record.serverReviewStatus === 'REJECTED' ? record.lastError : null,
  };
}

/**
 * Performs exactly one durable write attempt of an OfflineTransactionRecord.
 * Enforces state machine transition validity when updating an existing record.
 * Quota recovery is handled by `saveOfflineTransactionRecord` (single retry).
 */
async function writeOfflineTransactionRecordOnce(
  record: OfflineTransactionRecord
): Promise<LocalPersistenceResult<OfflineTransactionRecord>> {
  if (!record.localId || !isValidUUID(record.localId)) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      error: 'A valid UUID localId is required to persist an offline transaction.',
    };
  }
  if (!record.idempotencyKey || record.idempotencyKey !== record.localId) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      error: 'Stable idempotencyKey matching localId is required.',
    };
  }

  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_TRANSACTIONS, 'readwrite');
    const store = tx.objectStore(STORE_TRANSACTIONS);
    const existing = (await idbRequestToPromise(
      store.get(record.localId)
    )) as OfflineTransactionRecord | undefined;

    if (existing) {
      assertValidTransactionTransition(existing.state, record.state, record.localId);
    }

    const mergedAudit = mergeManualReviewAuditEntries(
      existing?.manualReviewAudit,
      record.manualReviewAudit
    );

    const sanitized = sanitizeForLocalPersistence({
      ...record,
      ...(mergedAudit ? { manualReviewAudit: mergedAudit } : {}),
      schemaVersion: OFFLINE_RECORD_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
    });

    await idbRequestToPromise(store.put(sanitized));
    await idbTxCompletePromise(tx);
    return { ok: true, data: sanitized };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Invalid transaction state transition')) {
      return {
        ok: false,
        errorCode: 'INVALID_TRANSITION',
        error: err.message,
      };
    }
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  } finally {
    db.close();
  }
}

const BUSINESS_DATE_STRING_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isValidBusinessDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !BUSINESS_DATE_STRING_PATTERN.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map((n) => parseInt(n, 10));
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function parseServerTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Returns the `Asia/Kolkata` business date and the previous protected business date.
 * Both dates come from the single existing resolver (`resolveBusinessDate`); the previous
 * business date is resolved by shifting exactly 24 hours back and re-resolving.
 */
export function resolveOfflineRetentionBusinessDates(now?: Date | string): {
  todayBusinessDate: string;
  previousBusinessDate: string;
} {
  const nowDate = now === undefined ? new Date() : now instanceof Date ? now : new Date(now);
  const safeNow = Number.isFinite(nowDate.getTime()) ? nowDate : new Date();
  const todayBusinessDate = resolveBusinessDate(safeNow);
  const previousBusinessDate = resolveBusinessDate(
    new Date(safeNow.getTime() - 24 * 60 * 60 * 1000)
  );
  return { todayBusinessDate, previousBusinessDate };
}

/**
 * Decides whether a single offline record may be pruned. Fails closed: any missing,
 * invalid, or inconsistent confirmation metadata keeps the record.
 *
 * Eligibility (ALL required):
 * - lifecycle state is exactly `COMPLETED` (not `SERVER_CONFIRMED`).
 * - payment confirmation is server-confirmed.
 * - review status is null/`APPROVED` (never pending or rejected review).
 * - `serverOrderId` is a valid, non-empty UUID.
 * - `serverReceivedAt` is a valid timestamp.
 * - `serverBusinessDate` is a valid business date strictly older than the previous
 *   protected business day. `serverBusinessDate` is the authoritative eligibility date
 *   for a server-confirmed record (`businessDate` is the claimed local date).
 */
export function isOfflineRecordEligibleForPruning(
  record: OfflineTransactionRecord,
  previousBusinessDate: string
): boolean {
  if (!record || typeof record !== 'object') return false;
  if (record.state !== 'COMPLETED') return false;
  if (record.paymentConfirmationStatus !== 'SERVER_CONFIRMED') return false;
  if (record.serverReviewStatus !== null && record.serverReviewStatus !== undefined) {
    if (record.serverReviewStatus !== 'APPROVED') return false;
  }
  if (
    typeof record.serverOrderId !== 'string' ||
    record.serverOrderId.trim() === '' ||
    !isValidUUID(record.serverOrderId)
  ) {
    return false;
  }
  if (parseServerTimestampMs(record.serverReceivedAt) === null) return false;
  if (!isValidBusinessDateString(record.serverBusinessDate)) return false;
  if (!isValidBusinessDateString(previousBusinessDate)) return false;
  return record.serverBusinessDate < previousBusinessDate;
}

export interface OfflineRetentionEvaluation {
  todayBusinessDate: string;
  previousBusinessDate: string;
  minRetention: number;
  totalRecords: number;
  /** Records that satisfy every pruning-eligibility condition (before protections). */
  eligibleIds: string[];
  /** Ids that will be deleted: eligible, outside the protected business days, outside the newest `minRetention` and not explicitly preserved. */
  prunableIds: string[];
  /** Records with a valid business date inside the protected current/previous window. */
  businessDayProtectedIds: string[];
  /** The newest `minRetention` records, always retained. */
  minimumProtectedIds: string[];
  /** Records retained because the caller preserved them (for example the record being written). */
  explicitlyPreservedIds: string[];
  /** Non-eligible records, retained because eligibility could not be established safely. */
  ineligibleRetainedIds: string[];
}

/**
 * Pure, deterministic retention evaluation shared by normal and emergency cleanup.
 *
 * Ordering for the 200-record floor: newest first by `serverReceivedAt`, tie-broken by
 * `localId` ascending. Records with a missing/invalid `serverReceivedAt` are treated as
 * newest so ambiguity never removes them.
 */
export function evaluateOfflineRetention(
  records: readonly OfflineTransactionRecord[],
  options: {
    now?: Date | string;
    minRetention?: number;
    preserveLocalIds?: readonly string[];
  } = {}
): OfflineRetentionEvaluation {
  const { todayBusinessDate, previousBusinessDate } = resolveOfflineRetentionBusinessDates(
    options.now
  );
  const requestedFloor = options.minRetention;
  const minRetention = Math.max(
    OFFLINE_MIN_RETENTION_RECORDS,
    Number.isInteger(requestedFloor) ? (requestedFloor as number) : OFFLINE_MIN_RETENTION_RECORDS
  );
  const preserve = new Set(
    (options.preserveLocalIds ?? []).filter((id): id is string => typeof id === 'string' && id !== '')
  );

  const all = Array.isArray(records) ? records : [];
  const ordered = [...all].sort((a, b) => {
    const aMs = parseServerTimestampMs(a?.serverReceivedAt) ?? Number.POSITIVE_INFINITY;
    const bMs = parseServerTimestampMs(b?.serverReceivedAt) ?? Number.POSITIVE_INFINITY;
    if (aMs !== bMs) return bMs - aMs;
    return String(a?.localId ?? '').localeCompare(String(b?.localId ?? ''));
  });

  const minimumProtectedIds: string[] = [];
  const minimumProtected = new Set<string>();
  for (const rec of ordered) {
    if (minimumProtectedIds.length >= minRetention) break;
    if (typeof rec?.localId !== 'string' || rec.localId === '') continue;
    minimumProtectedIds.push(rec.localId);
    minimumProtected.add(rec.localId);
  }

  const eligibleIds: string[] = [];
  const prunableIds: string[] = [];
  const businessDayProtectedIds: string[] = [];
  const explicitlyPreservedIds: string[] = [];
  const ineligibleRetainedIds: string[] = [];

  for (const rec of all) {
    const localId = rec?.localId;
    if (typeof localId !== 'string' || localId === '') continue;

    const hasProtectedBusinessDate =
      isValidBusinessDateString(rec.serverBusinessDate) &&
      rec.serverBusinessDate >= previousBusinessDate;

    if (!isOfflineRecordEligibleForPruning(rec, previousBusinessDate)) {
      if (hasProtectedBusinessDate) businessDayProtectedIds.push(localId);
      else ineligibleRetainedIds.push(localId);
      continue;
    }

    eligibleIds.push(localId);

    if (preserve.has(localId)) {
      explicitlyPreservedIds.push(localId);
      continue;
    }
    if (minimumProtected.has(localId)) continue;
    prunableIds.push(localId);
  }

  return {
    todayBusinessDate,
    previousBusinessDate,
    minRetention,
    totalRecords: all.length,
    eligibleIds,
    prunableIds,
    businessDayProtectedIds,
    minimumProtectedIds,
    explicitlyPreservedIds,
    ineligibleRetainedIds,
  };
}

/**
 * Deletes offline transaction records that pass the strict retention eligibility rules.
 * Reads and re-evaluates inside one readwrite IndexedDB transaction, so a concurrent
 * state change cannot make a record prunable after evaluation.
 */
export async function pruneOfflineTransactionRecords(options?: {
  now?: Date | string;
  minRetention?: number;
  preserveLocalIds?: readonly string[];
}): Promise<LocalPersistenceResult<OfflineRetentionEvaluation>> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_TRANSACTIONS, 'readwrite');
    const store = tx.objectStore(STORE_TRANSACTIONS);
    const all = (await idbRequestToPromise(
      store.getAll()
    )) as OfflineTransactionRecord[];

    const evaluation = evaluateOfflineRetention(all || [], options);
    for (const localId of evaluation.prunableIds) {
      await idbRequestToPromise(store.delete(localId));
    }
    await idbTxCompletePromise(tx);
    return { ok: true, data: evaluation };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  } finally {
    db.close();
  }
}

/**
 * Durably persists or updates an OfflineTransactionRecord in IndexedDB.
 * Enforces state machine transition validity when updating an existing record.
 *
 * Quota recovery: if (and only if) the write fails on quota exhaustion, this runs exactly
 * one emergency retention prune with the same strict eligibility rules and then retries
 * the original write exactly once. No other error code triggers pruning or a retry.
 */
export async function saveOfflineTransactionRecord(
  record: OfflineTransactionRecord
): Promise<LocalPersistenceResult<OfflineTransactionRecord>> {
  const firstAttempt = await writeOfflineTransactionRecordOnce(record);
  if (firstAttempt.ok || firstAttempt.errorCode !== 'QUOTA_EXCEEDED') {
    return firstAttempt;
  }

  let prunedCount = 0;
  try {
    const pruneRes = await pruneOfflineTransactionRecords({
      preserveLocalIds: [record.localId],
    });
    if (pruneRes.ok && pruneRes.data) {
      prunedCount = pruneRes.data.prunableIds.length;
    }
  } catch {
    // The single retry below still runs; the original quota failure is reported if it fails.
  }

  const retryAttempt = await writeOfflineTransactionRecordOnce(record);
  const quotaRecovery = {
    attempted: true as const,
    prunedCount,
    retrySucceeded: retryAttempt.ok,
  };

  if (retryAttempt.ok) {
    return { ...retryAttempt, quotaRecovery };
  }

  return {
    ok: false,
    errorCode: retryAttempt.errorCode ?? 'QUOTA_EXCEEDED',
    error: `Local browser storage quota is still exhausted after one emergency retention prune ` +
      `(${prunedCount} record(s) pruned). ${retryAttempt.error || 'Order was NOT saved locally.'}`,
    quotaRecovery,
  };
}

/**
 * Atomically transitions an existing OfflineTransactionRecord to `nextState`
 * inside a single readwrite IndexedDB transaction.
 */
export async function transitionOfflineTransactionRecord(
  localId: string,
  nextState: TransactionLifecycleState,
  patch: Partial<
    Omit<
      OfflineTransactionRecord,
      'localId' | 'idempotencyKey' | 'schemaVersion' | 'state'
    >
  > = {}
): Promise<LocalPersistenceResult<OfflineTransactionRecord>> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_TRANSACTIONS, 'readwrite');
    const store = tx.objectStore(STORE_TRANSACTIONS);
    const existing = (await idbRequestToPromise(
      store.get(localId)
    )) as OfflineTransactionRecord | undefined;

    if (!existing) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        error: `Transaction ${localId} not found in local IndexedDB store.`,
      };
    }

    assertValidTransactionTransition(existing.state, nextState, localId);

    const paymentConfirmationStatus: PaymentConfirmationStatus =
      nextState === 'COMPLETED' || nextState === 'SERVER_CONFIRMED'
        ? 'SERVER_CONFIRMED'
        : nextState === 'PENDING_OWNER_REVIEW'
          ? 'AWAITING_OWNER_REVIEW'
          : nextState === 'SERVER_REJECTED'
            ? 'REJECTED'
            : patch.paymentConfirmationStatus ?? existing.paymentConfirmationStatus;

    const mergedAudit = mergeManualReviewAuditEntries(
      existing.manualReviewAudit,
      patch.manualReviewAudit
    );

    const syncOriginState: 'MANUAL_REVIEW' | 'OUTBOX' | null =
      nextState === 'SYNCING'
        ? patch.syncOriginState ??
          (existing.state === 'MANUAL_REVIEW' ? 'MANUAL_REVIEW' : 'OUTBOX')
        : patch.syncOriginState ?? null;

    const updated = sanitizeForLocalPersistence<OfflineTransactionRecord>({
      ...existing,
      ...patch,
      localId: existing.localId,
      idempotencyKey: existing.idempotencyKey,
      schemaVersion: OFFLINE_RECORD_SCHEMA_VERSION,
      state: nextState,
      paymentConfirmationStatus,
      syncOriginState,
      ...(mergedAudit ? { manualReviewAudit: mergedAudit } : {}),
      updatedAt: new Date().toISOString(),
    });

    await idbRequestToPromise(store.put(updated));
    await idbTxCompletePromise(tx);
    return { ok: true, data: updated };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Invalid transaction state transition')) {
      return {
        ok: false,
        errorCode: 'INVALID_TRANSITION',
        error: err.message,
      };
    }
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  } finally {
    db.close();
  }
}

/**
 * Reads all stored offline transaction records from IndexedDB, sorted chronologically (createdAt ASC).
 */
export async function getAllOfflineTransactionRecords(): Promise<
  LocalPersistenceResult<OfflineTransactionRecord[]>
> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error, data: [] };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_TRANSACTIONS, 'readonly');
    const store = tx.objectStore(STORE_TRANSACTIONS);
    const records = (await idbRequestToPromise(
      store.getAll()
    )) as OfflineTransactionRecord[];
    await idbTxCompletePromise(tx);

    const sorted = (records || []).sort((a, b) => {
      const tA = new Date(a.createdAt || a.completedAt).getTime();
      const tB = new Date(b.createdAt || b.completedAt).getTime();
      return tA - tB;
    });

    return { ok: true, data: sorted };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
      data: [],
    };
  } finally {
    db.close();
  }
}

/**
 * Reads a single OfflineTransactionRecord by localId / idempotencyKey.
 */
export async function getOfflineTransactionRecord(
  localId: string
): Promise<LocalPersistenceResult<OfflineTransactionRecord | null>> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error, data: null };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_TRANSACTIONS, 'readonly');
    const store = tx.objectStore(STORE_TRANSACTIONS);
    const record = (await idbRequestToPromise(
      store.get(localId)
    )) as OfflineTransactionRecord | undefined;
    await idbTxCompletePromise(tx);
    return { ok: true, data: record ?? null };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
      data: null,
    };
  } finally {
    db.close();
  }
}

/**
 * Recovers any records stuck in SYNCING (e.g. due to browser tab close, refresh, or crash mid-flight).
 * - Ordinary outbox records return to PENDING_SYNC with `lastTimeoutUncertain = true`.
 * - Records that entered SYNCING from explicit MANUAL_REVIEW recovery ALWAYS return to MANUAL_REVIEW
 *   with `nextRetryAt = null` and `lastTimeoutUncertain = true`, preserving `requiresCashierSwitch`,
 *   original error eligibility metadata, and audit history so background sync can never auto-retry them.
 */
export async function recoverInterruptedSyncingTransactions(): Promise<
  LocalPersistenceResult<OfflineTransactionRecord[]>
> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error, data: [] };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_TRANSACTIONS, 'readwrite');
    const store = tx.objectStore(STORE_TRANSACTIONS);
    const all = (await idbRequestToPromise(
      store.getAll()
    )) as OfflineTransactionRecord[];

    const recovered: OfflineTransactionRecord[] = [];
    const now = new Date().toISOString();

    for (const rec of all || []) {
      if (rec.state === 'SYNCING') {
        const lastAudit =
          Array.isArray(rec.manualReviewAudit) && rec.manualReviewAudit.length > 0
            ? rec.manualReviewAudit[rec.manualReviewAudit.length - 1]
            : null;
        const originatedFromManualReview =
          rec.syncOriginState === 'MANUAL_REVIEW' ||
          (rec.syncOriginState !== 'OUTBOX' &&
            (lastAudit?.action === 'RECOVERY_ATTEMPT' ||
              Boolean(rec.requiresCashierSwitch)));

        if (originatedFromManualReview) {
          assertValidTransactionTransition('SYNCING', 'MANUAL_REVIEW', rec.localId);
          const interruptedAudit = mergeManualReviewAuditEntries(
            rec.manualReviewAudit,
            [
              {
                timestamp: now,
                action: 'RECOVERY_DENIED',
                actorRole: lastAudit?.actorRole ?? null,
                actorId: lastAudit?.actorId ?? null,
                staffMemberId: lastAudit?.staffMemberId ?? null,
                reasonCode: lastAudit?.reasonCode ?? null,
                outcome:
                  'Manual-review recovery was interrupted before server confirmation; verifying server state before retry.',
              },
            ]
          );
          const next: OfflineTransactionRecord = sanitizeForLocalPersistence({
            ...rec,
            state: 'MANUAL_REVIEW',
            syncOriginState: null,
            requiresCashierSwitch: Boolean(rec.requiresCashierSwitch),
            retryMetadata: {
              ...rec.retryMetadata,
              nextRetryAt: null,
              lastTimeoutUncertain: true,
            },
            lastError:
              rec.lastError ||
              'Previous manual-review recovery was interrupted; verify server state before retrying.',
            ...(interruptedAudit ? { manualReviewAudit: interruptedAudit } : {}),
            updatedAt: now,
          });
          await idbRequestToPromise(store.put(next));
          recovered.push(next);
          continue;
        }

        assertValidTransactionTransition('SYNCING', 'PENDING_SYNC', rec.localId);
        const next: OfflineTransactionRecord = sanitizeForLocalPersistence({
          ...rec,
          state: 'PENDING_SYNC',
          syncOriginState: null,
          retryMetadata: {
            ...rec.retryMetadata,
            lastTimeoutUncertain: true,
          },
          lastError:
            rec.lastError ||
            'Previous synchronization was interrupted; verifying server state before retry.',
          updatedAt: now,
        });
        await idbRequestToPromise(store.put(next));
        recovered.push(next);
      }
    }

    await idbTxCompletePromise(tx);
    return { ok: true, data: recovered };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
      data: [],
    };
  } finally {
    db.close();
  }
}

export interface ClearStaleAuthIndexedDbResult {
  clearedIds: string[];
  skippedIds: string[];
  updatedRecords: OfflineTransactionRecord[];
}

/**
 * Atomically clears stale authentication requirements (`requiresAuth` / `auth_expired`)
 * in IndexedDB for eligible outbox transactions owned by a server-verified Staff actor.
 *
 * Security & lifecycle invariants:
 * - Strictly requires `options.serverVerified === true` and a valid Staff actor with storeId.
 * - Never touches `MANUAL_REVIEW`, `SYNCING`, `SERVER_REJECTED`, `PENDING_OWNER_REVIEW`,
 *   `SERVER_CONFIRMED`, `COMPLETED`, or `DRAFT` records.
 * - Never lets one Staff member clear another Staff member's records.
 * - Preserves original UUIDs, order items, financial snapshots, payment breakdown,
 *   GST, business date, cashier/store/terminal/billing-session attribution, and
 *   `lastTimeoutUncertain` / retry attempt counters.
 */
export async function clearStaleAuthRequirementsInIndexedDB(
  actor: StaleAuthClearActor | null | undefined,
  options: { serverVerified: boolean }
): Promise<LocalPersistenceResult<ClearStaleAuthIndexedDbResult>> {
  const emptyResult: ClearStaleAuthIndexedDbResult = {
    clearedIds: [],
    skippedIds: [],
    updatedRecords: [],
  };

  if (options?.serverVerified !== true) {
    return { ok: true, data: emptyResult };
  }

  if (!actor || actor.role !== 'staff' || !actor.authType || !actor.storeId) {
    return { ok: true, data: emptyResult };
  }

  if (actor.authType === 'staff_pin' && !actor.staffMemberId) {
    return { ok: true, data: emptyResult };
  }

  if (actor.authType === 'supabase' && !actor.actorId && !actor.staffMemberId) {
    return { ok: true, data: emptyResult };
  }

  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return {
      ok: false,
      errorCode: dbRes.errorCode,
      error: dbRes.error,
      data: emptyResult,
    };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_TRANSACTIONS, 'readwrite');
    const store = tx.objectStore(STORE_TRANSACTIONS);
    const all = (await idbRequestToPromise(
      store.getAll()
    )) as OfflineTransactionRecord[];

    const clearedIds: string[] = [];
    const skippedIds: string[] = [];
    const updatedRecords: OfflineTransactionRecord[] = [];
    const now = new Date().toISOString();

    for (const rec of all || []) {
      const hasStaleAuth =
        Boolean(rec.requiresAuth) || rec.lastErrorKind === 'auth_expired';
      if (!hasStaleAuth) {
        continue;
      }

      if (!isStaleAuthRequirementEligibleForClearing(rec, actor)) {
        skippedIds.push(rec.localId);
        continue;
      }

      assertValidTransactionTransition(rec.state, 'PENDING_SYNC', rec.localId);
      const next: OfflineTransactionRecord = sanitizeForLocalPersistence({
        ...rec,
        state: 'PENDING_SYNC',
        requiresAuth: false,
        lastError: null,
        lastErrorKind: null,
        syncOriginState: null,
        retryMetadata: {
          ...rec.retryMetadata,
          nextRetryAt: null,
        },
        updatedAt: now,
      });

      await idbRequestToPromise(store.put(next));
      clearedIds.push(rec.localId);
      updatedRecords.push(next);
    }

    await idbTxCompletePromise(tx);
    return {
      ok: true,
      data: { clearedIds, skippedIds, updatedRecords },
    };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
      data: emptyResult,
    };
  } finally {
    db.close();
  }
}

/**
 * Saves active PROCESSING draft tickets to IndexedDB as durable backup.
 */
export async function saveDraftTicketsToIndexedDB(
  tickets: PosOrder[],
  activeOrderId: string
): Promise<LocalPersistenceResult> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_DRAFT_TICKETS, 'readwrite');
    const store = tx.objectStore(STORE_DRAFT_TICKETS);
    await idbRequestToPromise(store.clear());
    const processingOnly = tickets.filter((t) => t.status === 'PROCESSING');
    await idbRequestToPromise(
      store.put(
        sanitizeForLocalPersistence({
          id: 'active_drafts',
          tickets: processingOnly,
          activeOrderId,
          updatedAt: new Date().toISOString(),
        })
      )
    );
    await idbTxCompletePromise(tx);
    return { ok: true };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  } finally {
    db.close();
  }
}

/**
 * Loads active PROCESSING draft tickets from IndexedDB.
 */
export async function loadDraftTicketsFromIndexedDB(): Promise<
  LocalPersistenceResult<{ tickets: PosOrder[]; activeOrderId: string } | null>
> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error, data: null };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_DRAFT_TICKETS, 'readonly');
    const store = tx.objectStore(STORE_DRAFT_TICKETS);
    const entry = (await idbRequestToPromise(store.get('active_drafts'))) as
      | { tickets?: PosOrder[]; activeOrderId?: string }
      | undefined;
    await idbTxCompletePromise(tx);
    if (!entry || !Array.isArray(entry.tickets)) {
      return { ok: true, data: null };
    }
    return {
      ok: true,
      data: {
        tickets: entry.tickets,
        activeOrderId: entry.activeOrderId || entry.tickets[0]?.id || '',
      },
    };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
      data: null,
    };
  } finally {
    db.close();
  }
}

const ACTIVE_SESSION_CONTEXT_KEY = 'active_staff_session_context';

/**
 * Maximum age of a cached terminal/session continuity snapshot.
 * Mirrors the documented Staff session TTL (`STAFF_SESSION_TTL_SECONDS` in
 * lib/auth/staff-session.ts = 12 hours). A cached snapshot older than the
 * maximum Staff session lifetime cannot belong to a live authenticated shift.
 */
export const CACHED_SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/**
 * Caches non-sensitive terminal & active billing session metadata in IndexedDB
 * for offline shift continuity (never stores PINs, passwords, tokens, or cookies).
 */
export async function saveCachedSessionContext(
  ctx: Omit<CachedTerminalSessionContext, 'key' | 'cachedAt'>
): Promise<LocalPersistenceResult> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_SESSION_CONTEXT, 'readwrite');
    const store = tx.objectStore(STORE_SESSION_CONTEXT);
    await idbRequestToPromise(
      store.put(
        sanitizeForLocalPersistence({
          ...ctx,
          key: ACTIVE_SESSION_CONTEXT_KEY,
          cachedAt: new Date().toISOString(),
        })
      )
    );
    await idbTxCompletePromise(tx);
    return { ok: true };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  } finally {
    db.close();
  }
}

/**
 * Reads cached non-sensitive terminal & active billing session metadata.
 */
export async function loadCachedSessionContext(): Promise<
  LocalPersistenceResult<CachedTerminalSessionContext | null>
> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error, data: null };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_SESSION_CONTEXT, 'readonly');
    const store = tx.objectStore(STORE_SESSION_CONTEXT);
    const row = (await idbRequestToPromise(
      store.get(ACTIVE_SESSION_CONTEXT_KEY)
    )) as CachedTerminalSessionContext | undefined;
    await idbTxCompletePromise(tx);
    return { ok: true, data: row ?? null };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
      data: null,
    };
  } finally {
    db.close();
  }
}

/**
 * Clears cached active billing session metadata (called immediately when server
 * explicitly reports billing STOPPED or on Staff logout).
 */
export async function clearCachedSessionContext(): Promise<LocalPersistenceResult> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_SESSION_CONTEXT, 'readwrite');
    const store = tx.objectStore(STORE_SESSION_CONTEXT);
    await idbRequestToPromise(store.delete(ACTIVE_SESSION_CONTEXT_KEY));
    await idbTxCompletePromise(tx);
    return { ok: true };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  } finally {
    db.close();
  }
}

export type CachedSessionValidationReason =
  | 'MISSING'
  | 'MALFORMED'
  | 'INVALID_TIMESTAMP'
  | 'EXPIRED'
  | 'MISSING_IDENTITY'
  | 'STORE_MISMATCH'
  | 'STAFF_MISMATCH'
  | 'TERMINAL_MISMATCH';

export interface CachedSessionExpectation {
  /** Authoritative store identity the cached snapshot must belong to. */
  storeId: string | null | undefined;
  /** Verified Staff member identity. Required when requireStaffIdentity is true. */
  staffMemberId?: string | null | undefined;
  /** When true, a Staff member id MUST be present and must match exactly. */
  requireStaffIdentity?: boolean;
  /** Optional terminal identity the cached snapshot must match. */
  terminalId?: string | null | undefined;
  /** Injected clock instant (defaults to now). */
  now?: Date | string;
}

export interface CachedSessionValidationResult {
  valid: boolean;
  reason?: CachedSessionValidationReason;
  context?: CachedTerminalSessionContext;
  /** Current Asia/Kolkata business date resolved from the injected clock. */
  currentBusinessDate: string;
  ageMs?: number;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseFiniteTimestamp(value: unknown): number | null {
  if (!isNonEmptyString(value)) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Fail-closed validation of a cached terminal/session continuity snapshot.
 *
 * Contract (derived from the existing implementation and AGENTS.md):
 * - Missing or malformed cached context is rejected; identity is never invented.
 * - `cachedAt` must be a valid past timestamp no older than the documented
 *   12-hour Staff session TTL. Exactly 12 hours is expired.
 * - `billingStartedAt` must be a valid timestamp not in the future.
 * - Store identity must be present on both sides and must match.
 * - Staff identity must be present and match when `requireStaffIdentity` is set
 *   (Staff PIN sessions) or when a staff id is supplied.
 * - Terminal identity must match when an expected terminal is supplied.
 *
 * Business-date continuity (authoritative business rule, 2026-12-13): the
 * business date advances at exactly 00:00 IST and belongs to each new
 * bill/order record created at that instant. It is NOT an authentication fact
 * and is never part of session validity, so a Staff billing session that spans
 * midnight stays valid and never logs out, stops, or restarts. Validity is
 * measured only from `cachedAt` (12-hour TTL), never from a calendar date.
 * `currentBusinessDate` is returned for callers that need today's IST date for
 * new transactions; it never rejects a snapshot.
 */
export function validateCachedSessionContext(
  cached: CachedTerminalSessionContext | null | undefined,
  expected: CachedSessionExpectation
): CachedSessionValidationResult {
  const nowInput = expected.now === undefined ? new Date() : expected.now;
  const nowMs =
    nowInput instanceof Date ? nowInput.getTime() : new Date(nowInput).getTime();
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const currentBusinessDate = resolveBusinessDate(new Date(safeNowMs));

  if (!cached || typeof cached !== 'object') {
    return { valid: false, reason: 'MISSING', currentBusinessDate };
  }

  if (
    !isNonEmptyString(cached.storeId) ||
    !isNonEmptyString(cached.terminalId) ||
    !isNonEmptyString(cached.terminalNumber) ||
    !isNonEmptyString(cached.billingSessionId) ||
    (cached.authType !== 'staff_pin' && cached.authType !== 'supabase')
  ) {
    return { valid: false, reason: 'MALFORMED', currentBusinessDate };
  }

  const cachedAtMs = parseFiniteTimestamp(cached.cachedAt);
  const billingStartedMs = parseFiniteTimestamp(cached.billingStartedAt);
  if (cachedAtMs === null || billingStartedMs === null) {
    return { valid: false, reason: 'INVALID_TIMESTAMP', currentBusinessDate };
  }

  const ageMs = safeNowMs - cachedAtMs;
  // A future cachedAt or a future billing start is clock skew / a corrupt write.
  if (ageMs < 0 || billingStartedMs > safeNowMs) {
    return { valid: false, reason: 'INVALID_TIMESTAMP', currentBusinessDate };
  }

  if (ageMs >= CACHED_SESSION_MAX_AGE_MS) {
    return { valid: false, reason: 'EXPIRED', currentBusinessDate, ageMs };
  }

  if (!isNonEmptyString(expected.storeId)) {
    return { valid: false, reason: 'MISSING_IDENTITY', currentBusinessDate, ageMs };
  }
  if (cached.storeId !== expected.storeId) {
    return { valid: false, reason: 'STORE_MISMATCH', currentBusinessDate, ageMs };
  }

  const requireStaff =
    expected.requireStaffIdentity === true ||
    isNonEmptyString(expected.staffMemberId);
  if (requireStaff) {
    if (!isNonEmptyString(cached.staffMemberId)) {
      return { valid: false, reason: 'MISSING_IDENTITY', currentBusinessDate, ageMs };
    }
    if (!isNonEmptyString(expected.staffMemberId)) {
      return { valid: false, reason: 'MISSING_IDENTITY', currentBusinessDate, ageMs };
    }
    if (cached.staffMemberId !== expected.staffMemberId) {
      return { valid: false, reason: 'STAFF_MISMATCH', currentBusinessDate, ageMs };
    }
  }

  if (isNonEmptyString(expected.terminalId)) {
    if (!isNonEmptyString(cached.terminalId)) {
      return { valid: false, reason: 'MISSING_IDENTITY', currentBusinessDate, ageMs };
    }
    if (cached.terminalId !== expected.terminalId) {
      return { valid: false, reason: 'TERMINAL_MISMATCH', currentBusinessDate, ageMs };
    }
  }

  return { valid: true, context: cached, currentBusinessDate, ageMs };
}

export async function saveSyncMetadata(
  key: string,
  value: string | number | boolean | null
): Promise<LocalPersistenceResult> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_SYNC_METADATA, 'readwrite');
    const store = tx.objectStore(STORE_SYNC_METADATA);
    const entry: OfflineSyncMetadataEntry = {
      key,
      value,
      updatedAt: new Date().toISOString(),
    };
    await idbRequestToPromise(store.put(entry));
    await idbTxCompletePromise(tx);
    return { ok: true };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  } finally {
    db.close();
  }
}

export async function loadSyncMetadata(
  key: string
): Promise<LocalPersistenceResult<OfflineSyncMetadataEntry | null>> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error, data: null };
  }

  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_SYNC_METADATA, 'readonly');
    const store = tx.objectStore(STORE_SYNC_METADATA);
    const entry = (await idbRequestToPromise(store.get(key))) as
      | OfflineSyncMetadataEntry
      | undefined;
    await idbTxCompletePromise(tx);
    return { ok: true, data: entry ?? null };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
      data: null,
    };
  } finally {
    db.close();
  }
}

/**
 * Atomically persists a sync_metadata value only when it is higher than the
 * currently stored numeric value. Prevents concurrent/lower updates from
 * overwriting a higher watermark.
 */
export async function saveSyncMetadataIfHigher(
  key: string,
  value: number
): Promise<LocalPersistenceResult<boolean>> {
  const dbRes = await openOfflineDatabase();
  if (!dbRes.ok || !dbRes.data) {
    return { ok: false, errorCode: dbRes.errorCode, error: dbRes.error, data: false };
  }
  const db = dbRes.data;
  try {
    const tx = db.transaction(STORE_SYNC_METADATA, 'readwrite');
    const store = tx.objectStore(STORE_SYNC_METADATA);
    const existing = (await idbRequestToPromise(store.get(key))) as
      | OfflineSyncMetadataEntry
      | undefined;
    const existingValue =
      existing && typeof existing.value === 'number' ? existing.value : null;
    if (existingValue !== null && existingValue >= value) {
      await idbTxCompletePromise(tx);
      return { ok: true, data: false };
    }
    const entry: OfflineSyncMetadataEntry = {
      key,
      value,
      updatedAt: new Date().toISOString(),
    };
    await idbRequestToPromise(store.put(entry));
    await idbTxCompletePromise(tx);
    return { ok: true, data: true };
  } catch (err) {
    const classified = classifyIdbError(err);
    return {
      ok: false,
      errorCode: classified.errorCode,
      error: classified.message,
      data: false,
    };
  } finally {
    db.close();
  }
}
