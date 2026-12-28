'use client';

import React, { useState, useMemo, useEffect, useCallback, useRef, useLayoutEffect } from 'react';
import {
  CategoryId,
  MenuItem,
  MenuItemVariant,
  WAFFLE_SCOOP_OPTIONS,
} from '@/lib/mock/menu';
import {
  useStaffMenuCatalog,
  getSelectableVariantsForProduct,
  resolveProductVariantSelection,
} from '@/lib/pos/menuCatalog';
import {
  analyzeCartCatalogReconciliation,
  formatCheckoutError,
  type CartCatalogReconciliation,
  type FormattedCheckoutError,
} from '@/lib/pos/checkout';
import {
  PosOrder,
  PaymentMethod,
  createNewPosOrder,
  addItemToOrder,
  updateOrderItemQuantity,
  removeOrderItem,
  clearOrderItems,
  applyOrderDiscount,
  completeOrderPayment,
  purgeExpiredCompletedOrders,
  recalculateOrderTotals,
  sanitizeRestoredDraftOrders,
  syncSessionTokenCounterFromOrders,
  restoreTokenSeqWatermark,
} from '@/lib/pos/order';
import {
  prepareLiveCheckout,
  pushOrderToDatabase,
  classifySyncError,
} from '@/lib/supabase/orders';
import {
  normalizeAndValidatePayments,
  computeOrderCheckoutFingerprint,
} from '@/lib/pos/payments';
import {
  setLiveCheckoutToken,
  getValidLiveCheckoutToken,
  invalidateLiveCheckoutToken,
  clearAllLiveCheckoutTokens,
} from '@/lib/pos/liveCheckoutTokenStore';
import {
  addOrderToHistoryWithStatus,
  clearStaleAuthRequirementsInOrderHistory,
  DEGRADED_LOCALSTORAGE_CHECKOUT_WARNING,
  hasUnrecoveredLocalStorageOrders,
  isLegacyLocalOnlyOrder,
  loadOrderHistory,
  markOrderSyncedInHistory,
  markOrderPendingOwnerReviewInHistory,
  markOrderRejectedInHistory,
  markOrderSyncFailedInHistory,
  recoverLocalStorageOrdersToIndexedDB,
  saveOrderHistoryWithStatus,
  syncIndexedDbRecordsToHistoryMirror,
  persistOrderDurably as persistOrderDurablyLib,
  type PersistOrderOutcome,
} from '@/lib/pos/orderHistory';
import {
  buildOfflineTransactionRecord,
  clearCachedSessionContext,
  getAllOfflineTransactionRecords,
  isIndexedDBAvailable,
  loadCachedSessionContext,
  loadDraftTicketsFromIndexedDB,
  loadSyncMetadata,
  mergeManualReviewAuditEntries,
  offlineRecordToPosOrder,
  recoverInterruptedSyncingTransactions,
  saveCachedSessionContext,
  saveDraftTicketsToIndexedDB,
  transitionOfflineTransactionRecord,
  validateCachedSessionContext,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import {
  assertValidTransactionTransition,
  isAutoSyncEligibleState,
  mapOrderToLifecycleState,
  summarizeOrderLifecycleCounts,
  type TransactionLifecycleState,
} from '@/lib/offline/stateMachine';
import {
  computeClockSkewMs,
  createInitialConnectivitySnapshot,
  deriveConnectivityState,
  getBrowserOnlineFlag,
  probeBackendHealth,
  type ConnectivitySnapshot,
} from '@/lib/offline/connectivity';
import {
  clearStaleAuthRequirementsAfterStaffRelogin,
  isUncertainTimeoutError,
  LAST_SUCCESSFUL_SYNC_METADATA_KEY,
  runOfflineSyncBatch,
  subscribeToSyncBroadcasts,
  type SyncActorContext,
} from '@/lib/offline/syncEngine';
import { usePwaLifecycle } from '@/lib/pwa/serviceWorkerClient';
import { DiscountConfig, formatPaise } from '@/lib/pos/calculations';
import { formatOrderToken } from '@/lib/utils';
import {
  getCurrentBillingSessionAction,
  type TerminalBillingStatusSnapshot,
} from '@/app/actions/billing-sessions';
import { supabase } from '@/lib/supabase/client';
import { PosHeader } from './PosHeader';
import { BillingSessionBar } from './BillingSessionBar';
import { OrderManagementBar } from './OrderManagementBar';
import { CategorySidebar } from './CategorySidebar';
import { ProductSearch } from './ProductSearch';
import { ProductGrid } from './ProductGrid';
import { CartPanel } from './CartPanel';
import { ProductVariantDialog } from './ProductVariantDialog';
import { WaffleOptionsDialog } from './WaffleOptionsDialog';
import { ClearCartDialog } from './ClearCartDialog';
import { DiscountDialog } from './DiscountDialog';
import {
  PaymentPreviewDialog,
  type PaymentConfirmationDetails,
} from './PaymentPreviewDialog';
import { OrderHistoryModal } from './OrderHistoryModal';
import { OfflineSyncStatusBar } from './OfflineSyncStatusBar';
import type { AuthenticatedStaffActor } from '../StaffPOS';
import { ShoppingBag } from 'lucide-react';

interface StaffPOSWorkspaceProps {
  authenticatedActor?: AuthenticatedStaffActor;
  initialBillingWarning?: string | null;
}

/**
 * Bounded number of cross-tab retries for a stale-auth clear that found the
 * shared sync lock busy. Limits duplicate work and prevents retry loops.
 */
const MAX_STALE_AUTH_CLEAR_RETRIES = 2;

export function StaffPOSWorkspace({
  authenticatedActor,
  initialBillingWarning = null,
}: StaffPOSWorkspaceProps = {}) {
  const {
    categories: catalogCategories,
    items: catalogItems,
    catalogSource,
    getItemsByCategory,
    refreshCatalog,
  } = useStaffMenuCatalog();
  const [selectedCategoryId, setSelectedCategoryId] = useState<CategoryId | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Derive the active category: preserve manual selection; otherwise default to
  // Frequent when populated and fall back to Gelato when Frequent is empty.
  const activeCategoryId: CategoryId = useMemo(() => {
    if (selectedCategoryId !== null) return selectedCategoryId;
    if (getItemsByCategory('frequent').length > 0) return 'frequent';
    if (getItemsByCategory('gelato').length > 0) return 'gelato';
    return 'frequent';
  }, [selectedCategoryId, getItemsByCategory]);

  // Orders state: Deterministic initial SSR/hydration draft (#001, empty timestamp)
  // so SSR never mutates module-level sessionTokenCounter or leaks server clock time.
  const [orders, setOrders] = useState<PosOrder[]>(() => [
    createNewPosOrder(formatOrderToken(1), ''),
  ]);
  const [activeOrderId, setActiveOrderId] = useState<string>(() => orders[0]?.id || '');

  const [isOrderHistoryOpen, setIsOrderHistoryOpen] = useState(false);
  const inFlightSyncIdsRef = useRef<Set<string>>(new Set());
  // Cross-tab stale-auth clearing: a clear skipped because another tab owned the
  // sync lock stays pending and is retried once that tab reports batch completion.
  const pendingStaleAuthClearRetryRef = useRef(false);
  const staleAuthClearRetryAttemptsRef = useRef(0);
  const refreshActorForStaleAuthClearRef = useRef(false);
  const [staleAuthClearRetrySignal, setStaleAuthClearRetrySignal] = useState(0);
  const ordersRef = useRef<PosOrder[]>(orders);

  // Server-confirmed checkout submission lock, error, and pre-payment catalog diff state
  const [isCheckoutSubmitting, setIsCheckoutSubmitting] = useState(false);
  const checkoutSubmittingRef = useRef(false);
  const [checkoutError, setCheckoutErrorState] = useState<FormattedCheckoutError | null>(null);
  const checkoutErrorRef = useRef<FormattedCheckoutError | null>(null);
  const setCheckoutError = useCallback((next: FormattedCheckoutError | null) => {
    checkoutErrorRef.current = next;
    setCheckoutErrorState(next);
  }, []);
  const [catalogReconciliation, setCatalogReconciliation] =
    useState<CartCatalogReconciliation | null>(null);
  const pendingCheckoutAttemptRef = useRef<
    Map<
      string,
      {
        completedAt: string;
        terminalId: string | null;
        billingSessionId: string | null;
        staffMemberId: string | null;
        staffMemberName: string | null;
      }
    >
  >(new Map());

  // Automatic Billing Session Status & Sticky Cashier Operational Attribution State
  const [billingStatus, setBillingStatus] =
    useState<TerminalBillingStatusSnapshot | null>(null);
  const [billingStatusLoaded, setBillingStatusLoaded] = useState(false);
  const [billingStatusError, setBillingStatusError] = useState<string | null>(
    null
  );
  const [billingActivationWarning, setBillingActivationWarning] = useState<
    string | null
  >(initialBillingWarning);
  const [isBillingLoading, setIsBillingLoading] = useState(true);
  const [billingFeedback, setBillingFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [connectivity, setConnectivity] = useState<ConnectivitySnapshot>(() =>
    createInitialConnectivitySnapshot()
  );
  const connectivityRef = useRef<ConnectivitySnapshot>(connectivity);
  const [isOfflineBillingContinuity, setIsOfflineBillingContinuity] = useState(false);
  const lastConfirmedBillingRef = useRef<TerminalBillingStatusSnapshot | null>(null);
  const [lastSuccessfulSyncAt, setLastSuccessfulSyncAt] = useState<string | null>(null);
  const [manualAttentionCount, setManualAttentionCount] = useState<number>(0);
  const [localPersistenceError, setLocalPersistenceErrorState] = useState<string | null>(null);
  const localPersistenceErrorRef = useRef<string | null>(null);
  const setLocalPersistenceError = useCallback((next: string | null) => {
    localPersistenceErrorRef.current = next;
    setLocalPersistenceErrorState(next);
  }, []);
  const [isDegradedLocalStorage, setIsDegradedLocalStorageState] = useState(false);
  const isDegradedLocalStorageRef = useRef(false);
  const setIsDegradedLocalStorage = useCallback((next: boolean) => {
    isDegradedLocalStorageRef.current = next;
    setIsDegradedLocalStorageState(next);
  }, []);
  const [isOutboxRehydrated, setIsOutboxRehydrated] = useState(false);
  const [serverVerifiedStaffActor, setServerVerifiedStaffActor] =
    useState<SyncActorContext | null>(null);
  const isPinAuthenticatedStaff = Boolean(
    authenticatedActor?.authType === 'staff_pin' &&
    authenticatedActor.staffMemberId
  );

  // Keep render-time ref mirrors up to date without mutating refs during render.
  useLayoutEffect(() => {
    ordersRef.current = orders;
    connectivityRef.current = connectivity;
  }, [orders, connectivity]);

  const [selectedStaffMemberId, setSelectedStaffMemberId] = useState<string>(
    () => {
      if (
        authenticatedActor?.authType === 'staff_pin' &&
        authenticatedActor.staffMemberId
      ) {
        return authenticatedActor.staffMemberId;
      }
      return '';
    }
  );

  const isBillingConfirmedActive = Boolean(
    billingStatusLoaded &&
    billingStatus?.active === true &&
    billingStatus?.active_session?.status === 'ACTIVE'
  );

  const handleSelectStaffMember = useCallback(
    (staffId: string) => {
      if (isPinAuthenticatedStaff && authenticatedActor?.staffMemberId) {
        setSelectedStaffMemberId(authenticatedActor.staffMemberId);
        return;
      }
      setSelectedStaffMemberId(staffId);
      try {
        if (staffId) {
          localStorage.setItem('sticky_pos_cashier_v1', staffId);
        } else {
          localStorage.removeItem('sticky_pos_cashier_v1');
        }
      } catch {
        // ignore storage errors
      }
    },
    [isPinAuthenticatedStaff, authenticatedActor?.staffMemberId]
  );

  const markBackendOnline = useCallback((serverNow?: string | null) => {
    const nowIso = new Date().toISOString();
    const skew = computeClockSkewMs(serverNow);
    setConnectivity((prev) => ({
      ...prev,
      status: getBrowserOnlineFlag() ? 'ONLINE' : 'OFFLINE',
      browserOnline: getBrowserOnlineFlag(),
      backendReachable: true,
      authExpired: false,
      lastCheckedAt: nowIso,
      lastHealthyAt: nowIso,
      serverClockSkewMs: skew.skewMs ?? prev.serverClockSkewMs,
      hasClockSkewWarning: serverNow ? skew.hasWarning : prev.hasClockSkewWarning,
      lastError: null,
    }));
  }, []);

  const markBackendUnavailable = useCallback((errorMsg?: string | null, authExpired = false) => {
    const browserOnline = getBrowserOnlineFlag();
    const nowIso = new Date().toISOString();
    if (authExpired) {
      setServerVerifiedStaffActor(null);
    }
    setConnectivity((prev) => ({
      ...prev,
      status: deriveConnectivityState({ browserOnline, backendReachable: false }),
      browserOnline,
      backendReachable: false,
      authExpired,
      lastCheckedAt: nowIso,
      lastError: errorMsg || (browserOnline ? 'Backend server unreachable.' : 'Internet connection is offline.'),
    }));
  }, []);

  const checkBackendConnectivity = useCallback(async (): Promise<ConnectivitySnapshot> => {
    const browserOnline = getBrowserOnlineFlag();
    if (!browserOnline) {
      const next: ConnectivitySnapshot = {
        ...connectivityRef.current,
        status: 'OFFLINE',
        browserOnline: false,
        backendReachable: false,
        lastCheckedAt: new Date().toISOString(),
        lastError: 'Internet connection is offline.',
      };
      setConnectivity(next);
      return next;
    }

    const probe = await probeBackendHealth();
    const nowIso = new Date().toISOString();
    const skew = computeClockSkewMs(probe.serverNow);
    const next: ConnectivitySnapshot = {
      status: deriveConnectivityState({
        browserOnline,
        backendReachable: probe.backendReachable,
      }),
      browserOnline,
      backendReachable: probe.backendReachable,
      authExpired: probe.authExpired,
      lastCheckedAt: nowIso,
      lastHealthyAt: probe.backendReachable ? nowIso : connectivityRef.current.lastHealthyAt,
      serverClockSkewMs: skew.skewMs ?? connectivityRef.current.serverClockSkewMs,
      hasClockSkewWarning: probe.serverNow
        ? skew.hasWarning
        : connectivityRef.current.hasClockSkewWarning,
      lastError: probe.backendReachable ? null : probe.error || 'Backend unavailable.',
    };
    setConnectivity(next);
    return next;
  }, []);

  const refreshBillingStatus = useCallback(async () => {
    setIsBillingLoading(true);

    const applyOfflineContinuityFallback = async (
      errMsg: string,
      authExpired: boolean
    ) => {
      setServerVerifiedStaffActor(null);
      markBackendUnavailable(errMsg, authExpired);
      let continuitySnapshot = authExpired ? null : lastConfirmedBillingRef.current;

      if (!authExpired && !continuitySnapshot && isIndexedDBAvailable()) {
        const cachedRes = await loadCachedSessionContext();
        const cached = cachedRes.data;
        // Fail closed: missing or mismatched store/staff identity must never be
        // inherited from another actor's cached session context. Also enforces the
        // documented 12-hour Staff session TTL against the snapshot's cachedAt.
        const cachedValidation = validateCachedSessionContext(cached, {
          storeId: authenticatedActor?.storeId ?? null,
          staffMemberId: authenticatedActor?.staffMemberId ?? null,
          requireStaffIdentity: isPinAuthenticatedStaff,
        });

        if (cached && cachedValidation.valid) {
          continuitySnapshot = {
            server_now: cached.cachedAt,
            store: { id: cached.storeId, name: 'Everytime Creamery' },
            terminal: {
              id: cached.terminalId,
              store_id: cached.storeId,
              terminal_number: cached.terminalNumber,
              device_name: cached.deviceName,
            },
            actor: {
              id: cached.actorId || cached.staffMemberId || '',
              full_name: authenticatedActor?.fullName || cached.staffMemberName || 'Counter Staff',
              role: authenticatedActor?.role || 'staff',
              cashier_code: authenticatedActor?.employeeCode || cached.cashierCode || null,
            },
            active: true,
            active_session: {
              session_id: cached.billingSessionId,
              store_id: cached.storeId,
              terminal_id: cached.terminalId,
              staff_member_id: cached.staffMemberId,
              staff_member_name: cached.staffMemberName,
              cashier_code: cached.cashierCode,
              started_at: cached.billingStartedAt,
              started_by: cached.actorId || cached.staffMemberId || '',
              started_by_name: cached.staffMemberName,
              status: 'ACTIVE',
              order_count: 0,
              sales_total_paise: 0,
            },
            previous_session: null,
            active_cashiers: [],
          };
        }
      }

      if (continuitySnapshot?.active_session) {
        lastConfirmedBillingRef.current = continuitySnapshot;
        setBillingStatus(continuitySnapshot);
        setBillingStatusLoaded(true);
        setBillingStatusError(null);
        setIsOfflineBillingContinuity(true);
      } else {
        if (authExpired) {
          lastConfirmedBillingRef.current = null;
          if (isIndexedDBAvailable()) {
            void clearCachedSessionContext();
          }
        }
        setIsOfflineBillingContinuity(false);
        setBillingStatus((prev) =>
          prev ? { ...prev, active: false, active_session: null } : null
        );
        setBillingStatusLoaded(false);
        setBillingStatusError(errMsg);
        if (!checkoutSubmittingRef.current && !checkoutErrorRef.current) {
          setIsPaymentPreviewOpen(false);
        }
      }
    };

    try {
      const res = await getCurrentBillingSessionAction();
      if (res && res.success && res.data) {
        const snapshot = res.data;
        markBackendOnline(snapshot.server_now);
        setBillingStatus(snapshot);
        setBillingStatusLoaded(true);
        setBillingStatusError(null);
        setIsOfflineBillingContinuity(false);
        const verifiedStaffActor: SyncActorContext | null = (() => {
          if (!authenticatedActor || authenticatedActor.role !== 'staff') {
            return null;
          }
          if (snapshot.actor?.role !== 'staff') {
            return null;
          }
          const verifiedStoreId = snapshot.store?.id || null;
          if (
            !verifiedStoreId ||
            !authenticatedActor.storeId ||
            authenticatedActor.storeId !== verifiedStoreId
          ) {
            return null;
          }
          if (authenticatedActor.authType === 'staff_pin') {
            if (
              !authenticatedActor.staffMemberId ||
              snapshot.actor?.id !== authenticatedActor.staffMemberId
            ) {
              return null;
            }
            return {
              storeId: verifiedStoreId,
              authType: 'staff_pin',
              staffMemberId: authenticatedActor.staffMemberId,
              actorId: authenticatedActor.staffMemberId,
              role: 'staff',
            };
          }
          if (authenticatedActor.authType === 'supabase') {
            const verifiedActorId = authenticatedActor.actorId || null;
            if (!verifiedActorId || snapshot.actor?.id !== verifiedActorId) {
              return null;
            }
            return {
              storeId: verifiedStoreId,
              authType: 'supabase',
              staffMemberId: null,
              actorId: verifiedActorId,
              role: 'staff',
            };
          }
          return null;
        })();
        setServerVerifiedStaffActor(verifiedStaffActor);
        if (snapshot.active && snapshot.active_session) {
          lastConfirmedBillingRef.current = snapshot;
          setBillingActivationWarning(null);
          if (isIndexedDBAvailable()) {
            void saveCachedSessionContext({
              storeId: snapshot.store.id,
              terminalId: snapshot.terminal.id,
              terminalNumber: snapshot.terminal.terminal_number,
              deviceName: snapshot.terminal.device_name,
              billingSessionId: snapshot.active_session.session_id,
              billingStartedAt: snapshot.active_session.started_at,
              staffMemberId: snapshot.active_session.staff_member_id,
              staffMemberName: snapshot.active_session.staff_member_name,
              cashierCode: snapshot.active_session.cashier_code,
              actorId: snapshot.actor?.id || null,
              authType: isPinAuthenticatedStaff ? 'staff_pin' : 'supabase',
            });
          }
        } else {
          lastConfirmedBillingRef.current = null;
          if (isIndexedDBAvailable()) {
            void clearCachedSessionContext();
          }
          if (!checkoutSubmittingRef.current && !checkoutErrorRef.current) {
            setIsPaymentPreviewOpen(false);
          }
          clearAllLiveCheckoutTokens();
        }

        const cashiers = snapshot.active_cashiers || [];
        setSelectedStaffMemberId((prev) => {
          if (isPinAuthenticatedStaff && authenticatedActor?.staffMemberId) {
            return authenticatedActor.staffMemberId;
          }
          let stored = prev;
          if (!stored) {
            try {
              stored = localStorage.getItem('sticky_pos_cashier_v1') || '';
            } catch {
              stored = '';
            }
          }
          if (stored && cashiers.some((c) => c.id === stored)) {
            return stored;
          }
          if (
            snapshot.active_session?.staff_member_id &&
            cashiers.some((c) => c.id === snapshot.active_session?.staff_member_id)
          ) {
            return snapshot.active_session.staff_member_id;
          }
          return cashiers[0]?.id || stored || '';
        });
      } else {
        const errMsg = res?.error || 'Unable to verify billing session status from server.';
        const errKind = classifySyncError(errMsg);
        await applyOfflineContinuityFallback(errMsg, errKind === 'auth_expired');
      }
    } catch (err: unknown) {
      const errMsg =
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message: unknown }).message)
          : 'Unable to verify billing session status from server.';
      const errKind = classifySyncError(errMsg);
      await applyOfflineContinuityFallback(errMsg, errKind === 'auth_expired');
    } finally {
      setIsBillingLoading(false);
    }
  }, [
    authenticatedActor,
    isPinAuthenticatedStaff,
    markBackendOnline,
    markBackendUnavailable,
  ]);

  useEffect(() => {
    void refreshBillingStatus();
  }, [refreshBillingStatus]);

  // Realtime sync + polling fallback for billing_sessions changes
  useEffect(() => {
    const channel = supabase
      .channel('staff-billing-session-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'billing_sessions' },
        () => {
          void refreshBillingStatus();
        }
      )
      .subscribe();

    return () => {
      try {
        supabase.removeChannel(channel);
      } catch {
        // ignore
      }
    };
  }, [refreshBillingStatus]);

  const hasRehydratedDraftsRef = useRef(false);
  const skipNextDraftPersistRef = useRef(false);

  // 1. Rehydrate active processing tickets, IndexedDB outbox, and sync counters on mount
  useEffect(() => {
    let cancelled = false;

    const rehydrate = async () => {
      try {
        // Restore active drafts synchronously first so initial empty #001 never overwrites storage during async IDB recovery
        let restoredDrafts = false;
        const saved = localStorage.getItem('active_pos_tickets_v1');
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed.tickets) && parsed.tickets.length > 0) {
            const sanitizedTickets = sanitizeRestoredDraftOrders(parsed.tickets);
            syncSessionTokenCounterFromOrders(sanitizedTickets);
            skipNextDraftPersistRef.current = true;
            setOrders(sanitizedTickets);
            if (parsed.activeOrderId) {
              setActiveOrderId(parsed.activeOrderId);
            }
            restoredDrafts = true;
            hasRehydratedDraftsRef.current = true;
          }
        }

        if (!isPinAuthenticatedStaff) {
          const storedCashier = localStorage.getItem('sticky_pos_cashier_v1') || '';
          if (storedCashier) {
            setSelectedStaffMemberId((prev) => prev || storedCashier);
          }
        }

        let history = loadOrderHistory();

        if (isIndexedDBAvailable()) {
          await recoverInterruptedSyncingTransactions();
          const [idbRes, lastSyncRes] = await Promise.all([
            getAllOfflineTransactionRecords(),
            loadSyncMetadata(LAST_SUCCESSFUL_SYNC_METADATA_KEY),
          ]);
          if (cancelled) return;

          if (lastSyncRes.ok && typeof lastSyncRes.data?.value === 'string') {
            setLastSuccessfulSyncAt(lastSyncRes.data.value);
          }

          if (!idbRes.ok) {
            // Fail closed: never treat an unreadable IndexedDB store as empty,
            // and never overwrite existing IndexedDB records from a stale localStorage mirror.
            setIsDegradedLocalStorage(true);
            setLocalPersistenceError(
              idbRes.error
                ? `Unable to read offline IndexedDB store (${idbRes.error}). Local storage recovery paused to protect existing records.`
                : 'Unable to read offline IndexedDB store. Local storage recovery paused to protect existing records.'
            );
          } else {
            const idbRecords = idbRes.data || [];
            const idbById = new Map(idbRecords.map((r) => [r.localId, r]));

            // Merge IndexedDB records into localStorage mirror non-destructively,
            // ensuring lifecycleState, requiresCashierSwitch, identity, and audit changes
            // stay synchronized even when syncStatus is unchanged (e.g. both SYNC_FAILED).
            const idbOrders = idbRecords.map(offlineRecordToPosOrder);
            const mirrorRes = syncIndexedDbRecordsToHistoryMirror(idbOrders);
            let mountMirrorError: string | null = null;
            if (mirrorRes.ok && mirrorRes.records) {
              history = mirrorRes.records;
            } else if (!mirrorRes.ok) {
              mountMirrorError = mirrorRes.quotaExceeded
                ? 'Warning: localStorage order history mirror storage is full. Durable IndexedDB records are preserved.'
                : mirrorRes.error ||
                  'Warning: failed to refresh local order history mirror. Durable IndexedDB records are preserved.';
              console.warn(
                'Staff POS mount order-history mirror refresh failed (non-fatal; durable IndexedDB preserved):',
                mountMirrorError
              );
            }

            // Recover any completed UUID orders present only in localStorage into IndexedDB
            // without inventing missing attribution, auto-finalizing, or discarding on failure.
            const recoveryRes = await recoverLocalStorageOrdersToIndexedDB(
              history,
              new Set(idbById.keys())
            );
            if (cancelled) return;
            if (recoveryRes.failed.length > 0) {
              const firstFailure = recoveryRes.failed[0];
              setIsDegradedLocalStorage(true);
              setLocalPersistenceError(
                `Failed to recover ${recoveryRes.failed.length} locally saved order(s) into IndexedDB (${firstFailure.error}). Order(s) remain in browser local storage and are not yet confirmed for automatic sync.`
              );
            } else {
              const verifiedIdbIds = new Set<string>([
                ...idbById.keys(),
                ...recoveryRes.importedIds,
              ]);
              const stillUnrecovered = hasUnrecoveredLocalStorageOrders(
                history,
                verifiedIdbIds
              );
              setIsDegradedLocalStorage(stillUnrecovered);
              if (mountMirrorError) {
                setLocalPersistenceError(mountMirrorError);
              } else if (stillUnrecovered) {
                setLocalPersistenceError(DEGRADED_LOCALSTORAGE_CHECKOUT_WARNING);
              } else {
                setLocalPersistenceError(null);
              }
            }

            history = loadOrderHistory();
          }
        } else if (hasUnrecoveredLocalStorageOrders(history, null)) {
          setIsDegradedLocalStorage(true);
          setLocalPersistenceError(DEGRADED_LOCALSTORAGE_CHECKOUT_WARNING);
        }

        if (isIndexedDBAvailable()) {
          await restoreTokenSeqWatermark();
        }

        if (history.length > 0) {
          const counts = summarizeOrderLifecycleCounts(history);
          setPendingSyncCount(counts.outboxPendingTotal);
          setPendingOwnerReviewCount(counts.pendingOwnerReview);
          setManualAttentionCount(counts.manualAttentionTotal);
          setSyncRequiresAuth(counts.authRequired > 0);

          const operationalHistory = history.filter((o) => !isLegacyLocalOnlyOrder(o));
          if (operationalHistory.length > 0) {
            syncSessionTokenCounterFromOrders(operationalHistory);
          }
        }

        if (!restoredDrafts && isIndexedDBAvailable()) {
          const idbDrafts = await loadDraftTicketsFromIndexedDB();
          if (!cancelled && idbDrafts.ok && idbDrafts.data && idbDrafts.data.tickets.length > 0) {
            const sanitizedTickets = sanitizeRestoredDraftOrders(idbDrafts.data.tickets);
            syncSessionTokenCounterFromOrders(sanitizedTickets);
            skipNextDraftPersistRef.current = true;
            setOrders(sanitizedTickets);
            if (idbDrafts.data.activeOrderId) {
              setActiveOrderId(idbDrafts.data.activeOrderId);
            }
            restoredDrafts = true;
          }
        }
        if (!restoredDrafts && !cancelled) {
          const mountedAt = new Date().toISOString();
          setOrders((prev) => {
            syncSessionTokenCounterFromOrders(prev);
            return prev.map((order) =>
              order.createdAt
                ? order
                : { ...order, createdAt: mountedAt, updatedAt: mountedAt }
            );
          });
        }
      } catch {
        // ignore mount rehydration non-fatal errors
      } finally {
        if (!cancelled) {
          hasRehydratedDraftsRef.current = true;
          setIsOutboxRehydrated(true);
        }
      }
    };

    void rehydrate();
    return () => {
      cancelled = true;
    };
  }, [
    isPinAuthenticatedStaff,
    authenticatedActor?.storeId,
    authenticatedActor?.authType,
    setIsDegradedLocalStorage,
    setLocalPersistenceError,
  ]);

  // 2. Persist active PROCESSING tickets to localStorage & IndexedDB on every mutation
  useEffect(() => {
    if (!hasRehydratedDraftsRef.current) {
      return;
    }
    if (skipNextDraftPersistRef.current) {
      skipNextDraftPersistRef.current = false;
      return;
    }
    const processingOnly = orders.filter((o) => o.status === 'PROCESSING');
    try {
      if (processingOnly.length > 0) {
        localStorage.setItem(
          'active_pos_tickets_v1',
          JSON.stringify({ tickets: processingOnly, activeOrderId })
        );
      }
    } catch {
      // ignore localStorage draft error if IDB backup succeeds
    }
    if (isIndexedDBAvailable() && processingOnly.length > 0) {
      void saveDraftTicketsToIndexedDB(processingOnly, activeOrderId);
    }
  }, [orders, activeOrderId]);

  // 3. Auto-purge completed orders from active queue after 60 seconds (1-minute auto-reset)
  useEffect(() => {
    const timer = setInterval(() => {
      setOrders((prev) => purgeExpiredCompletedOrders(prev, 60_000));
    }, 5_000);
    return () => clearInterval(timer);
  }, []);

  // Ensure activeOrderId always points to a valid order
  const activeOrder = useMemo(() => {
    const found = orders.find((o) => o.id === activeOrderId);
    return found || orders.find((o) => o.status === 'PROCESSING') || orders[0];
  }, [orders, activeOrderId]);

  // Dialog states
  const [variantItem, setVariantItem] = useState<MenuItem | null>(null);
  const [waffleItem, setWaffleItem] = useState<MenuItem | null>(null);
  const [isClearCartOpen, setIsClearCartOpen] = useState(false);
  const [isDiscountOpen, setIsDiscountOpen] = useState(false);
  const [isPaymentPreviewOpen, setIsPaymentPreviewOpen] = useState(false);
  const [isMobileCartOpen, setIsMobileCartOpen] = useState(false);
  const [cloudSyncError, setCloudSyncError] = useState<string | null>(null);
  const [syncRequiresAuth, setSyncRequiresAuth] = useState(false);
  const [pendingSyncCount, setPendingSyncCount] = useState<number>(0);
  const [pendingOwnerReviewCount, setPendingOwnerReviewCount] = useState<number>(0);
  const [isRetryingSync, setIsRetryingSync] = useState(false);

  // Phase 3.1 PWA Service Worker registration & checkout-safe update lifecycle
  const isCheckoutOperationActive = isPaymentPreviewOpen || isCheckoutSubmitting;
  const { pwaStatus, applyPendingUpdate } = usePwaLifecycle({
    isCheckoutActive: isCheckoutOperationActive,
  });
  const hasTriggeredInitialOnlineSyncRef = useRef(false);

  const refreshSyncCounters = useCallback(() => {
    const history = loadOrderHistory();
    const counts = summarizeOrderLifecycleCounts(history);
    setPendingSyncCount(counts.outboxPendingTotal);
    setPendingOwnerReviewCount(counts.pendingOwnerReview);
    setManualAttentionCount(counts.manualAttentionTotal);
    setSyncRequiresAuth(counts.authRequired > 0);
  }, []);

  /**
   * Reconciles confirmed DB orders into both IndexedDB and localStorage orderHistory
   * (e.g. after Owner approves a delayed offline order).
   */
  const handleHistoryReconciled = useCallback(async () => {
    refreshSyncCounters();
    if (!isIndexedDBAvailable()) return;
    try {
      const history = loadOrderHistory();
      const idbRes = await getAllOfflineTransactionRecords();
      const idbRecords = idbRes.data || [];
      for (const rec of idbRecords) {
        if (rec.state === 'COMPLETED') continue;
        const confirmed = history.find((h) => h.id === rec.localId && h.syncStatus === 'SYNCED');
        if (confirmed) {
          if (rec.state === 'MANUAL_REVIEW' || rec.state === 'SERVER_REJECTED') {
            if (rec.state === 'SERVER_REJECTED') {
              await transitionOfflineTransactionRecord(rec.localId, 'PENDING_SYNC');
            }
            await transitionOfflineTransactionRecord(rec.localId, 'SYNCING');
          }
          await transitionOfflineTransactionRecord(rec.localId, 'SERVER_CONFIRMED', {
            serverOrderId: confirmed.id,
            serverToken: confirmed.token,
            serverBusinessDate: confirmed.businessDate || rec.businessDate,
            serverReceivedAt: confirmed.syncedAt || new Date().toISOString(),
            lastError: null,
            lastErrorKind: null,
          });
          await transitionOfflineTransactionRecord(rec.localId, 'COMPLETED', {
            serverOrderId: confirmed.id,
          });
        }
      }
    } catch {
      // ignore background reconciliation errors
    }
  }, [refreshSyncCounters]);

  /**
   * Durably persists a completed/queued transaction to IndexedDB (primary when available)
   * and localStorage history mirror. Fails loudly if primary storage fails (e.g. quota exceeded)
   * so the POS never pretends an unsaved order is safe.
   */
  const persistOrderDurably = useCallback(
    async (
      order: PosOrder,
      targetState: TransactionLifecycleState,
      extra?: {
        serverToken?: string | null;
        serverBusinessDate?: string | null;
        serverReceivedAt?: string | null;
        serverReviewStatus?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | null;
        lastTimeoutUncertain?: boolean;
      }
    ): Promise<PersistOrderOutcome> => {
      const storeId =
        order.storeId || billingStatus?.store?.id || authenticatedActor?.storeId || null;
      const actorAuthType = authenticatedActor?.authType ?? null;
      const actorId = authenticatedActor?.actorId ?? null;
      const cashierId =
        order.cashierId ??
        (actorAuthType === 'supabase'
          ? actorId || billingStatus?.actor?.id || null
          : null);
      const outcome = await persistOrderDurablyLib({
        order,
        targetState,
        storeId,
        cashierId,
        authType: authenticatedActor?.authType ?? null,
        lastTimeoutUncertain: extra?.lastTimeoutUncertain ?? order.lastTimeoutUncertain,
        extra,
      });
      if (outcome.kind === 'failed' || outcome.kind === 'uncertain') {
        setLocalPersistenceError(outcome.error);
      } else if (outcome.kind === 'durable') {
        if (isDegradedLocalStorageRef.current) {
          // Do not clear degraded status merely because this new order saved durably:
          // verify no earlier actionable localStorage-only orders remain unrecovered.
          let stillUnrecovered = true;
          try {
            const idbCheck = await getAllOfflineTransactionRecords();
            if (idbCheck.ok) {
              const verifiedIdbIds = new Set(
                (idbCheck.data || []).map((r) => r.localId)
              );
              stillUnrecovered = hasUnrecoveredLocalStorageOrders(
                loadOrderHistory(),
                verifiedIdbIds
              );
            }
          } catch {
            stillUnrecovered = true;
          }

          if (stillUnrecovered) {
            setIsDegradedLocalStorage(true);
            setLocalPersistenceError(
              localPersistenceErrorRef.current ||
                DEGRADED_LOCALSTORAGE_CHECKOUT_WARNING
            );
          } else {
            setIsDegradedLocalStorage(false);
            setLocalPersistenceError(
              outcome.mirror === 'degraded' && outcome.warning
                ? outcome.warning
                : null
            );
          }
        } else {
          setIsDegradedLocalStorage(false);
          setLocalPersistenceError(
            outcome.mirror === 'degraded' && outcome.warning
              ? outcome.warning
              : null
          );
        }
      } else if (outcome.kind === 'fallback') {
        setIsDegradedLocalStorage(true);
        setLocalPersistenceError(
          outcome.warning || DEGRADED_LOCALSTORAGE_CHECKOUT_WARNING
        );
      }
      return outcome;
    },
    [
      authenticatedActor?.actorId,
      authenticatedActor?.authType,
      authenticatedActor?.storeId,
      billingStatus?.actor?.id,
      billingStatus?.store?.id,
      setIsDegradedLocalStorage,
      setLocalPersistenceError,
    ]
  );

  // Reconcile active PROCESSING drafts when authoritative Supabase catalog arrives:
  // - Only silently map exact legacy mock-to-DB ID aliases when prices are unchanged.
  // - Never silently alter item prices or totals; surface price/availability changes explicitly in Payment Preview.
  useEffect(() => {
    if (catalogSource !== 'supabase' || catalogItems.length === 0) return;

    setOrders((prev) =>
      prev.map((order) => {
        if (order.status !== 'PROCESSING' || order.items.length === 0) return order;
        const analysis = analyzeCartCatalogReconciliation(order, catalogItems);
        if (analysis.hasBlockingIssues || !analysis.changed) {
          return order;
        }
        const totals = recalculateOrderTotals(
          analysis.reconciledItems,
          order.discount,
          order.taxConfig
        );
        return {
          ...order,
          items: analysis.reconciledItems,
          ...totals,
          updatedAt: new Date().toISOString(),
        };
      })
    );
  }, [catalogSource, catalogItems]);

  // Keep pre-payment catalog reconciliation synchronized with the live active order and catalog
  useEffect(() => {
    if (!isPaymentPreviewOpen || checkoutSubmittingRef.current) return;
    if (catalogSource !== 'supabase' || catalogItems.length === 0) return;

    if (activeOrder && activeOrder.status === 'PROCESSING' && activeOrder.items.length > 0) {
      const analysis = analyzeCartCatalogReconciliation(activeOrder, catalogItems);
      setCatalogReconciliation(analysis.hasBlockingIssues ? analysis : null);
    } else {
      setCatalogReconciliation(null);
    }
  }, [catalogSource, catalogItems, isPaymentPreviewOpen, activeOrder]);

  const handleRetryPendingSync = useCallback(
    async (
      specificOrderId?: string,
      options?: { force?: boolean }
    ): Promise<boolean> => {
      const forceRetry = options?.force !== false;
      setIsRetryingSync(true);
      try {
        let liveCatalogItems = catalogItems;
        let liveCatalogAuth = catalogSource === 'supabase';
        if (typeof navigator === 'undefined' || navigator.onLine) {
          const refreshed = await refreshCatalog();
          if (refreshed && refreshed.items.length > 0) {
            liveCatalogItems = refreshed.items;
            liveCatalogAuth = true;
          }
        }

        const actorContext: SyncActorContext = {
          storeId: billingStatus?.store?.id || authenticatedActor?.storeId || null,
          authType: authenticatedActor?.authType ?? null,
          staffMemberId:
            isPinAuthenticatedStaff && authenticatedActor?.staffMemberId
              ? authenticatedActor.staffMemberId
              : null,
          actorId:
            authenticatedActor?.actorId ?? billingStatus?.actor?.id ?? null,
          role: authenticatedActor?.role ?? null,
        };

        const useIdb = isIndexedDBAvailable();
        const fallbackDeps = useIdb
          ? undefined
          : {
            loadTransactions: async (): Promise<OfflineTransactionRecord[]> => {
              const history = loadOrderHistory();
              return history
                .filter((o) => !isLegacyLocalOnlyOrder(o) && o.status === 'COMPLETED')
                .map((o) =>
                  buildOfflineTransactionRecord({
                    order: o,
                    state: mapOrderToLifecycleState(o),
                    storeId: o.storeId ?? null,
                    cashierId: o.cashierId ?? null,
                    authType:
                      o.cashierAuthType !== undefined
                        ? o.cashierAuthType
                        : o.cashierId
                          ? 'supabase'
                          : o.staffMemberId
                            ? 'staff_pin'
                            : null,
                  })
                );
            },
            transitionTransaction: async (
              localId: string,
              nextState: TransactionLifecycleState,
              patch?: Partial<
                Omit<
                  OfflineTransactionRecord,
                  'localId' | 'idempotencyKey' | 'schemaVersion' | 'state'
                >
              >
            ): Promise<OfflineTransactionRecord | null> => {
              const current = loadOrderHistory().find((o) => o.id === localId);
              if (!current) return null;
              assertValidTransactionTransition(
                mapOrderToLifecycleState(current),
                nextState,
                localId
              );
              const mergedAudit = mergeManualReviewAuditEntries(
                current.manualReviewAudit,
                patch?.manualReviewAudit
              );
              const applyAuditToHistory = () => {
                if (!mergedAudit) return;
                const withAudit = loadOrderHistory().map((o) =>
                  o.id === localId
                    ? {
                      ...o,
                      manualReviewAudit: mergedAudit,
                    }
                    : o
                );
                saveOrderHistoryWithStatus(withAudit);
              };
              if (nextState === 'COMPLETED' || nextState === 'SERVER_CONFIRMED') {
                const tokenStr = patch?.serverToken || current.token;
                const parts = tokenStr.split('-');
                const seqNum = parseInt(parts[1] || '', 10);
                markOrderSyncedInHistory(localId, {
                  ...(parts.length === 2 && Number.isFinite(seqNum)
                    ? { token_terminal: parts[0], token_seq: seqNum }
                    : {}),
                  business_date: patch?.serverBusinessDate || current.businessDate,
                });
                applyAuditToHistory();
              } else if (nextState === 'PENDING_OWNER_REVIEW') {
                markOrderPendingOwnerReviewInHistory(localId, {
                  business_date: patch?.serverBusinessDate || current.businessDate,
                  server_received_at: patch?.serverReceivedAt ?? null,
                });
                applyAuditToHistory();
              } else if (nextState === 'SERVER_REJECTED') {
                if (patch?.serverReviewStatus === 'REJECTED') {
                  markOrderRejectedInHistory(
                    localId,
                    patch?.lastError || 'Rejected by owner.'
                  );
                } else {
                  markOrderSyncFailedInHistory(
                    localId,
                    patch?.lastError || 'Rejected by server.',
                    patch?.lastErrorKind || 'validation'
                  );
                }
                applyAuditToHistory();
              } else if (
                nextState === 'RETRYABLE_FAILURE' ||
                nextState === 'MANUAL_REVIEW'
              ) {
                if (patch?.serverReviewStatus === 'REJECTED') {
                  markOrderRejectedInHistory(
                    localId,
                    patch?.lastError || 'Rejected by owner.'
                  );
                  applyAuditToHistory();
                } else {
                  const updated = loadOrderHistory().map((o) =>
                    o.id === localId
                      ? {
                        ...o,
                        syncStatus: 'SYNC_FAILED' as const,
                        lifecycleState: nextState,
                        syncError: patch?.lastError || 'Sync failed.',
                        syncErrorKind: patch?.lastErrorKind || 'validation',
                        syncRequiresAuth: Boolean(patch?.requiresAuth),
                        ...(patch?.retryMetadata
                          ? {
                            syncRetryCount: patch.retryMetadata.attemptCount,
                            nextRetryAt: patch.retryMetadata.nextRetryAt,
                            lastTimeoutUncertain: patch.retryMetadata.lastTimeoutUncertain,
                          }
                          : {}),
                        ...(patch?.requiresCashierSwitch !== undefined
                          ? { requiresCashierSwitch: Boolean(patch.requiresCashierSwitch) }
                          : {}),
                        ...(mergedAudit ? { manualReviewAudit: mergedAudit } : {}),
                      }
                      : o
                  );
                  saveOrderHistoryWithStatus(updated);
                }
              } else if (nextState === 'SYNCING' || nextState === 'PENDING_SYNC') {
                const updated = loadOrderHistory().map((o) =>
                  o.id === localId
                    ? {
                      ...o,
                      syncStatus: 'PENDING_SYNC' as const,
                      lifecycleState: nextState,
                      ...(patch?.requiresAuth !== undefined
                        ? { syncRequiresAuth: Boolean(patch.requiresAuth) }
                        : {}),
                      ...(patch?.lastError !== undefined
                        ? { syncError: patch.lastError }
                        : {}),
                      ...(patch?.lastErrorKind !== undefined
                        ? { syncErrorKind: patch.lastErrorKind ?? undefined }
                        : {}),
                      ...(patch?.retryMetadata
                        ? {
                          syncRetryCount: patch.retryMetadata.attemptCount,
                          nextRetryAt: patch.retryMetadata.nextRetryAt,
                          lastTimeoutUncertain: patch.retryMetadata.lastTimeoutUncertain,
                        }
                        : {}),
                      requiresCashierSwitch:
                        patch?.requiresCashierSwitch !== undefined
                          ? Boolean(patch.requiresCashierSwitch)
                          : o.requiresCashierSwitch,
                      ...(mergedAudit ? { manualReviewAudit: mergedAudit } : {}),
                    }
                    : o
                );
                saveOrderHistoryWithStatus(updated);
              }
              const updatedOrder = loadOrderHistory().find((o) => o.id === localId);
              return updatedOrder
                ? buildOfflineTransactionRecord({
                  order: updatedOrder,
                  state: nextState,
                  storeId: updatedOrder.storeId ?? null,
                  cashierId: updatedOrder.cashierId ?? null,
                  authType:
                    updatedOrder.cashierAuthType !== undefined
                      ? updatedOrder.cashierAuthType
                      : updatedOrder.cashierId
                        ? 'supabase'
                        : updatedOrder.staffMemberId
                          ? 'staff_pin'
                          : null,
                })
                : null;
            },
            recordLastSyncAt: async (iso: string) => {
              setLastSuccessfulSyncAt(iso);
            },
          };

        const batch = await runOfflineSyncBatch({
          actor: actorContext,
          catalogItems: liveCatalogItems,
          catalogIsAuthoritative: liveCatalogAuth,
          specificOrderId,
          force: forceRetry,
          deps: fallbackDeps,
        });

        // Mirror IDB states back into orderHistory
        if (useIdb) {
          const idbRes = await getAllOfflineTransactionRecords();
          if (idbRes.ok) {
            const records = (idbRes.data || []).map(offlineRecordToPosOrder);
            const mirrorRes = syncIndexedDbRecordsToHistoryMirror(records);
            if (!mirrorRes.ok) {
              setLocalPersistenceError(
                mirrorRes.quotaExceeded
                  ? 'Warning: localStorage order history mirror storage is full. Durable IndexedDB records are preserved.'
                  : mirrorRes.error ||
                    'Warning: failed to refresh local order history mirror. Durable IndexedDB records are preserved.'
              );
            } else if (
              !isDegradedLocalStorageRef.current &&
              localPersistenceErrorRef.current?.includes('order history mirror')
            ) {
              setLocalPersistenceError(null);
            }
          }
        }

        if (batch.lastSuccessfulSyncAt) {
          setLastSuccessfulSyncAt(batch.lastSuccessfulSyncAt);
        }

        if (batch.authExpired) {
          // A MANUAL_REVIEW order that still carries an auth requirement can never
          // be submitted again, and the ordinary relogin clear excludes
          // MANUAL_REVIEW by design. Do not send Staff into a sign-in loop: report
          // it as Owner investigation instead of an expired session.
          const blockedOrder = specificOrderId
            ? loadOrderHistory().find((o) => o.id === specificOrderId)
            : undefined;
          if (
            blockedOrder &&
            mapOrderToLifecycleState(blockedOrder) === 'MANUAL_REVIEW'
          ) {
            const ownerMsg =
              'This order requires Owner investigation. Its authentication restriction cannot be cleared by signing in again.';
            setSyncRequiresAuth(false);
            setCloudSyncError(ownerMsg);
            markBackendOnline();
            refreshSyncCounters();
            return false;
          }
          setSyncRequiresAuth(true);
          const authErr =
            batch.results.find((r) => r.outcome === 'AUTH_REQUIRED')?.error ||
            'Authentication session expired.';
          setCloudSyncError(authErr);
          markBackendUnavailable(authErr, true);
        } else if (batch.retryableFailureCount > 0) {
          const netErr =
            batch.results.find((r) => r.outcome === 'RETRYABLE_FAILURE')?.error ||
            'Network unavailable during sync.';
          setCloudSyncError(netErr);
          setSyncRequiresAuth(false);
          markBackendUnavailable(netErr, false);
        } else if (batch.manualReviewCount > 0) {
          const revErr =
            batch.results.find(
              (r) =>
                r.outcome === 'MANUAL_REVIEW' ||
                r.outcome === 'SKIPPED_ACTOR_MISMATCH'
            )?.error || 'Order requires manual attention.';
          setCloudSyncError(revErr);
          setSyncRequiresAuth(false);
          if (
            classifySyncError(revErr) === 'network' ||
            isUncertainTimeoutError(revErr)
          ) {
            markBackendUnavailable(revErr, false);
          } else {
            markBackendOnline();
          }
          if (/billing session inactive|billing is currently stopped/i.test(revErr)) {
            setBillingFeedback({ type: 'error', message: revErr });
            void refreshBillingStatus();
          }
        } else if (batch.pendingOwnerReviewCount > 0) {
          setCloudSyncError(
            `${batch.pendingOwnerReviewCount} offline order(s) await owner review before inclusion in finalized sales.`
          );
          setSyncRequiresAuth(false);
          markBackendOnline();
        } else if (batch.syncedCount > 0) {
          setCloudSyncError(null);
          setSyncRequiresAuth(false);
          markBackendOnline();
        }

        refreshSyncCounters();
        if (
          billingStatusLoaded &&
          (batch.syncedCount > 0 || batch.pendingOwnerReviewCount > 0)
        ) {
          void refreshBillingStatus();
        }

        return (
          batch.totalEligible > 0 &&
          batch.retryableFailureCount === 0 &&
          batch.manualReviewCount === 0 &&
          !batch.authExpired &&
          batch.pendingOwnerReviewCount === 0
        );
      } finally {
        setIsRetryingSync(false);
      }
    },
    [
      authenticatedActor?.actorId,
      authenticatedActor?.authType,
      authenticatedActor?.role,
      authenticatedActor?.staffMemberId,
      authenticatedActor?.storeId,
      billingStatus?.actor?.id,
      billingStatus?.store?.id,
      billingStatusLoaded,
      catalogItems,
      catalogSource,
      isPinAuthenticatedStaff,
      markBackendOnline,
      markBackendUnavailable,
      refreshBillingStatus,
      refreshCatalog,
      refreshSyncCounters,
      setLocalPersistenceError,
    ]
  );

  // Task 1.3 (A4): Clear stale authentication requirements ONLY after BOTH initial
  // outbox rehydration (including interrupted SYNCING recovery) AND server-verified
  // Staff session confirmation complete. Strictly scoped to the verified Staff identity.
  // The localStorage mirror follows only ids the durable store cleared, and a
  // failed write is never reported as a successful clear. A busy sync lock is
  // retried when the in-flight sync finishes (isRetryingSync), never by polling.
  // If another tab owns the shared lock, the attempt stays pending and is retried
  // after that tab broadcasts SYNC_BATCH_COMPLETED, but only after this tab
  // re-verifies the Staff actor and store with the server.
  useEffect(() => {
    if (!isOutboxRehydrated || !serverVerifiedStaffActor || isRetryingSync) {
      if (!serverVerifiedStaffActor) {
        // Logged out or unverified actor: a pending retry must never survive.
        pendingStaleAuthClearRetryRef.current = false;
        staleAuthClearRetryAttemptsRef.current = 0;
        refreshActorForStaleAuthClearRef.current = false;
      }
      return;
    }

    let cancelled = false;
    const clearStaleAuth = async () => {
      try {
        if (refreshActorForStaleAuthClearRef.current) {
          // The retry must run on a freshly verified actor, never on a stale
          // in-memory snapshot. The refreshed actor re-runs this effect.
          refreshActorForStaleAuthClearRef.current = false;
          await refreshBillingStatus();
          return;
        }
        let clearedAny = false;
        let mirrorClearedIds: string[] = [];
        let durableClearSucceeded = true;
        const useIdb = isIndexedDBAvailable();

        if (useIdb) {
          const clearRes = await clearStaleAuthRequirementsAfterStaffRelogin({
            actor: serverVerifiedStaffActor,
            serverVerified: true,
          });
          if (cancelled) return;
          if (!clearRes.executed || clearRes.failed) {
            // The durable clear did not happen: never clear the mirror ahead of it.
            durableClearSucceeded = false;
            if (!clearRes.executed && !clearRes.failed) {
              // Another tab holds the shared sync lock. Keep a bounded pending
              // retry that is triggered by that tab's batch-completion broadcast.
              pendingStaleAuthClearRetryRef.current = true;
            } else {
              // A real failure is reported, not silently retried.
              pendingStaleAuthClearRetryRef.current = false;
              staleAuthClearRetryAttemptsRef.current = 0;
            }
            if (clearRes.failed) {
              setLocalPersistenceError(
                clearRes.error ||
                  'Failed to clear stale authentication requirements in offline storage.'
              );
            }
          } else {
            pendingStaleAuthClearRetryRef.current = false;
            staleAuthClearRetryAttemptsRef.current = 0;
            mirrorClearedIds = clearRes.clearedIds;
            for (const rec of clearRes.updatedRecords) {
              const mirrorWrite = addOrderToHistoryWithStatus(
                offlineRecordToPosOrder(rec)
              );
              if (!mirrorWrite.ok) {
                durableClearSucceeded = false;
                setLocalPersistenceError(
                  mirrorWrite.quotaExceeded
                    ? 'Warning: localStorage mirror quota full. Pending offline orders keep their authentication requirement until storage is freed.'
                    : mirrorWrite.error ||
                      'Failed to update the local order history mirror.'
                );
              }
            }
          }
        }

        if (durableClearSucceeded) {
          const mirrorRes = clearStaleAuthRequirementsInOrderHistory(
            serverVerifiedStaffActor,
            {
              serverVerified: true,
              ...(useIdb ? { onlyOrderIds: mirrorClearedIds } : {}),
            }
          );
          if (cancelled) return;
          if (!mirrorRes.ok) {
            durableClearSucceeded = false;
            setLocalPersistenceError(
              mirrorRes.quotaExceeded
                ? 'Warning: localStorage mirror quota full. Pending offline orders keep their authentication requirement until storage is freed.'
                : mirrorRes.error ||
                  'Failed to update the local order history mirror.'
            );
          } else if (mirrorRes.clearedIds.length > 0) {
            clearedAny = true;
          }
        }

        if (durableClearSucceeded && mirrorClearedIds.length > 0) {
          clearedAny = true;
        }

        if (clearedAny && !cancelled) {
          setCloudSyncError((prev) =>
            prev && classifySyncError(prev) === 'auth_expired' ? null : prev
          );
          refreshSyncCounters();
        }
        if (cancelled) return;
        // A local (non-IDB) mirror clear is the durable path in that mode, so a
        // successful mirror clear also resolves the pending retry.
        if (!useIdb && durableClearSucceeded) {
          pendingStaleAuthClearRetryRef.current = false;
          staleAuthClearRetryAttemptsRef.current = 0;
        }
      } catch (err) {
        // Storage failure is reported, never hidden: the banner and counters keep
        // reflecting the still-durable authentication requirement.
        setLocalPersistenceError(
          err instanceof Error
            ? err.message
            : 'Failed to clear stale authentication requirements.'
        );
      }
    };

    void clearStaleAuth();
    return () => {
      cancelled = true;
    };
  }, [
    isOutboxRehydrated,
    serverVerifiedStaffActor,
    isRetryingSync,
    staleAuthClearRetrySignal,
    refreshBillingStatus,
    refreshSyncCounters,
    setLocalPersistenceError,
  ]);

  // A different, logged-out, or unauthenticated Staff actor must never inherit a
  // pending stale-auth clear retry from the previous session.
  const staleAuthActorKey = `${authenticatedActor?.authType ?? ''}:${
    authenticatedActor?.actorId ?? ''
  }:${authenticatedActor?.staffMemberId ?? ''}:${
    authenticatedActor?.storeId ?? ''
  }`;
  useEffect(() => {
    pendingStaleAuthClearRetryRef.current = false;
    staleAuthClearRetryAttemptsRef.current = 0;
    refreshActorForStaleAuthClearRef.current = false;
  }, [staleAuthActorKey]);

  // Automatically monitor connectivity, recover on reconnect, listen to multi-tab broadcasts,
  // and schedule bounded exponential-backoff retries when backend is available.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleOnline = () => {
      void (async () => {
        const snap = await checkBackendConnectivity();
        if (snap.status === 'ONLINE' && !snap.authExpired) {
          await refreshBillingStatus();
          await refreshCatalog();
          const history = loadOrderHistory();
          const hasAutoSyncOrders = history.some(
            (o) =>
              !isLegacyLocalOnlyOrder(o) &&
              o.status === 'COMPLETED' &&
              !o.syncRequiresAuth &&
              o.syncErrorKind !== 'auth_expired' &&
              isAutoSyncEligibleState(mapOrderToLifecycleState(o))
          );
          if (hasAutoSyncOrders) {
            await handleRetryPendingSync(undefined, { force: false });
          }
        }
      })();
    };

    const handleOffline = () => {
      markBackendUnavailable('Internet connection lost (browser offline).', false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    const unsubscribeBroadcast = subscribeToSyncBroadcasts((msg) => {
      // Another tab finished a sync batch and released the shared lock. If this
      // tab's relogin clear was skipped because that lock was busy, re-verify the
      // actor and retry a bounded number of times. No timers, no polling.
      if (
        msg.type === 'SYNC_BATCH_COMPLETED' &&
        pendingStaleAuthClearRetryRef.current &&
        staleAuthClearRetryAttemptsRef.current < MAX_STALE_AUTH_CLEAR_RETRIES
      ) {
        staleAuthClearRetryAttemptsRef.current += 1;
        refreshActorForStaleAuthClearRef.current = true;
        setStaleAuthClearRetrySignal((n) => n + 1);
      }
      if (isIndexedDBAvailable()) {
        void getAllOfflineTransactionRecords().then((res) => {
          if (res.ok) {
            const records = (res.data || []).map(offlineRecordToPosOrder);
            const mirrorRes = syncIndexedDbRecordsToHistoryMirror(records);
            if (!mirrorRes.ok) {
              setLocalPersistenceError(
                mirrorRes.quotaExceeded
                  ? 'Warning: localStorage order history mirror storage is full. Durable IndexedDB records are preserved.'
                  : mirrorRes.error ||
                    'Warning: failed to refresh local order history mirror. Durable IndexedDB records are preserved.'
              );
            } else if (
              !isDegradedLocalStorageRef.current &&
              localPersistenceErrorRef.current?.includes('order history mirror')
            ) {
              setLocalPersistenceError(null);
            }
          }
          refreshSyncCounters();
        });
      } else {
        refreshSyncCounters();
      }
    });

    // Periodic health probe in live browser sessions (skipped under Vitest unit tests)
    const isTestEnv =
      typeof process !== 'undefined' && Boolean(process.env?.VITEST);
    const healthTimer = isTestEnv
      ? null
      : setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        void checkBackendConnectivity().then((snap) => {
          if (snap.status === 'ONLINE' && !snap.authExpired) {
            const history = loadOrderHistory();
            const hasAutoSyncOrders = history.some(
              (o) =>
                !isLegacyLocalOnlyOrder(o) &&
                o.status === 'COMPLETED' &&
                !o.syncRequiresAuth &&
                o.syncErrorKind !== 'auth_expired' &&
                isAutoSyncEligibleState(mapOrderToLifecycleState(o))
            );
            if (hasAutoSyncOrders && !isRetryingSync) {
              void handleRetryPendingSync(undefined, { force: false });
            }
          }
        });
      }, 30_000);

    // Bounded exponential-backoff scheduled retry for retryable failures when online
    let backoffTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    if (
      !isTestEnv &&
      connectivity.status === 'ONLINE' &&
      !connectivity.authExpired &&
      !isRetryingSync
    ) {
      const scheduleFromHistoryOrIdb = async () => {
        let nextRetryMs: number | null = null;
        if (isIndexedDBAvailable()) {
          const res = await getAllOfflineTransactionRecords();
          for (const rec of res.data || []) {
            if (
              (rec.state === 'RETRYABLE_FAILURE' || rec.state === 'PENDING_SYNC') &&
              !rec.requiresAuth &&
              rec.lastErrorKind !== 'auth_expired' &&
              (rec.retryMetadata.attemptCount || 0) < 10 &&
              rec.retryMetadata.nextRetryAt
            ) {
              const t = Date.parse(rec.retryMetadata.nextRetryAt);
              if (!Number.isNaN(t)) {
                nextRetryMs = nextRetryMs === null ? t : Math.min(nextRetryMs, t);
              }
            }
          }
        } else {
          for (const ord of loadOrderHistory()) {
            if (
              !isLegacyLocalOnlyOrder(ord) &&
              ord.nextRetryAt &&
              (ord.syncRetryCount || 0) < 10 &&
              !ord.syncRequiresAuth &&
              ord.syncErrorKind !== 'auth_expired' &&
              isAutoSyncEligibleState(mapOrderToLifecycleState(ord))
            ) {
              const t = Date.parse(ord.nextRetryAt);
              if (!Number.isNaN(t)) {
                nextRetryMs = nextRetryMs === null ? t : Math.min(nextRetryMs, t);
              }
            }
          }
        }
        if (cancelled || nextRetryMs === null) return;
        const waitMs = Math.max(500, Math.min(120_000, nextRetryMs - Date.now()));
        backoffTimer = setTimeout(() => {
          void handleRetryPendingSync(undefined, { force: false });
        }, waitMs);
      };
      void scheduleFromHistoryOrIdb();
    }

    return () => {
      cancelled = true;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      unsubscribeBroadcast();
      if (healthTimer) clearInterval(healthTimer);
      if (backoffTimer) clearTimeout(backoffTimer);
    };
  }, [
    checkBackendConnectivity,
    connectivity.authExpired,
    connectivity.status,
    handleRetryPendingSync,
    isRetryingSync,
    markBackendUnavailable,
    refreshBillingStatus,
    refreshCatalog,
    refreshSyncCounters,
    setLocalPersistenceError,
  ]);

  // After a cold offline recovery reload into the live authenticated Staff POS,
  // automatically trigger a single idempotent sync pass once connectivity is verified.
  useEffect(() => {
    const isTestEnv =
      typeof process !== 'undefined' && Boolean(process.env?.VITEST);
    if (isTestEnv || hasTriggeredInitialOnlineSyncRef.current) return;
    if (
      !isOutboxRehydrated ||
      pendingSyncCount <= 0 ||
      !billingStatusLoaded ||
      connectivity.authExpired ||
      isRetryingSync ||
      !getBrowserOnlineFlag()
    ) {
      return;
    }

    const history = loadOrderHistory();
    const hasAutoSyncOrders = history.some(
      (o) =>
        !isLegacyLocalOnlyOrder(o) &&
        o.status === 'COMPLETED' &&
        !o.syncRequiresAuth &&
        o.syncErrorKind !== 'auth_expired' &&
        isAutoSyncEligibleState(mapOrderToLifecycleState(o))
    );
    if (!hasAutoSyncOrders) {
      return;
    }

    hasTriggeredInitialOnlineSyncRef.current = true;
    void (async () => {
      const snap = await checkBackendConnectivity();
      if (snap.status === 'ONLINE' && !snap.authExpired) {
        await handleRetryPendingSync(undefined, { force: false });
      }
    })();
  }, [
    billingStatusLoaded,
    checkBackendConnectivity,
    connectivity.authExpired,
    handleRetryPendingSync,
    isOutboxRehydrated,
    isRetryingSync,
    pendingSyncCount,
    syncRequiresAuth,
  ]);

  // Products for currently selected category (dynamic live catalog)
  const categoryProducts = useMemo(() => {
    return getItemsByCategory(activeCategoryId);
  }, [activeCategoryId, getItemsByCategory]);

  // Filtered products based on search query
  const displayedProducts = useMemo(() => {
    const trimmed = searchQuery.trim().toLowerCase();
    if (!trimmed) return categoryProducts;
    return categoryProducts.filter((p) => p.name.toLowerCase().includes(trimmed));
  }, [categoryProducts, searchQuery]);

  // New Order Handler
  const handleNewOrder = () => {
    if (checkoutSubmittingRef.current) return;
    // If the active order is currently empty and in PROCESSING, do not create duplicate empty order
    if (activeOrder.status === 'PROCESSING' && activeOrder.items.length === 0) {
      return;
    }

    // Check if there is an existing empty PROCESSING order to reuse
    const existingEmptyProcessing = orders.find(
      (o) => o.status === 'PROCESSING' && o.items.length === 0
    );
    if (existingEmptyProcessing) {
      setCheckoutError(null);
      setCatalogReconciliation(null);
      setActiveOrderId(existingEmptyProcessing.id);
      return;
    }

    // Create a new independent working order with next sequential token
    const newOrder = createNewPosOrder();
    setCheckoutError(null);
    setCatalogReconciliation(null);
    setOrders((prev) => [...prev, newOrder]);
    setActiveOrderId(newOrder.id);
  };

  // Order Selection
  const handleSelectOrder = (orderId: string) => {
    if (checkoutSubmittingRef.current) return;
    setCheckoutError(null);
    setCatalogReconciliation(null);
    setActiveOrderId(orderId);
  };

  // Keep any open variant/waffle dialog synchronized with live catalog updates
  const liveVariantItem = useMemo(() => {
    if (!variantItem) return null;
    return catalogItems.find((i) => i.id === variantItem.id) ?? variantItem;
  }, [variantItem, catalogItems]);

  const liveWaffleItem = useMemo(() => {
    if (!waffleItem) return null;
    return catalogItems.find((i) => i.id === waffleItem.id) ?? waffleItem;
  }, [waffleItem, catalogItems]);

  // Product Selection Router
  const handleSelectProduct = (item: MenuItem) => {
    // Completed orders are read-only; block mutations while checkout is submitting
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) {
      return;
    }

    const selectableVariants = getSelectableVariantsForProduct(item, activeCategoryId);
    const isWaffleWithAddOns =
      item.interactionType === 'waffle_scoop' ||
      (item.categoryId === 'waffle' && (item.addOns?.length ?? 0) > 0);

    if (isWaffleWithAddOns) {
      setWaffleItem(item);
      return;
    }

    if (selectableVariants.length > 0) {
      setVariantItem(item);
      return;
    }

    // Legacy mock single-scoop gelato cup (85ml direct add in Gelato/Frequent tabs)
    if (item.categoryId === 'gelato' && item.interactionType === 'gelato_sizes') {
      pendingCheckoutAttemptRef.current.delete(activeOrder.id);
      invalidateLiveCheckoutToken(activeOrder.id);
      setOrders((prev) =>
        prev.map((o) =>
          o.id === activeOrder.id
            ? addItemToOrder(o, {
              productId: item.id,
              productName: item.name,
              variantId: '85ml',
              variantLabel: '85ml',
              unitPricePaise: item.basePricePaise,
              quantity: 1,
            })
            : o
        )
      );
      return;
    }

    // Direct add to active order (products without variants)
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    invalidateLiveCheckoutToken(activeOrder.id);
    setOrders((prev) =>
      prev.map((o) =>
        o.id === activeOrder.id
          ? addItemToOrder(o, {
            productId: item.id,
            productName: item.name,
            unitPricePaise: item.basePricePaise,
            quantity: 1,
          })
          : o
      )
    );
  };

  // Universal Product Variant Selected (validated strictly against product's active variants)
  const handleConfirmProductVariant = (
    item: MenuItem,
    variantId: string,
    _variantLabel: string,
    _pricePaise: number
  ) => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    const latestItem = catalogItems.find((i) => i.id === item.id) ?? item;
    const resolvedVariant = resolveProductVariantSelection(
      latestItem,
      variantId,
      activeCategoryId
    );
    if (!resolvedVariant) {
      return;
    }
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    invalidateLiveCheckoutToken(activeOrder.id);

    setOrders((prev) =>
      prev.map((o) =>
        o.id === activeOrder.id
          ? addItemToOrder(o, {
            productId: latestItem.id,
            productName: latestItem.name,
            variantId: resolvedVariant.id,
            variantLabel: resolvedVariant.label,
            unitPricePaise: resolvedVariant.pricePaise,
            quantity: 1,
          })
          : o
      )
    );
  };

  // Waffle Option Selected (supports both add-on-only waffles and waffles with variants)
  const handleConfirmWaffleOption = (
    item: MenuItem,
    addOnId: string,
    addOnLabel: string,
    totalPricePaise: number,
    selectedVariant?: MenuItemVariant
  ) => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    const latestItem = catalogItems.find((i) => i.id === item.id) ?? item;
    const selectableVariants = getSelectableVariantsForProduct(latestItem, activeCategoryId);

    let resolvedVariant: MenuItemVariant | null = null;
    if (selectableVariants.length > 0) {
      resolvedVariant = resolveProductVariantSelection(
        latestItem,
        selectedVariant?.id,
        activeCategoryId
      );
      if (!resolvedVariant) {
        return;
      }
    }

    const allowedAddOns = latestItem.addOns || WAFFLE_SCOOP_OPTIONS;
    const matchedAddOn = allowedAddOns.find((a) => a.id === addOnId);
    const addonPricePaise = matchedAddOn ? matchedAddOn.pricePaise : 0;
    const effectiveUnitPricePaise = resolvedVariant
      ? resolvedVariant.pricePaise + addonPricePaise
      : matchedAddOn
        ? latestItem.basePricePaise + addonPricePaise
        : totalPricePaise;

    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    invalidateLiveCheckoutToken(activeOrder.id);

    setOrders((prev) =>
      prev.map((o) =>
        o.id === activeOrder.id
          ? addItemToOrder(o, {
            productId: latestItem.id,
            productName: latestItem.name,
            variantId: resolvedVariant?.id,
            variantLabel: resolvedVariant?.label,
            addOnId,
            addOnLabel: addOnId === 'scoop-none' ? undefined : matchedAddOn?.label ?? addOnLabel,
            unitPricePaise: effectiveUnitPricePaise,
            quantity: 1,
          })
          : o
      )
    );
  };

  // Quantity Steppers
  const handleIncreaseQuantity = (lineId: string) => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    const item = activeOrder.items.find((i) => i.lineId === lineId);
    if (!item) return;
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    invalidateLiveCheckoutToken(activeOrder.id);

    setOrders((prev) =>
      prev.map((o) =>
        o.id === activeOrder.id
          ? updateOrderItemQuantity(o, lineId, item.quantity + 1)
          : o
      )
    );
  };

  const handleDecreaseQuantity = (lineId: string) => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    const item = activeOrder.items.find((i) => i.lineId === lineId);
    if (!item) return;
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    invalidateLiveCheckoutToken(activeOrder.id);

    setOrders((prev) =>
      prev.map((o) =>
        o.id === activeOrder.id
          ? updateOrderItemQuantity(o, lineId, item.quantity - 1)
          : o
      )
    );
  };

  const handleRemoveItem = (lineId: string) => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    invalidateLiveCheckoutToken(activeOrder.id);
    setOrders((prev) =>
      prev.map((o) => (o.id === activeOrder.id ? removeOrderItem(o, lineId) : o))
    );
  };

  const handleClearCart = () => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    invalidateLiveCheckoutToken(activeOrder.id);
    setOrders((prev) =>
      prev.map((o) => (o.id === activeOrder.id ? clearOrderItems(o) : o))
    );
  };

  const handleApplyDiscount = (discount: DiscountConfig) => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    invalidateLiveCheckoutToken(activeOrder.id);
    setOrders((prev) =>
      prev.map((o) => (o.id === activeOrder.id ? applyOrderDiscount(o, discount) : o))
    );
  };

  const selectedCashierObj = useMemo(() => {
    const cashiers = billingStatus?.active_cashiers || [];
    return cashiers.find((c) => c.id === selectedStaffMemberId) || null;
  }, [billingStatus, selectedStaffMemberId]);

  // Close payment preview dialog immediately if billing ceases to be confirmed ACTIVE,
  // unless checkout is currently submitting or displaying a server rejection message.
  useEffect(() => {
    if (
      !isBillingConfirmedActive &&
      isPaymentPreviewOpen &&
      !isCheckoutSubmitting &&
      !checkoutError
    ) {
      setIsPaymentPreviewOpen(false);
    }
  }, [isBillingConfirmedActive, isPaymentPreviewOpen, isCheckoutSubmitting, checkoutError]);

  const finalizeTicketAndAdvance = useCallback((completedOrderId: string) => {
    pendingCheckoutAttemptRef.current.delete(completedOrderId);
    invalidateLiveCheckoutToken(completedOrderId);
    const otherProcessing = ordersRef.current.filter(
      (o) => o.id !== completedOrderId && o.status === 'PROCESSING'
    );
    const existingEmpty = otherProcessing.find((o) => o.items.length === 0);
    const nextOrder = existingEmpty ?? createNewPosOrder();

    setOrders((prev) => {
      const remaining = prev.filter(
        (o) => o.id !== completedOrderId && o.status === 'PROCESSING'
      );
      if (remaining.some((o) => o.id === nextOrder.id)) {
        return remaining;
      }
      return [...remaining, nextOrder];
    });

    setActiveOrderId(nextOrder.id);
    setCheckoutError(null);
    setCatalogReconciliation(null);
    setIsPaymentPreviewOpen(false);
  }, []);

  const activeOrderIdForToken = activeOrder.id;

  const handleClosePaymentPreview = useCallback(() => {
    if (checkoutSubmittingRef.current) return;
    invalidateLiveCheckoutToken(activeOrderIdForToken);
    setIsPaymentPreviewOpen(false);
    setCheckoutError(null);
    setCatalogReconciliation(null);
  }, [activeOrderIdForToken, setCheckoutError, setIsPaymentPreviewOpen]);

  const handlePaymentDetailsChanged = useCallback(() => {
    invalidateLiveCheckoutToken(activeOrderIdForToken);
  }, [activeOrderIdForToken]);

  const handleAcceptPriceChanges = useCallback(() => {
    if (checkoutSubmittingRef.current || !catalogReconciliation) return;
    const targetOrderId = activeOrder.id;
    const { reconciledItems } = catalogReconciliation;
    pendingCheckoutAttemptRef.current.delete(targetOrderId);
    invalidateLiveCheckoutToken(targetOrderId);

    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== targetOrderId || o.status === 'COMPLETED') return o;
        const totals = recalculateOrderTotals(reconciledItems, o.discount, o.taxConfig);
        return {
          ...o,
          items: reconciledItems,
          ...totals,
          updatedAt: new Date().toISOString(),
        };
      })
    );
    setCatalogReconciliation(null);
    setCheckoutError(null);
  }, [activeOrder.id, catalogReconciliation]);

  const handleRemoveUnavailableItems = useCallback(() => {
    if (checkoutSubmittingRef.current || !catalogReconciliation) return;
    const targetOrderId = activeOrder.id;
    const unresolvedLineIds = new Set(
      catalogReconciliation.unresolvedItems.map((u) => u.item.lineId)
    );
    pendingCheckoutAttemptRef.current.delete(targetOrderId);
    invalidateLiveCheckoutToken(targetOrderId);

    const currentOrder = ordersRef.current.find((o) => o.id === targetOrderId);
    const remainingItems = (currentOrder?.items || []).filter(
      (it) => !unresolvedLineIds.has(it.lineId)
    );

    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== targetOrderId || o.status === 'COMPLETED') return o;
        const filtered = o.items.filter((it) => !unresolvedLineIds.has(it.lineId));
        const totals = recalculateOrderTotals(filtered, o.discount, o.taxConfig);
        return {
          ...o,
          items: filtered,
          ...totals,
          updatedAt: new Date().toISOString(),
        };
      })
    );
    setCatalogReconciliation(null);
    setCheckoutError(null);
    if (remainingItems.length === 0) {
      setIsPaymentPreviewOpen(false);
    }
  }, [activeOrder.id, catalogReconciliation]);

  const handleOpenPaymentPreview = () => {
    if (checkoutSubmittingRef.current) return;
    if (isBillingLoading && !billingStatusLoaded) {
      setBillingFeedback({
        type: 'error',
        message:
          'Verifying billing session status. Please wait before proceeding to payment.',
      });
      return;
    }
    if (!billingStatusLoaded || !billingStatus) {
      setBillingFeedback({
        type: 'error',
        message:
          billingStatusError ||
          'Billing session status is unavailable. Refresh billing status or sign in again before proceeding to payment.',
      });
      return;
    }
    if (!isBillingConfirmedActive) {
      setBillingFeedback({
        type: 'error',
        message:
          'Billing is currently closed. Checkout is blocked until an active billing session is confirmed by the server.',
      });
      return;
    }

    setCheckoutError(null);
    setCatalogReconciliation(null);

    if (catalogSource === 'supabase' && catalogItems.length > 0) {
      const analysis = analyzeCartCatalogReconciliation(activeOrder, catalogItems);
      if (analysis.hasBlockingIssues) {
        setCatalogReconciliation(analysis);
      }
    }

    setIsPaymentPreviewOpen(true);

    // Trigger authoritative catalog verification in background so price/stock changes
    // are surfaced before the cashier accepts payment from the customer.
    if (typeof navigator === 'undefined' || navigator.onLine) {
      void refreshCatalog();
    }
  };

  // Workflow: Server-Confirmed Payment Checkout with Payment-Bound Live Authorization
  // Never clears the cart or closes the dialog before the server confirms completion.
  const handleConfirmPayment = async (
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number,
    paymentDetails?: PaymentConfirmationDetails
  ): Promise<void> => {
    // 1. Synchronous duplicate-submission lock (blocks rapid double-clicks even within the same tick)
    if (checkoutSubmittingRef.current) return;

    const targetOrder = ordersRef.current.find((o) => o.id === activeOrder.id) || activeOrder;
    if (!targetOrder || targetOrder.items.length === 0) return;

    if (!isBillingConfirmedActive) {
      const errMsg = isBillingLoading
        ? 'Checkout rejected: Billing status is still loading.'
        : !billingStatusLoaded
          ? billingStatusError ||
          'Checkout rejected: Billing session status could not be verified from server.'
          : 'Billing session inactive: Billing is currently STOPPED. Start a billing session first.';
      setBillingFeedback({
        type: 'error',
        message: errMsg,
      });
      setCheckoutError(formatCheckoutError(errMsg, 'validation'));
      return;
    }

    const paymentCheck = normalizeAndValidatePayments(
      paymentDetails?.payments,
      method,
      targetOrder.totalPaise,
      paymentDetails?.upiUtr ?? null
    );
    if (!paymentCheck.valid) {
      setCheckoutError(formatCheckoutError(paymentCheck.error, 'validation'));
      return;
    }

    const cashRequiredPaise = paymentCheck.payments
      .filter((p) => p.method === 'cash')
      .reduce((sum, p) => sum + p.amount_paise, 0);
    const isSingleCashTender =
      paymentCheck.payments.length === 1 && paymentCheck.payments[0].method === 'cash';

    if (cashRequiredPaise > 0 && (isSingleCashTender || tenderedPaise !== undefined)) {
      if (
        typeof tenderedPaise !== 'number' ||
        !Number.isInteger(tenderedPaise) ||
        tenderedPaise < cashRequiredPaise
      ) {
        const errMsg =
          isSingleCashTender
            ? 'Cash tendered must be greater than or equal to the final payable amount.'
            : 'Cash tendered amount must be greater than or equal to the cash payable amount.';
        setCheckoutError(formatCheckoutError(errMsg, 'validation'));
        return;
      }
      if (
        changePaise !== undefined &&
        (!Number.isInteger(changePaise) || changePaise !== tenderedPaise - cashRequiredPaise)
      ) {
        setCheckoutError(formatCheckoutError('Cash change amount does not match tendered cash.', 'validation'));
        return;
      }
    }

    checkoutSubmittingRef.current = true;
    setIsCheckoutSubmitting(true);
    setCheckoutError(null);
    setCatalogReconciliation(null);

    const existingAttempt = pendingCheckoutAttemptRef.current.get(targetOrder.id);

    try {
      // 2. Validate prices & availability against the latest authoritative catalog before submitting
      //    (Skip pre-check only on idempotent network retries of an already-attempted order so the
      //     server can return the exact idempotent record if the first request already committed.)
      let orderForSubmission = targetOrder;

      if (!existingAttempt) {
        let authoritativeCatalog: MenuItem[] | null =
          catalogSource === 'supabase' && catalogItems.length > 0 ? catalogItems : null;

        if (typeof navigator === 'undefined' || navigator.onLine) {
          const refreshed = await refreshCatalog();
          if (refreshed && refreshed.items.length > 0) {
            authoritativeCatalog = refreshed.items;
          }
        }

        if (authoritativeCatalog && authoritativeCatalog.length > 0) {
          const analysis = analyzeCartCatalogReconciliation(targetOrder, authoritativeCatalog);
          if (analysis.hasBlockingIssues) {
            // Stop checkout and show the cashier the exact price/availability difference
            invalidateLiveCheckoutToken(targetOrder.id);
            setCatalogReconciliation(analysis);
            return;
          }
          if (analysis.changed) {
            // Legacy mock-to-DB ID alias with identical prices and total
            const totals = recalculateOrderTotals(
              analysis.reconciledItems,
              targetOrder.discount,
              targetOrder.taxConfig
            );
            orderForSubmission = {
              ...targetOrder,
              items: analysis.reconciledItems,
              ...totals,
            };
          }
        }
      }

      // 3. Build deterministic attempt metadata (reused across idempotent network retries)
      const attemptMeta = existingAttempt ?? {
        completedAt: new Date().toISOString(),
        terminalId: billingStatus?.terminal?.id || null,
        billingSessionId: billingStatus?.active_session?.session_id || null,
        staffMemberId:
          selectedStaffMemberId ||
          billingStatus?.active_session?.staff_member_id ||
          null,
        staffMemberName:
          selectedCashierObj?.full_name ||
          billingStatus?.active_session?.staff_member_name ||
          null,
      };

      const persistedPayments =
        Array.isArray(paymentDetails?.payments) && paymentDetails.payments.length > 0
          ? paymentCheck.payments.map((p) => ({
            method: p.method,
            amountPaise: p.amount_paise,
            upiUtr: p.upi_utr,
          }))
          : undefined;
      const singleUpiUtr =
        paymentCheck.payments.length === 1 && paymentCheck.payments[0].method === 'upi'
          ? paymentCheck.payments[0].upi_utr
          : null;

      const completedOrder = completeOrderPayment(
        orderForSubmission,
        method,
        tenderedPaise,
        changePaise,
        attemptMeta.completedAt,
        persistedPayments || singleUpiUtr
          ? { upiUtr: singleUpiUtr, payments: persistedPayments }
          : undefined
      );

      const candidateOrder: PosOrder = {
        ...completedOrder,
        storeId: billingStatus?.store?.id || authenticatedActor?.storeId || null,
        terminalId: attemptMeta.terminalId,
        billingSessionId: attemptMeta.billingSessionId,
        cashierId:
          authenticatedActor?.authType === 'supabase'
            ? authenticatedActor.actorId || billingStatus?.actor?.id || null
            : null,
        staffMemberId: attemptMeta.staffMemberId,
        staffMemberName: attemptMeta.staffMemberName,
        syncStatus: 'PENDING_SYNC',
        syncError: null,
        lastSyncAttemptAt: new Date().toISOString(),
      };

      // Record attempt metadata right before calling the server so thrown network timeouts preserve it
      pendingCheckoutAttemptRef.current.set(targetOrder.id, attemptMeta);

      // 3B. Acquire or reuse an in-memory-only payment-bound live checkout authorization token
      //     (never stored in localStorage; bound to exact cart, discount, payment methods, split, and UPI UTR).
      const bindingFingerprint = computeOrderCheckoutFingerprint(
        orderForSubmission,
        paymentCheck.payments,
        {
          terminalId: attemptMeta.terminalId,
          billingSessionId: attemptMeta.billingSessionId,
          staffMemberId: attemptMeta.staffMemberId,
        }
      );

      let liveCheckoutToken =
        getValidLiveCheckoutToken(targetOrder.id, bindingFingerprint)?.token ?? null;

      if (!liveCheckoutToken && typeof prepareLiveCheckout === 'function') {
        const prepRes = await prepareLiveCheckout(
          orderForSubmission,
          method,
          candidateOrder.tenderedPaise,
          candidateOrder.changePaise,
          paymentDetails?.payments,
          {
            ...(singleUpiUtr ? { upiUtr: singleUpiUtr } : {}),
            ...(attemptMeta.terminalId ? { terminalId: attemptMeta.terminalId } : {}),
            ...(attemptMeta.billingSessionId
              ? { billingSessionId: attemptMeta.billingSessionId }
              : {}),
            ...(attemptMeta.staffMemberId
              ? { staffMemberId: attemptMeta.staffMemberId }
              : {}),
          }
        );

        if (!prepRes.success || !prepRes.token) {
          const prepErr = prepRes.error || 'Failed to authorize live checkout on server.';
          let prepKind = classifySyncError(prepErr);
          if (prepKind === 'unknown' && typeof navigator !== 'undefined' && navigator.onLine === false) {
            prepKind = 'network';
          }
          if (prepKind === 'network') {
            setCheckoutError(formatCheckoutError(prepErr, 'network'));
            setCloudSyncError(prepErr);
            setSyncRequiresAuth(false);
            return;
          }
          pendingCheckoutAttemptRef.current.delete(targetOrder.id);
          invalidateLiveCheckoutToken(targetOrder.id);
          const formattedPrep = formatCheckoutError(prepErr, prepKind);
          setCheckoutError(formattedPrep);
          setCloudSyncError(prepErr);
          setSyncRequiresAuth(prepKind === 'auth_expired');
          if (formattedPrep.isBillingStopped) {
            setBillingFeedback({ type: 'error', message: formattedPrep.message });
            void refreshBillingStatus();
          }
          return;
        }

        const nowIso = prepRes.serverNow || new Date().toISOString();
        const expiresIso =
          prepRes.expiresAt || new Date(Date.now() + 120_000).toISOString();
        setLiveCheckoutToken({
          token: prepRes.token,
          authorizationId: prepRes.data?.authorization_id ?? null,
          orderId: targetOrder.id,
          payloadHash: prepRes.payloadHash || '',
          fingerprint: bindingFingerprint,
          issuedAt: nowIso,
          expiresAt: expiresIso,
          billingSessionId: attemptMeta.billingSessionId,
          terminalId: attemptMeta.terminalId,
        });
        liveCheckoutToken = prepRes.token;
      }

      const syncOptions =
        attemptMeta.terminalId ||
          attemptMeta.billingSessionId ||
          attemptMeta.staffMemberId ||
          singleUpiUtr ||
          liveCheckoutToken
          ? {
            ...(attemptMeta.terminalId ? { terminalId: attemptMeta.terminalId } : {}),
            ...(attemptMeta.billingSessionId
              ? { billingSessionId: attemptMeta.billingSessionId }
              : {}),
            ...(attemptMeta.staffMemberId
              ? { staffMemberId: attemptMeta.staffMemberId }
              : {}),
            ...(singleUpiUtr ? { upiUtr: singleUpiUtr } : {}),
            ...(liveCheckoutToken
              ? { liveCheckoutToken, submissionMode: 'LIVE' as const }
              : {}),
          }
          : undefined;

      // 4. Await authoritative server confirmation via secure checkout RPC
      const res = await pushOrderToDatabase(
        candidateOrder,
        method,
        candidateOrder.tenderedPaise,
        candidateOrder.changePaise,
        paymentDetails?.payments,
        syncOptions
      );

      if (res.success) {
        markBackendOnline();
        // 4A. Delayed Owner Review branch (original session stopped while order was in flight)
        if (
          res.delayedReview ||
          res.data?.delayed_review === true ||
          res.data?.status === 'PENDING_OWNER_REVIEW' ||
          res.data?.review_status === 'PENDING_REVIEW' ||
          res.data?.review_status === 'REJECTED'
        ) {
          const isRejected =
            res.reviewStatus === 'REJECTED' ||
            res.data?.review_status === 'REJECTED';
          const reason =
            res.rejectionReason ||
            res.data?.rejection_reason ||
            'Rejected by owner during delayed offline order review.';
          const persistRes = await persistOrderDurably(
            {
              ...candidateOrder,
              syncStatus: isRejected ? 'REJECTED' : 'PENDING_OWNER_REVIEW',
              delayedReviewStatus: isRejected ? 'REJECTED' : 'PENDING_REVIEW',
              syncError: isRejected ? `Owner Rejected: ${reason}` : 'Awaiting Owner Review.',
            },
            isRejected ? 'SERVER_REJECTED' : 'PENDING_OWNER_REVIEW',
            {
              serverBusinessDate: res.data?.business_date ?? candidateOrder.businessDate ?? null,
              serverReceivedAt: res.data?.server_received_at ?? new Date().toISOString(),
              serverReviewStatus: isRejected ? 'REJECTED' : 'PENDING_REVIEW',
            }
          );
          if (persistRes.kind === 'failed' || persistRes.kind === 'uncertain') {
            setCheckoutError(formatCheckoutError(persistRes.error, 'unknown'));
            return;
          }
          if (isRejected) {
            markOrderRejectedInHistory(candidateOrder.id, reason);
            setCloudSyncError(`Order ${candidateOrder.token} rejected by owner: ${reason}`);
          } else {
            markOrderPendingOwnerReviewInHistory(candidateOrder.id, res.data);
            setCloudSyncError(
              `Order ${candidateOrder.token} awaits owner review because its original billing session was already stopped.`
            );
          }
          setSyncRequiresAuth(false);
          refreshSyncCounters();
          if (billingStatusLoaded) {
            void refreshBillingStatus();
          }
          finalizeTicketAndAdvance(targetOrder.id);
          return;
        }

        // 4B. Server-confirmed COMPLETED checkout: persist durably and reset the completed ticket
        const confirmedSyncedAt =
          typeof res.data?.server_received_at === 'string'
            ? res.data.server_received_at
            : new Date().toISOString();
        const serverToken =
          res.data?.token_terminal && res.data?.token_seq
            ? `${res.data.token_terminal}-${String(res.data.token_seq).padStart(3, '0')}`
            : candidateOrder.token;
        const persistRes = await persistOrderDurably(
          {
            ...candidateOrder,
            token: serverToken,
            syncStatus: 'SYNCED',
            syncedAt: confirmedSyncedAt,
          },
          'COMPLETED',
          {
            serverToken,
            serverBusinessDate: res.data?.business_date ?? candidateOrder.businessDate ?? null,
            serverReceivedAt: confirmedSyncedAt,
          }
        );
        if (persistRes.kind === 'failed' || persistRes.kind === 'uncertain') {
          setCheckoutError(formatCheckoutError(persistRes.error, 'unknown'));
          return;
        }
        markOrderSyncedInHistory(candidateOrder.id, res.data);
        setLastSuccessfulSyncAt(confirmedSyncedAt);
        setCloudSyncError(null);
        setSyncRequiresAuth(false);
        refreshSyncCounters();
        if (billingStatusLoaded) {
          void refreshBillingStatus();
        }
        finalizeTicketAndAdvance(targetOrder.id);
        return;
      }

      // 5. Server rejection or network failure — preserve cart and keep payment dialog open
      const rawErr = res.error || 'Failed to confirm order on server.';
      let kind = classifySyncError(rawErr);
      if (kind === 'unknown' && typeof navigator !== 'undefined' && navigator.onLine === false) {
        kind = 'network';
      }

      if (kind === 'network') {
        markBackendUnavailable(rawErr, false);
        setCheckoutError(formatCheckoutError(rawErr, 'network'));
        setCloudSyncError(rawErr);
        setSyncRequiresAuth(false);
        return;
      }

      // Server validation or auth rejection — clear attempt metadata & invalidate token so cashier can correct & re-authorize
      pendingCheckoutAttemptRef.current.delete(targetOrder.id);
      invalidateLiveCheckoutToken(targetOrder.id);
      const formatted = formatCheckoutError(rawErr, kind);
      setCheckoutError(formatted);
      setCloudSyncError(rawErr);
      setSyncRequiresAuth(kind === 'auth_expired');

      if (formatted.isBillingStopped) {
        setBillingFeedback({
          type: 'error',
          message: formatted.message,
        });
        void refreshBillingStatus();
      }

      if (
        (formatted.isPriceMismatch || formatted.isAvailabilityIssue) &&
        (typeof navigator === 'undefined' || navigator.onLine)
      ) {
        void refreshCatalog().then((refreshed) => {
          if (!refreshed || refreshed.items.length === 0) return;
          const latestOrder = ordersRef.current.find((o) => o.id === targetOrder.id);
          if (!latestOrder || latestOrder.status !== 'PROCESSING') return;
          const analysis = analyzeCartCatalogReconciliation(latestOrder, refreshed.items);
          if (analysis.hasBlockingIssues) {
            setCatalogReconciliation(analysis);
          }
        });
      }
    } catch (err: unknown) {
      // Transport exception (e.g., lost HTTP response / request timeout after server commit)
      const rawErr =
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message: unknown }).message)
          : 'Unexpected network error while confirming checkout.';
      let kind = classifySyncError(rawErr);
      if (kind === 'unknown') {
        kind = 'network';
      }

      if (kind === 'network') {
        markBackendUnavailable(rawErr, false);
        setCheckoutError(formatCheckoutError(rawErr, 'network'));
        setCloudSyncError(rawErr);
        setSyncRequiresAuth(false);
      } else {
        pendingCheckoutAttemptRef.current.delete(targetOrder.id);
        setCheckoutError(formatCheckoutError(rawErr, kind));
        setCloudSyncError(rawErr);
        setSyncRequiresAuth(kind === 'auth_expired');
      }
    } finally {
      checkoutSubmittingRef.current = false;
      setIsCheckoutSubmitting(false);
    }
  };

  // Explicit offline fallback or proactive offline save — durably persists to IndexedDB first.
  // Never persists any live checkout token; offline sync routes fail-closed to Owner review.
  const handleQueueOfflineOrder = async (
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number,
    paymentDetails?: PaymentConfirmationDetails
  ) => {
    if (checkoutSubmittingRef.current) return;
    if (checkoutError?.kind !== 'network' && connectivityRef.current.status === 'ONLINE') {
      return;
    }

    const targetOrder = ordersRef.current.find((o) => o.id === activeOrder.id) || activeOrder;
    if (!targetOrder || targetOrder.items.length === 0 || targetOrder.totalPaise <= 0) return;

    const singleUtr = method === 'UPI' ? paymentDetails?.upiUtr ?? null : null;
    const candidatePayments =
      Array.isArray(paymentDetails?.payments) && paymentDetails.payments.length > 0
        ? paymentDetails.payments
        : [
          {
            method,
            amountPaise: targetOrder.totalPaise,
            upiUtr: singleUtr,
          },
        ];

    const offlinePaymentCheck = normalizeAndValidatePayments(
      candidatePayments,
      method,
      targetOrder.totalPaise
    );
    if (!offlinePaymentCheck.valid) {
      setCloudSyncError(offlinePaymentCheck.error || 'Invalid payment details for offline queue.');
      return;
    }

    const cashRequiredPaise = offlinePaymentCheck.payments
      .filter((p) => p.method === 'cash')
      .reduce((sum, p) => sum + p.amount_paise, 0);
    const isSingleCashOfflineTender =
      offlinePaymentCheck.payments.length === 1 && offlinePaymentCheck.payments[0].method === 'cash';
    if (cashRequiredPaise > 0 && (isSingleCashOfflineTender || tenderedPaise !== undefined)) {
      if (
        typeof tenderedPaise !== 'number' ||
        !Number.isInteger(tenderedPaise) ||
        tenderedPaise < cashRequiredPaise
      ) {
        setCloudSyncError('Cash tendered amount must be greater than or equal to the cash payable amount.');
        return;
      }
      if (
        changePaise !== undefined &&
        (!Number.isInteger(changePaise) || changePaise !== tenderedPaise - cashRequiredPaise)
      ) {
        setCloudSyncError('Cash change amount does not match tendered cash.');
        return;
      }
    }

    invalidateLiveCheckoutToken(targetOrder.id);

    const existingAttemptMeta = pendingCheckoutAttemptRef.current.get(targetOrder.id);
    const attemptMeta = existingAttemptMeta ?? {
      completedAt: new Date().toISOString(),
      terminalId: billingStatus?.terminal?.id || null,
      billingSessionId: billingStatus?.active_session?.session_id || null,
      staffMemberId:
        selectedStaffMemberId ||
        billingStatus?.active_session?.staff_member_id ||
        null,
      staffMemberName:
        selectedCashierObj?.full_name ||
        billingStatus?.active_session?.staff_member_name ||
        null,
    };

    const persistedOfflinePayments = offlinePaymentCheck.payments.map((p) => ({
      method: p.method,
      amountPaise: p.amount_paise,
      upiUtr: p.upi_utr,
    }));
    const firstNormalizedUtr =
      persistedOfflinePayments.find((p) => p.method === 'upi' && p.upiUtr)?.upiUtr ?? null;

    const completedOrder = completeOrderPayment(
      targetOrder,
      method,
      tenderedPaise,
      changePaise,
      attemptMeta.completedAt,
      persistedOfflinePayments.length > 1 || firstNormalizedUtr
        ? {
          upiUtr: firstNormalizedUtr,
          payments: persistedOfflinePayments,
        }
        : undefined
    );

    const hadNetworkFailure = checkoutError?.kind === 'network';
    const hasUncertainLiveAttempt = hadNetworkFailure || Boolean(existingAttemptMeta);
    const offlineQueuedOrder: PosOrder = {
      ...completedOrder,
      storeId: billingStatus?.store?.id || authenticatedActor?.storeId || null,
      terminalId: attemptMeta.terminalId,
      billingSessionId: attemptMeta.billingSessionId,
      cashierId:
        authenticatedActor?.authType === 'supabase'
          ? authenticatedActor.actorId || billingStatus?.actor?.id || null
          : null,
      staffMemberId: attemptMeta.staffMemberId,
      staffMemberName: attemptMeta.staffMemberName,
      syncStatus: hadNetworkFailure ? 'SYNC_FAILED' : 'PENDING_SYNC',
      lifecycleState: hadNetworkFailure ? 'RETRYABLE_FAILURE' : 'PENDING_SYNC',
      lastTimeoutUncertain: hasUncertainLiveAttempt,
      syncError:
        cloudSyncError ||
        (hadNetworkFailure
          ? 'Queued offline while server connection was unavailable.'
          : !isIndexedDBAvailable()
            ? DEGRADED_LOCALSTORAGE_CHECKOUT_WARNING
            : 'Saved locally in offline mode — awaiting synchronization.'),
      syncErrorKind: 'network',
      syncRequiresAuth: false,
      lastSyncAttemptAt: new Date().toISOString(),
    };

    const persistRes = await persistOrderDurably(
      offlineQueuedOrder,
      hadNetworkFailure ? 'RETRYABLE_FAILURE' : 'PENDING_SYNC',
      { lastTimeoutUncertain: hasUncertainLiveAttempt }
    );
    if (persistRes.kind === 'failed' || persistRes.kind === 'uncertain') {
      // Fail loudly: do NOT clear cart or close payment dialog if local persistence failed!
      setCheckoutError(
        formatCheckoutError(
          persistRes.error || 'Failed to save transaction to local storage.',
          'unknown'
        )
      );
      return;
    }

    refreshSyncCounters();
    finalizeTicketAndAdvance(targetOrder.id);
  };

  const headerStaffName = useMemo(() => {
    if (isPinAuthenticatedStaff && authenticatedActor) {
      return `${authenticatedActor.fullName}${authenticatedActor.employeeCode ? ` (${authenticatedActor.employeeCode})` : ''
        }`;
    }
    if (selectedCashierObj) {
      return `${selectedCashierObj.full_name} (${selectedCashierObj.cashier_code})`;
    }
    if (billingStatus?.active_session?.staff_member_name) {
      const code = billingStatus.active_session.cashier_code;
      return `${billingStatus.active_session.staff_member_name}${code ? ` (${code})` : ''}`;
    }
    if (billingStatus?.actor?.full_name) {
      return billingStatus.actor.full_name;
    }
    return 'Unassigned Cashier';
  }, [isPinAuthenticatedStaff, authenticatedActor, selectedCashierObj, billingStatus]);

  return (
    <div className="h-full max-h-full flex flex-col gap-2 overflow-hidden select-none">
      {/* 1. Main POS Compact Header */}
      <PosHeader
        activeOrderToken={activeOrder.token}
        activeOrderStatus={activeOrder.status}
        onNewOrder={handleNewOrder}
        onOpenOrderHistory={() => setIsOrderHistoryOpen(true)}
        staffName={headerStaffName}
        terminalNumber={billingStatus?.terminal?.terminal_number || '01'}
        staffAuthType={authenticatedActor?.authType}
      />

      {/* 1B. Read-Only Automatic Billing Session Status Bar */}
      <BillingSessionBar
        billingStatus={billingStatus}
        isLoading={isBillingLoading}
        statusLoaded={billingStatusLoaded}
        statusError={billingStatusError}
        activationWarning={billingActivationWarning}
        selectedStaffMemberId={selectedStaffMemberId}
        lockCashierSelection={isPinAuthenticatedStaff}
        onSelectStaffMember={handleSelectStaffMember}
        onRefreshStatus={refreshBillingStatus}
        feedback={billingFeedback}
        onClearFeedback={() => setBillingFeedback(null)}
      />

      {/* 1C. Connectivity, Offline Outbox & Sync Telemetry Bar */}
      <OfflineSyncStatusBar
        connectivity={connectivity}
        pendingCount={pendingSyncCount}
        manualAttentionCount={manualAttentionCount}
        pendingOwnerReviewCount={pendingOwnerReviewCount}
        isSyncing={isRetryingSync}
        lastSuccessfulSyncAt={lastSuccessfulSyncAt}
        terminalNumber={billingStatus?.terminal?.terminal_number || '01'}
        isOfflineBillingContinuity={isOfflineBillingContinuity}
        persistenceError={localPersistenceError}
        isDegradedStorage={isDegradedLocalStorage}
        offlineShellReady={pwaStatus.offlineShellReady}
        authRequiredOffline={syncRequiresAuth}
        updateAvailable={pwaStatus.updateAvailable}
        isUpdateDeferred={pwaStatus.updateDeferred || isCheckoutOperationActive}
        updateDeferredReason={
          pwaStatus.updateDeferredReason ||
          (isCheckoutOperationActive
            ? 'Update deferred while payment checkout is active.'
            : null)
        }
        onApplyUpdate={() => void applyPendingUpdate()}
        onSyncNow={() => void handleRetryPendingSync()}
        onCheckConnection={() => void checkBackendConnectivity()}
        onOpenOrderHistory={() => setIsOrderHistoryOpen(true)}
      />

      {/* 2. Order Management Area: Active Processing Orders Queue */}
      <OrderManagementBar
        orders={orders}
        activeOrderId={activeOrderId}
        onSelectOrder={handleSelectOrder}
      />

      {(cloudSyncError || pendingSyncCount > 0 || pendingOwnerReviewCount > 0) && (
        <div
          role="alert"
          className={`shrink-0 px-3 py-2 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${syncRequiresAuth
            ? 'bg-red-50 dark:bg-red-950/45 border-red-200 dark:border-red-800/70 text-red-900 dark:text-red-200'
            : 'bg-amber-50 dark:bg-amber-950/45 border-amber-200 dark:border-amber-700/70 text-amber-900 dark:text-amber-200'
            }`}
        >
          <span className="flex-1 min-w-[200px]">
            {syncRequiresAuth ? (
              <>
                <strong>Session expired:</strong>{' '}
                {cloudSyncError || 'Please sign in again to sync pending orders.'}{' '}
                <a
                  href="/owner/login?redirect=/staff&error=session_expired"
                  className="underline font-bold ml-1"
                >
                  Sign In
                </a>
              </>
            ) : pendingOwnerReviewCount > 0 && pendingSyncCount === 0 && !cloudSyncError ? (
              <>
                <strong>Delayed Offline Order Review:</strong>{' '}
                {`${pendingOwnerReviewCount} delayed offline order(s) await explicit Owner approval before finalizing into sales reporting.`}
              </>
            ) : (
              <>
                <strong>Cloud checkout sync warning:</strong>{' '}
                {cloudSyncError || `${pendingSyncCount} local order(s) pending cloud confirmation.`}
                {pendingOwnerReviewCount > 0 && (
                  <span className="ml-1.5 font-semibold">
                    ({pendingOwnerReviewCount} awaiting Owner review)
                  </span>
                )}
              </>
            )}
          </span>
          <div className="flex items-center gap-2">
            {pendingSyncCount > 0 && (
              <button
                type="button"
                disabled={isRetryingSync}
                onClick={() => void handleRetryPendingSync()}
                className="px-2.5 py-1 rounded-lg bg-primary hover:bg-primary-hover text-white text-[11px] font-bold cursor-pointer disabled:opacity-50 transition-colors"
              >
                {isRetryingSync ? 'Syncing...' : `Retry Sync (${pendingSyncCount})`}
              </button>
            )}
            {cloudSyncError && (
              <button
                type="button"
                onClick={() => setCloudSyncError(null)}
                className="text-[11px] font-bold underline cursor-pointer"
              >
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}

      {/* Mobile Cart Floating Pill Bar */}
      <div className="lg:hidden shrink-0 bg-card p-2.5 rounded-xl border border-border shadow-xs flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-primary text-white flex items-center justify-center font-bold text-xs">
            {activeOrder.totalQuantity}
          </div>
          <div>
            <span className="text-[11px] text-muted-foreground block">
              Order {activeOrder.token}
            </span>
            <span className="text-xs font-black text-foreground tabular-nums">
              {formatPaise(activeOrder.totalPaise)}
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setIsMobileCartOpen((prev) => !prev)}
          className="h-8 px-3 rounded-lg bg-elevated border border-border text-xs font-bold text-brand flex items-center gap-1.5 hover:bg-primary hover:text-white transition-colors cursor-pointer"
        >
          <ShoppingBag className="w-3.5 h-3.5" />
          <span>{isMobileCartOpen ? 'Hide Cart' : 'View Cart'}</span>
        </button>
      </div>

      {/* 3. Main Three-Panel Viewport Layout */}
      <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 gap-2 sm:gap-2.5 overflow-hidden">
        {/* Panel A: Left Fixed Category Sidebar */}
        <section
          aria-label="Categories Sidebar"
          className="md:col-span-3 lg:col-span-2 flex flex-col min-h-0 overflow-hidden"
        >
          <CategorySidebar
            activeCategoryId={activeCategoryId}
            categories={catalogCategories}
            onSelectCategory={(id) => {
              setSelectedCategoryId(id);
              setSearchQuery('');
            }}
          />
        </section>

        {/* Panel B: Center Menu Products (ONLY THIS CONTAINER SCROLLS) */}
        <section
          aria-label="Direct Menu Catalog"
          className="md:col-span-9 lg:col-span-6 xl:col-span-7 flex flex-col min-h-0 bg-elevated rounded-2xl border border-border p-2.5 sm:p-3 overflow-hidden shadow-2xs"
        >
          {/* Search bar (Fixed at top of center panel) */}
          <div className="shrink-0 mb-2">
            <ProductSearch
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              onClearSearch={() => setSearchQuery('')}
            />
          </div>

          {/* Product Grid Area: INDEPENDENT VERTICAL SCROLLING */}
          <div className="flex-1 min-h-0 overflow-y-auto pr-1">
            <ProductGrid
              items={displayedProducts}
              onSelect={handleSelectProduct}
              activeCategoryId={activeCategoryId}
              searchQuery={searchQuery}
              onClearSearch={() => setSearchQuery('')}
            />
          </div>
        </section>

        {/* Panel C: Right Order Cart Panel (Fixed within viewport, summary pinned at bottom) */}
        <section
          aria-label="Order Cart Sidebar"
          className={`md:col-span-12 lg:col-span-4 xl:col-span-3 flex flex-col min-h-0 overflow-hidden ${isMobileCartOpen ? 'block' : 'hidden lg:flex'
            }`}
        >
          <CartPanel
            order={activeOrder}
            onIncrease={handleIncreaseQuantity}
            onDecrease={handleDecreaseQuantity}
            onRemove={handleRemoveItem}
            onRequestClearCart={() => setIsClearCartOpen(true)}
            onOpenDiscountDialog={() => setIsDiscountOpen(true)}
            onOpenPaymentPreview={handleOpenPaymentPreview}
            onStartNextOrder={handleNewOrder}
            isBillingActive={isBillingConfirmedActive}
            isBillingLoading={isBillingLoading && !billingStatusLoaded}
            billingStatusLoaded={billingStatusLoaded}
            billingStatusError={billingStatusError}
          />
        </section>
      </div>

      {/* Interactive Selection Dialogs */}
      <ProductVariantDialog
        isOpen={liveVariantItem !== null}
        item={liveVariantItem}
        activeCategoryId={activeCategoryId}
        onClose={() => setVariantItem(null)}
        onSelectVariant={handleConfirmProductVariant}
      />

      <WaffleOptionsDialog
        isOpen={liveWaffleItem !== null}
        item={liveWaffleItem}
        activeCategoryId={activeCategoryId}
        onClose={() => setWaffleItem(null)}
        onSelectOption={handleConfirmWaffleOption}
      />

      <ClearCartDialog
        isOpen={isClearCartOpen}
        onClose={() => setIsClearCartOpen(false)}
        onConfirm={handleClearCart}
      />

      <DiscountDialog
        isOpen={isDiscountOpen}
        currentDiscount={activeOrder.discount}
        onClose={() => setIsDiscountOpen(false)}
        onApplyDiscount={handleApplyDiscount}
      />

      <PaymentPreviewDialog
        isOpen={isPaymentPreviewOpen}
        order={activeOrder}
        onClose={handleClosePaymentPreview}
        onConfirmPayment={handleConfirmPayment}
        isSubmitting={isCheckoutSubmitting}
        checkoutError={checkoutError}
        catalogReconciliation={catalogReconciliation}
        onAcceptPriceChanges={handleAcceptPriceChanges}
        onRemoveUnavailableItems={handleRemoveUnavailableItems}
        onQueueOffline={handleQueueOfflineOrder}
        onPaymentDetailsChanged={handlePaymentDetailsChanged}
        connectivityStatus={connectivity.status}
      />

      <OrderHistoryModal
        isOpen={isOrderHistoryOpen}
        onClose={() => setIsOrderHistoryOpen(false)}
        onRetryOrderSync={handleRetryPendingSync}
        onHistoryReconciled={handleHistoryReconciled}
        currentActor={
          authenticatedActor
            ? {
              role: authenticatedActor.role,
              authType: authenticatedActor.authType,
              storeId:
                billingStatus?.store?.id || authenticatedActor.storeId || null,
              staffMemberId:
                isPinAuthenticatedStaff && authenticatedActor.staffMemberId
                  ? authenticatedActor.staffMemberId
                  : null,
              actorId:
                authenticatedActor.actorId ?? billingStatus?.actor?.id ?? null,
            }
            : null
        }
      />
    </div>
  );
}
