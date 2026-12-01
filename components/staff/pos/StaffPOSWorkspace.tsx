'use client';

import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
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
} from '@/lib/pos/order';
import { pushOrderToDatabase, classifySyncError } from '@/lib/supabase/orders';
import {
  addOrderToHistory,
  loadOrderHistory,
  markOrderSyncedInHistory,
  markOrderPendingOwnerReviewInHistory,
  markOrderRejectedInHistory,
  markOrderSyncFailedInHistory,
} from '@/lib/pos/orderHistory';
import { DiscountConfig, formatPaise } from '@/lib/pos/calculations';
import {
  getCurrentBillingSessionAction,
  startBillingSessionAction,
  stopBillingSessionAction,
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
import { PaymentPreviewDialog } from './PaymentPreviewDialog';
import { OrderHistoryModal } from './OrderHistoryModal';
import type { AuthenticatedStaffActor } from '../StaffPOS';
import { ShoppingBag } from 'lucide-react';

interface StaffPOSWorkspaceProps {
  authenticatedActor?: AuthenticatedStaffActor;
}

export function StaffPOSWorkspace({ authenticatedActor }: StaffPOSWorkspaceProps = {}) {
  const {
    categories: catalogCategories,
    items: catalogItems,
    catalogSource,
    getItemsByCategory,
    refreshCatalog,
  } = useStaffMenuCatalog();
  const [activeCategoryId, setActiveCategoryId] = useState<CategoryId>('frequent');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Orders state: Multi-order session array (starts reliably at #001)
  const [orders, setOrders] = useState<PosOrder[]>(() => [createNewPosOrder()]);
  const [activeOrderId, setActiveOrderId] = useState<string>(() => orders[0]?.id || '');

  const [isOrderHistoryOpen, setIsOrderHistoryOpen] = useState(false);
  const inFlightSyncIdsRef = useRef<Set<string>>(new Set());
  const ordersRef = useRef<PosOrder[]>(orders);
  ordersRef.current = orders;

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

  // Manual Billing Session & Sticky Cashier Operational Attribution State
  const [billingStatus, setBillingStatus] =
    useState<TerminalBillingStatusSnapshot | null>(null);
  const [billingStatusLoaded, setBillingStatusLoaded] = useState(false);
  const [billingStatusError, setBillingStatusError] = useState<string | null>(
    null
  );
  const [isBillingLoading, setIsBillingLoading] = useState(true);
  const [isBillingActionPending, setIsBillingActionPending] = useState(false);
  const [billingFeedback, setBillingFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const isPinAuthenticatedStaff = Boolean(
    authenticatedActor?.authType === 'staff_pin' &&
    authenticatedActor.staffMemberId
  );

  const [selectedStaffMemberId, setSelectedStaffMemberId] = useState<string>(
    () => {
      if (
        authenticatedActor?.authType === 'staff_pin' &&
        authenticatedActor.staffMemberId
      ) {
        return authenticatedActor.staffMemberId;
      }
      try {
        return localStorage.getItem('sticky_pos_cashier_v1') || '';
      } catch {
        return '';
      }
    }
  );

  const isBillingConfirmedActive = Boolean(
    billingStatusLoaded &&
    !isBillingLoading &&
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

  const refreshBillingStatus = useCallback(async () => {
    setIsBillingLoading(true);
    try {
      const res = await getCurrentBillingSessionAction();
      if (res && res.success && res.data) {
        const snapshot = res.data;
        setBillingStatus(snapshot);
        setBillingStatusLoaded(true);
        setBillingStatusError(null);
        if (!snapshot.active || !snapshot.active_session) {
          if (!checkoutSubmittingRef.current && !checkoutErrorRef.current) {
            setIsPaymentPreviewOpen(false);
          }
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
        setBillingStatus((prev) =>
          prev ? { ...prev, active: false, active_session: null } : null
        );
        setBillingStatusLoaded(false);
        setBillingStatusError(
          res?.error || 'Unable to verify billing session status from server.'
        );
        if (!checkoutSubmittingRef.current && !checkoutErrorRef.current) {
          setIsPaymentPreviewOpen(false);
        }
      }
    } catch (err: any) {
      setBillingStatus((prev) =>
        prev ? { ...prev, active: false, active_session: null } : null
      );
      setBillingStatusLoaded(false);
      setBillingStatusError(
        err?.message || 'Unable to verify billing session status from server.'
      );
      if (!checkoutSubmittingRef.current && !checkoutErrorRef.current) {
        setIsPaymentPreviewOpen(false);
      }
    } finally {
      setIsBillingLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshBillingStatus();
  }, [refreshBillingStatus]);

  // Realtime sync + polling fallback for billing_sessions changes
  useEffect(() => {
    const channel = (supabase as any)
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
        (supabase as any).removeChannel(channel);
      } catch {
        // ignore
      }
    };
  }, [refreshBillingStatus]);

  const handleStartBilling = useCallback(async () => {
    if (isBillingActionPending) return;
    setIsBillingActionPending(true);
    setBillingFeedback(null);
    try {
      const res = await startBillingSessionAction({
        storeId: billingStatus?.store?.id || null,
        terminalId: billingStatus?.terminal?.id || null,
        staffMemberId: selectedStaffMemberId || null,
      });

      if (!res.success) {
        setBillingFeedback({
          type: 'error',
          message: res.error || 'Failed to start billing session.',
        });
        await refreshBillingStatus();
        return;
      }

      // Only update UI after authoritative server confirmation
      if (res.data) {
        setBillingStatus((prev) =>
          prev
            ? {
              ...prev,
              active: true,
              active_session: {
                session_id: res.data.session_id,
                store_id: res.data.store_id || prev.store.id,
                terminal_id: res.data.terminal_id || prev.terminal.id,
                staff_member_id:
                  res.data.staff_member_id ?? (selectedStaffMemberId || null),
                staff_member_name: res.data.staff_member_name ?? null,
                cashier_code: res.data.cashier_code ?? null,
                started_at: res.data.started_at || new Date().toISOString(),
                started_by: res.data.started_by || prev.actor.id,
                started_by_name:
                  res.data.started_by_name || prev.actor.full_name,
                status: 'ACTIVE',
                order_count: Number(res.data.order_count ?? 0),
                sales_total_paise: Number(res.data.sales_total_paise ?? 0),
              },
            }
            : prev
        );
        setBillingStatusLoaded(true);
      }
      await refreshBillingStatus();
      setBillingFeedback({
        type: 'success',
        message: 'Billing session started and confirmed by server.',
      });
    } catch (err: any) {
      setBillingFeedback({
        type: 'error',
        message: err?.message || 'Network error while starting billing session.',
      });
    } finally {
      setIsBillingActionPending(false);
    }
  }, [
    isBillingActionPending,
    billingStatus,
    selectedStaffMemberId,
    refreshBillingStatus,
  ]);

  const handleStopBilling = useCallback(
    async (stopReason?: string) => {
      if (isBillingActionPending) return;
      const sessionId = billingStatus?.active_session?.session_id;
      if (!sessionId) {
        setBillingFeedback({
          type: 'error',
          message: 'No active billing session found to stop.',
        });
        await refreshBillingStatus();
        return;
      }

      setIsBillingActionPending(true);
      setBillingFeedback(null);
      try {
        const res = await stopBillingSessionAction({
          sessionId,
          stopReason: stopReason || null,
        });

        if (!res.success) {
          setBillingFeedback({
            type: 'error',
            message: res.error || 'Failed to stop billing session.',
          });
          await refreshBillingStatus();
          return;
        }

        // Only update UI after authoritative server confirmation
        if (res.data) {
          setBillingStatus((prev) =>
            prev
              ? {
                ...prev,
                active: false,
                previous_session: {
                  session_id: res.data.session_id || sessionId,
                  store_id: res.data.store_id || prev.store.id,
                  terminal_id: res.data.terminal_id || prev.terminal.id,
                  staff_member_id:
                    res.data.staff_member_id ??
                    prev.active_session?.staff_member_id ??
                    null,
                  staff_member_name:
                    res.data.staff_member_name ??
                    prev.active_session?.staff_member_name ??
                    null,
                  cashier_code:
                    res.data.cashier_code ??
                    prev.active_session?.cashier_code ??
                    null,
                  started_at:
                    res.data.started_at ||
                    prev.active_session?.started_at ||
                    new Date().toISOString(),
                  stopped_at: res.data.stopped_at || new Date().toISOString(),
                  started_by:
                    res.data.started_by ||
                    prev.active_session?.started_by ||
                    prev.actor.id,
                  started_by_name:
                    prev.active_session?.started_by_name ||
                    prev.actor.full_name,
                  stopped_by: res.data.stopped_by || prev.actor.id,
                  stopped_by_name:
                    res.data.stopped_by_name || prev.actor.full_name,
                  stop_reason: res.data.stop_reason || stopReason || null,
                  status: 'STOPPED',
                  order_count: Number(
                    res.data.order_count ??
                    prev.active_session?.order_count ??
                    0
                  ),
                  sales_total_paise: Number(
                    res.data.sales_total_paise ??
                    prev.active_session?.sales_total_paise ??
                    0
                  ),
                },
                active_session: null,
              }
              : prev
          );
          setBillingStatusLoaded(true);
          setIsPaymentPreviewOpen(false);
        }
        await refreshBillingStatus();
        setBillingFeedback({
          type: 'success',
          message: 'Billing session stopped and confirmed by server.',
        });
      } catch (err: any) {
        setBillingFeedback({
          type: 'error',
          message: err?.message || 'Network error while stopping billing session.',
        });
      } finally {
        setIsBillingActionPending(false);
      }
    },
    [isBillingActionPending, billingStatus, refreshBillingStatus]
  );

  const skipNextDraftPersistRef = useRef(false);

  // 1. Rehydrate active processing tickets from localStorage on mount and advance token counter
  useEffect(() => {
    try {
      const history = loadOrderHistory();
      if (history.length > 0) {
        syncSessionTokenCounterFromOrders(history);
      }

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
        }
      }
    } catch {
      // ignore
    }
  }, []);

  // 2. Persist active PROCESSING tickets to localStorage on every mutation
  useEffect(() => {
    if (skipNextDraftPersistRef.current) {
      skipNextDraftPersistRef.current = false;
      return;
    }
    try {
      const processingOnly = orders.filter((o) => o.status === 'PROCESSING');
      if (processingOnly.length > 0) {
        localStorage.setItem(
          'active_pos_tickets_v1',
          JSON.stringify({ tickets: processingOnly, activeOrderId })
        );
      }
    } catch {
      // ignore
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
  const [pendingSyncCount, setPendingSyncCount] = useState<number>(() =>
    loadOrderHistory().filter(
      (o) => o.syncStatus === 'PENDING_SYNC' || o.syncStatus === 'SYNC_FAILED'
    ).length
  );
  const [pendingOwnerReviewCount, setPendingOwnerReviewCount] = useState<number>(() =>
    loadOrderHistory().filter((o) => o.syncStatus === 'PENDING_OWNER_REVIEW').length
  );
  const [isRetryingSync, setIsRetryingSync] = useState(false);

  const refreshSyncCounters = useCallback(() => {
    const history = loadOrderHistory();
    const unsynced = history.filter(
      (o) => o.syncStatus === 'PENDING_SYNC' || o.syncStatus === 'SYNC_FAILED'
    );
    const awaitingReview = history.filter(
      (o) => o.syncStatus === 'PENDING_OWNER_REVIEW'
    );
    setPendingSyncCount(unsynced.length);
    setPendingOwnerReviewCount(awaitingReview.length);
    setSyncRequiresAuth(unsynced.some((o) => o.syncRequiresAuth));
  }, []);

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

  const syncSingleOrderToCloud = useCallback(
    async (
      orderToSync: PosOrder,
      method?: PaymentMethod,
      tenderedPaise?: number,
      changePaise?: number
    ): Promise<boolean> => {
      if (inFlightSyncIdsRef.current.has(orderToSync.id)) {
        return false;
      }

      inFlightSyncIdsRef.current.add(orderToSync.id);
      try {
        let preparedOrder = orderToSync;
        if (catalogSource === 'supabase' && catalogItems.length > 0) {
          const analysis = analyzeCartCatalogReconciliation(orderToSync, catalogItems);
          if (analysis.unresolvedItems.length > 0) {
            const msg = analysis.unresolvedItems.map((u) => u.reason).join(' ');
            markOrderSyncFailedInHistory(orderToSync.id, msg, 'validation');
            setCloudSyncError(msg);
            setSyncRequiresAuth(false);
            refreshSyncCounters();
            return false;
          }
          if (analysis.hasPriceChanges) {
            // Never silently change the amount after the customer has already paid
            const diffSummary = analysis.priceChanges
              .map(
                (c) =>
                  `"${c.productName}" (${formatPaise(c.previousUnitPricePaise)} → ${formatPaise(c.currentUnitPricePaise)})`
              )
              .join(', ');
            const msg = `Price changed after payment for ${diffSummary}. Cannot silently alter paid order total.`;
            markOrderSyncFailedInHistory(orderToSync.id, msg, 'validation');
            setCloudSyncError(msg);
            setSyncRequiresAuth(false);
            refreshSyncCounters();
            return false;
          }
          if (analysis.changed) {
            const totals = recalculateOrderTotals(
              analysis.reconciledItems,
              orderToSync.discount,
              orderToSync.taxConfig
            );
            preparedOrder = {
              ...orderToSync,
              items: analysis.reconciledItems,
              ...totals,
            };
          }
        }

        const effectiveMethod = method || preparedOrder.paymentMethod || 'CASH';
        const effectiveTerminalId =
          preparedOrder.terminalId !== undefined
            ? preparedOrder.terminalId
            : billingStatus?.terminal?.id || null;
        const effectiveBillingSessionId =
          preparedOrder.billingSessionId !== undefined
            ? preparedOrder.billingSessionId
            : null;
        const effectiveStaffMemberId =
          preparedOrder.staffMemberId !== undefined
            ? preparedOrder.staffMemberId
            : selectedStaffMemberId || null;

        const syncOptions =
          effectiveTerminalId ||
            effectiveBillingSessionId ||
            effectiveStaffMemberId
            ? {
              ...(effectiveTerminalId
                ? { terminalId: effectiveTerminalId }
                : {}),
              ...(effectiveBillingSessionId
                ? { billingSessionId: effectiveBillingSessionId }
                : {}),
              ...(effectiveStaffMemberId
                ? { staffMemberId: effectiveStaffMemberId }
                : {}),
            }
            : undefined;
        const res = await pushOrderToDatabase(
          preparedOrder,
          effectiveMethod,
          tenderedPaise ?? preparedOrder.tenderedPaise,
          changePaise ?? preparedOrder.changePaise,
          undefined,
          syncOptions
        );

        if (res.success) {
          if (
            res.delayedReview ||
            res.data?.delayed_review === true ||
            res.data?.status === 'PENDING_OWNER_REVIEW' ||
            res.data?.review_status === 'PENDING_REVIEW' ||
            res.data?.review_status === 'REJECTED'
          ) {
            if (
              res.reviewStatus === 'REJECTED' ||
              res.data?.review_status === 'REJECTED'
            ) {
              const reason =
                res.rejectionReason ||
                res.data?.rejection_reason ||
                'Rejected by owner during delayed offline order review.';
              markOrderRejectedInHistory(orderToSync.id, reason);
              setCloudSyncError(`Order ${orderToSync.token} rejected by owner: ${reason}`);
            } else {
              markOrderPendingOwnerReviewInHistory(orderToSync.id, res.data);
              setCloudSyncError(
                `Order ${orderToSync.token} awaits owner review because its original billing session was already stopped.`
              );
            }
            setSyncRequiresAuth(false);
            refreshSyncCounters();
            if (billingStatusLoaded) {
              void refreshBillingStatus();
            }
            return false;
          }

          markOrderSyncedInHistory(orderToSync.id, res.data);
          setCloudSyncError(null);
          setSyncRequiresAuth(false);
          refreshSyncCounters();
          if (billingStatusLoaded) {
            void refreshBillingStatus();
          }
          return true;
        }

        const errMsg = res.error || 'Failed to push order to database';
        const kind = classifySyncError(errMsg);
        markOrderSyncFailedInHistory(orderToSync.id, errMsg, kind);
        setCloudSyncError(errMsg);
        setSyncRequiresAuth(kind === 'auth_expired');
        refreshSyncCounters();
        if (
          /billing session inactive|billing is currently stopped/i.test(errMsg)
        ) {
          setBillingFeedback({
            type: 'error',
            message: errMsg,
          });
          void refreshBillingStatus();
        }
        return false;
      } catch (err: any) {
        const errMsg = err?.message || 'Unexpected cloud sync failure';
        const kind = classifySyncError(errMsg);
        markOrderSyncFailedInHistory(orderToSync.id, errMsg, kind);
        setCloudSyncError(errMsg);
        setSyncRequiresAuth(kind === 'auth_expired');
        refreshSyncCounters();
        return false;
      } finally {
        inFlightSyncIdsRef.current.delete(orderToSync.id);
      }
    },
    [
      catalogSource,
      catalogItems,
      refreshSyncCounters,
      billingStatus,
      selectedStaffMemberId,
      billingStatusLoaded,
      refreshBillingStatus,
    ]
  );

  const handleRetryPendingSync = useCallback(
    async (specificOrderId?: string): Promise<boolean> => {
      setIsRetryingSync(true);
      try {
        if (typeof navigator === 'undefined' || navigator.onLine) {
          await refreshCatalog();
        }
        const history = loadOrderHistory();
        const targets = specificOrderId
          ? history.filter(
            (o) =>
              o.id === specificOrderId &&
              o.syncStatus !== 'SYNCED' &&
              o.syncStatus !== 'REJECTED'
          )
          : history.filter(
            (o) => o.syncStatus === 'PENDING_SYNC' || o.syncStatus === 'SYNC_FAILED'
          );

        let allOk = true;
        for (const ord of targets) {
          const ok = await syncSingleOrderToCloud(ord);
          if (!ok) allOk = false;
        }
        refreshSyncCounters();
        return allOk;
      } finally {
        setIsRetryingSync(false);
      }
    },
    [refreshCatalog, refreshSyncCounters, syncSingleOrderToCloud]
  );

  // Automatically retry pending / network-failed orders when connectivity returns
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => {
      const history = loadOrderHistory();
      const hasRetryable = history.some(
        (o) =>
          o.syncStatus === 'PENDING_SYNC' ||
          (o.syncStatus === 'SYNC_FAILED' && o.syncErrorKind === 'network')
      );
      if (hasRetryable) {
        void handleRetryPendingSync();
      }
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [handleRetryPendingSync]);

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
    setOrders((prev) =>
      prev.map((o) => (o.id === activeOrder.id ? removeOrderItem(o, lineId) : o))
    );
  };

  const handleClearCart = () => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
    setOrders((prev) =>
      prev.map((o) => (o.id === activeOrder.id ? clearOrderItems(o) : o))
    );
  };

  const handleApplyDiscount = (discount: DiscountConfig) => {
    if (activeOrder.status === 'COMPLETED' || checkoutSubmittingRef.current) return;
    pendingCheckoutAttemptRef.current.delete(activeOrder.id);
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

  const handleClosePaymentPreview = useCallback(() => {
    if (checkoutSubmittingRef.current) return;
    setIsPaymentPreviewOpen(false);
    setCheckoutError(null);
    setCatalogReconciliation(null);
  }, []);

  const handleAcceptPriceChanges = useCallback(() => {
    if (checkoutSubmittingRef.current || !catalogReconciliation) return;
    const targetOrderId = activeOrder.id;
    const { reconciledItems } = catalogReconciliation;
    pendingCheckoutAttemptRef.current.delete(targetOrderId);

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
    if (isBillingLoading) {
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
          'Billing session status is unavailable. Start billing before proceeding to payment.',
      });
      return;
    }
    if (!isBillingConfirmedActive) {
      setBillingFeedback({
        type: 'error',
        message:
          'Billing is currently stopped. Click START BILLING before proceeding to payment.',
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

  // Workflow: Server-Confirmed Payment Checkout
  // Never clears the cart or closes the dialog before the server confirms completion.
  const handleConfirmPayment = async (
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number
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

    if (method === 'CASH') {
      if (
        typeof tenderedPaise !== 'number' ||
        !Number.isInteger(tenderedPaise) ||
        tenderedPaise < targetOrder.totalPaise
      ) {
        const errMsg = 'Cash tendered must be greater than or equal to the final payable amount.';
        setCheckoutError(formatCheckoutError(errMsg, 'validation'));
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

      const completedOrder = completeOrderPayment(
        orderForSubmission,
        method,
        tenderedPaise,
        changePaise,
        attemptMeta.completedAt
      );

      const candidateOrder: PosOrder = {
        ...completedOrder,
        terminalId: attemptMeta.terminalId,
        billingSessionId: attemptMeta.billingSessionId,
        staffMemberId: attemptMeta.staffMemberId,
        staffMemberName: attemptMeta.staffMemberName,
        syncStatus: 'PENDING_SYNC',
        syncError: null,
        lastSyncAttemptAt: new Date().toISOString(),
      };

      // Record attempt metadata right before calling the server so thrown network timeouts preserve it
      pendingCheckoutAttemptRef.current.set(targetOrder.id, attemptMeta);

      const syncOptions =
        attemptMeta.terminalId ||
          attemptMeta.billingSessionId ||
          attemptMeta.staffMemberId
          ? {
            ...(attemptMeta.terminalId ? { terminalId: attemptMeta.terminalId } : {}),
            ...(attemptMeta.billingSessionId
              ? { billingSessionId: attemptMeta.billingSessionId }
              : {}),
            ...(attemptMeta.staffMemberId
              ? { staffMemberId: attemptMeta.staffMemberId }
              : {}),
          }
          : undefined;

      // 4. Await authoritative server confirmation via secure checkout RPC
      const res = await pushOrderToDatabase(
        candidateOrder,
        method,
        candidateOrder.tenderedPaise,
        candidateOrder.changePaise,
        undefined,
        syncOptions
      );

      if (res.success) {
        // 4A. Delayed Owner Review branch (original session stopped while order was in flight)
        if (
          res.delayedReview ||
          res.data?.delayed_review === true ||
          res.data?.status === 'PENDING_OWNER_REVIEW' ||
          res.data?.review_status === 'PENDING_REVIEW' ||
          res.data?.review_status === 'REJECTED'
        ) {
          addOrderToHistory(candidateOrder);
          if (
            res.reviewStatus === 'REJECTED' ||
            res.data?.review_status === 'REJECTED'
          ) {
            const reason =
              res.rejectionReason ||
              res.data?.rejection_reason ||
              'Rejected by owner during delayed offline order review.';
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

        // 4B. Server-confirmed COMPLETED checkout: only NOW save as SYNCED and reset the completed ticket
        addOrderToHistory(candidateOrder);
        markOrderSyncedInHistory(candidateOrder.id, res.data);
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
        setCheckoutError(formatCheckoutError(rawErr, 'network'));
        setCloudSyncError(rawErr);
        setSyncRequiresAuth(false);
        return;
      }

      // Server validation or auth rejection — clear attempt metadata so cashier can correct cart & re-submit
      pendingCheckoutAttemptRef.current.delete(targetOrder.id);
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
    } catch (err: any) {
      // Transport exception (e.g., lost HTTP response / request timeout after server commit)
      const rawErr = err?.message || 'Unexpected network error while confirming checkout.';
      let kind = classifySyncError(rawErr);
      if (kind === 'unknown') {
        kind = 'network';
      }

      if (kind === 'network') {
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

  // Explicit offline fallback action — ONLY permitted after a genuine network failure
  const handleQueueOfflineOrder = (
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number
  ) => {
    if (checkoutSubmittingRef.current) return;
    if (checkoutError?.kind !== 'network') return;

    const targetOrder = ordersRef.current.find((o) => o.id === activeOrder.id) || activeOrder;
    if (!targetOrder || targetOrder.items.length === 0) return;

    const attemptMeta = pendingCheckoutAttemptRef.current.get(targetOrder.id) ?? {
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

    const completedOrder = completeOrderPayment(
      targetOrder,
      method,
      tenderedPaise,
      changePaise,
      attemptMeta.completedAt
    );

    const offlineQueuedOrder: PosOrder = {
      ...completedOrder,
      terminalId: attemptMeta.terminalId,
      billingSessionId: attemptMeta.billingSessionId,
      staffMemberId: attemptMeta.staffMemberId,
      staffMemberName: attemptMeta.staffMemberName,
      syncStatus: 'SYNC_FAILED',
      syncError: cloudSyncError || 'Queued offline while server connection was unavailable.',
      syncErrorKind: 'network',
      syncRequiresAuth: false,
      lastSyncAttemptAt: new Date().toISOString(),
    };

    addOrderToHistory(offlineQueuedOrder);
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
      />

      {/* 1B. Manual Billing Session Control Bar */}
      <BillingSessionBar
        billingStatus={billingStatus}
        isLoading={isBillingLoading}
        isActionPending={isBillingActionPending}
        statusLoaded={billingStatusLoaded}
        statusError={billingStatusError}
        selectedStaffMemberId={selectedStaffMemberId}
        lockCashierSelection={isPinAuthenticatedStaff}
        onSelectStaffMember={handleSelectStaffMember}
        onStartBilling={handleStartBilling}
        onStopBilling={handleStopBilling}
        feedback={billingFeedback}
        onClearFeedback={() => setBillingFeedback(null)}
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
            ? 'bg-red-50 border-red-200 text-red-900'
            : 'bg-amber-50 border-amber-200 text-amber-900'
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
                className="px-2.5 py-1 rounded-lg bg-[#C43C1E] text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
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
      <div className="lg:hidden shrink-0 bg-white p-2.5 rounded-xl border border-[#E8E3C3] shadow-xs flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-[#C43C1E] text-white flex items-center justify-center font-bold text-xs">
            {activeOrder.totalQuantity}
          </div>
          <div>
            <span className="text-[11px] text-[#777777] block">
              Order {activeOrder.token}
            </span>
            <span className="text-xs font-black text-[#222222] tabular-nums">
              {formatPaise(activeOrder.totalPaise)}
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setIsMobileCartOpen((prev) => !prev)}
          className="h-8 px-3 rounded-lg bg-[#FAF8E8] border border-[#E8E3C3] text-xs font-bold text-[#C43C1E] flex items-center gap-1.5 hover:bg-[#C43C1E] hover:text-white transition-colors cursor-pointer"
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
              setActiveCategoryId(id);
              setSearchQuery('');
            }}
          />
        </section>

        {/* Panel B: Center Menu Products (ONLY THIS CONTAINER SCROLLS) */}
        <section
          aria-label="Direct Menu Catalog"
          className="md:col-span-9 lg:col-span-6 xl:col-span-7 flex flex-col min-h-0 bg-[#FAF8E8] rounded-2xl border border-[#E8E3C3] p-2.5 sm:p-3 overflow-hidden shadow-2xs"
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
            isBillingLoading={isBillingLoading}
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
      />

      <OrderHistoryModal
        isOpen={isOrderHistoryOpen}
        onClose={() => setIsOrderHistoryOpen(false)}
        onRetryOrderSync={handleRetryPendingSync}
      />
    </div>
  );
}
