'use client';

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { PosOrder } from '@/lib/pos/order';
import {
  DateFilterOption,
  HistorySortOption,
  filterAndSortOrderHistory,
  calculateHistoryRevenuePaise,
  classifyLocalOrderSyncStatus,
  isOrderFinalizedForReporting,
  loadOrderHistory,
  mergeDatabaseAndLocalOrders,
  normalizeLocalOrderSyncStatus,
  reconcileConfirmedDatabaseOrdersInHistory,
  getBusinessDateRangeForFilter,
  validateCustomDateRange,
} from '@/lib/pos/orderHistory';
import type { StaffOrdersQueryOptions } from '@/lib/pos/orderQuery';
import {
  canActorRecoverManualReviewOrder,
  isAutoSyncEligibleState,
  mapOrderToLifecycleState,
  summarizeOrderLifecycleCounts,
  type ManualReviewActorCheck,
} from '@/lib/offline/stateMachine';
import { fetchOrdersFromDatabaseWithStatus } from '@/lib/supabase/orders';
import { formatPaise } from '@/lib/pos/calculations';
import { getOrderPaymentSummary } from '@/lib/pos/payments';
import { OrderReceiptView } from './OrderReceiptView';
import {
  History,
  Search,
  X,
  CreditCard,
  Banknote,
  QrCode,
  Calendar,
  ChevronRight,
  TrendingUp,
  Receipt,
  CheckCircle2,
  Clock,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import { Input } from '@/components/ui/input';

interface OrderHistoryModalProps {
  isOpen: boolean;
  orders?: PosOrder[]; // optional fallback
  onClose: () => void;
  onUpdateOrder?: (updatedOrder: PosOrder) => void;
  onRetryOrderSync?: (orderId: string) => Promise<boolean>;
  onHistoryReconciled?: () => void;
  currentActor?: ManualReviewActorCheck | null;
}

function formatOrderTime(isoString?: string | null): string {
  if (!isoString) return '--:--';
  try {
    const d = new Date(isoString);
    let hours = d.getHours();
    const minutes = d.getMinutes().toString().padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    return `${hours}:${minutes} ${ampm}`;
  } catch {
    return '--:--';
  }
}

function formatOrderDate(isoString?: string | null): string {
  if (!isoString) return '--';
  try {
    const d = new Date(isoString);
    return d.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '--';
  }
}

export function OrderHistoryModal({
  isOpen,
  onClose,
  onRetryOrderSync,
  onHistoryReconciled,
  currentActor = null,
}: OrderHistoryModalProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [dateFilter, setDateFilter] = useState<DateFilterOption>('all');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [sortOption, setSortOption] = useState<HistorySortOption>('newest');
  const [viewMode, setViewMode] = useState<'operational' | 'legacy'>('operational');
  const [selectedOrder, setSelectedOrder] = useState<PosOrder | null>(null);
  const [historyOrders, setHistoryOrders] = useState<PosOrder[]>(() =>
    loadOrderHistory().map(normalizeLocalOrderSyncStatus)
  );
  const [isLoading, setIsLoading] = useState(false);
  const [retryingOrderId, setRetryingOrderId] = useState<string | null>(null);
  const [dbError, setDbError] = useState<string | null>(null);
  const [dbAuthExpired, setDbAuthExpired] = useState(false);
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [hasMoreOrders, setHasMoreOrders] = useState(false);
  const [nextOrderOffset, setNextOrderOffset] = useState<number | null>(null);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const requestSeqRef = useRef(0);
  const dbOrdersRef = useRef<PosOrder[]>([]);

  const customRangeError =
    dateFilter === 'custom'
      ? validateCustomDateRange(customStart, customEnd).error || null
      : null;

  const buildServerQuery = useCallback(
    (offset?: number): StaffOrdersQueryOptions | undefined => {
      const range = getBusinessDateRangeForFilter(dateFilter, customStart, customEnd);
      const queryOptions: StaffOrdersQueryOptions = {};
      const trimmedSearch = debouncedSearch.trim();
      if (trimmedSearch) queryOptions.search = trimmedSearch;
      if (range.startDate) queryOptions.startDate = range.startDate;
      if (range.endDate) queryOptions.endDate = range.endDate;
      if (typeof offset === 'number' && offset > 0) queryOptions.offset = offset;
      return Object.keys(queryOptions).length > 0 ? queryOptions : undefined;
    },
    [dateFilter, customStart, customEnd, debouncedSearch]
  );

  // Load orders: merge confirmed Supabase orders with locally stored/unsynced orders.
  // Filters are sent to the authenticated server action so large histories are not
  // downloaded in full; local filtering still applies to the returned page.
  const loadOrders = useCallback(async () => {
    const requestId = ++requestSeqRef.current;
    const local = loadOrderHistory().map(normalizeLocalOrderSyncStatus);
    setHistoryOrders(local);

    if (dateFilter === 'custom') {
      const validation = validateCustomDateRange(customStart, customEnd);
      if (!validation.valid) {
        setIsLoading(false);
        return;
      }
    }

    setIsLoading(true);
    setDbError(null);
    setDbAuthExpired(false);
    setHasMoreOrders(false);
    setNextOrderOffset(null);
    setSearchTruncated(false);
    try {
      const dbRes = await fetchOrdersFromDatabaseWithStatus(buildServerQuery());
      if (requestSeqRef.current !== requestId) return;
      const dbFetchSucceeded = !dbRes.error;
      if (dbRes.error) {
        setDbError(dbRes.error);
        setDbAuthExpired(Boolean(dbRes.authExpired));
      } else if (Array.isArray(dbRes.orders) && dbRes.orders.length > 0) {
        reconcileConfirmedDatabaseOrdersInHistory(dbRes.orders);
        onHistoryReconciled?.();
      }
      dbOrdersRef.current = dbRes.orders || [];
      setHasMoreOrders(Boolean(dbRes.hasMore));
      setNextOrderOffset(dbRes.nextOffset ?? null);
      setSearchTruncated(Boolean(dbRes.searchTruncated));
      const latestLocal = loadOrderHistory();
      const merged = mergeDatabaseAndLocalOrders(dbRes.orders || [], latestLocal, {
        dbFetchSucceeded,
      });
      setHistoryOrders(merged);
      setSelectedOrder((prev) =>
        prev ? merged.find((o) => o.id === prev.id) || prev : null
      );
    } catch (err: any) {
      if (requestSeqRef.current !== requestId) return;
      console.warn('Failed to load orders from database:', err);
      setDbError(err?.message || 'Unable to reach database');
      dbOrdersRef.current = [];
      const fallbackLocal = loadOrderHistory();
      const fallbackMerged = mergeDatabaseAndLocalOrders([], fallbackLocal, {
        dbFetchSucceeded: false,
      });
      setHistoryOrders(fallbackMerged);
      setSelectedOrder((prev) =>
        prev ? fallbackMerged.find((o) => o.id === prev.id) || prev : null
      );
    } finally {
      if (requestSeqRef.current === requestId) {
        setIsLoading(false);
      }
    }
  }, [onHistoryReconciled, dateFilter, customStart, customEnd, buildServerQuery]);

  const handleLoadMore = useCallback(async () => {
    if (isLoadingMore || nextOrderOffset === null) return;
    const requestId = ++requestSeqRef.current;
    setIsLoadingMore(true);
    try {
      const res = await fetchOrdersFromDatabaseWithStatus(
        buildServerQuery(nextOrderOffset)
      );
      if (requestSeqRef.current !== requestId) return;
      if (res.error) {
        setDbError(res.error);
        setDbAuthExpired(Boolean(res.authExpired));
        return;
      }
      const existingIds = new Set(dbOrdersRef.current.map((o) => o.id));
      const appended = [
        ...dbOrdersRef.current,
        ...(res.orders || []).filter((o) => !existingIds.has(o.id)),
      ];
      dbOrdersRef.current = appended;
      setHasMoreOrders(Boolean(res.hasMore));
      setNextOrderOffset(res.nextOffset ?? null);
      setSearchTruncated((prev) => prev || Boolean(res.searchTruncated));
      const latestLocal = loadOrderHistory();
      const merged = mergeDatabaseAndLocalOrders(appended, latestLocal, {
        dbFetchSucceeded: true,
      });
      setHistoryOrders(merged);
      setSelectedOrder((prev) =>
        prev ? merged.find((o) => o.id === prev.id) || prev : null
      );
    } catch (err: unknown) {
      if (requestSeqRef.current === requestId) {
        setDbError(err instanceof Error ? err.message : 'Unable to load more orders.');
      }
    } finally {
      if (requestSeqRef.current === requestId) {
        setIsLoadingMore(false);
      }
    }
  }, [isLoadingMore, nextOrderOffset, buildServerQuery]);

  const handleRetrySync = useCallback(
    async (orderId: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      if (!onRetryOrderSync) return;
      setRetryingOrderId(orderId);
      try {
        await onRetryOrderSync(orderId);
        await loadOrders();
      } finally {
        setRetryingOrderId(null);
      }
    },
    [onRetryOrderSync, loadOrders]
  );

  // Debounce text search before issuing a server request
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    if (!isOpen) return;
    void loadOrders();
  }, [isOpen, loadOrders]);

  const handleRefresh = async () => {
    await loadOrders();
  };

  const handleClose = useCallback(() => {
    setSelectedOrder(null);
    setViewMode('operational');
    onClose();
  }, [onClose]);

  // Close on Escape key
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && isOpen) {
        if (selectedOrder) {
          setSelectedOrder(null);
        } else {
          handleClose();
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, selectedOrder, handleClose]);

  // Separate operational orders from read-only pre-cloud legacy local records
  const operationalOrders = useMemo(
    () =>
      historyOrders.filter(
        (o) => classifyLocalOrderSyncStatus(o) !== 'LEGACY_LOCAL_ONLY'
      ),
    [historyOrders]
  );

  const legacyLocalOrders = useMemo(
    () =>
      historyOrders.filter(
        (o) => classifyLocalOrderSyncStatus(o) === 'LEGACY_LOCAL_ONLY'
      ),
    [historyOrders]
  );

  const effectiveViewMode =
    viewMode === 'legacy' && legacyLocalOrders.length > 0 ? 'legacy' : 'operational';

  // Filter & sort operational and legacy orders
  const filteredOperationalOrders = useMemo(() => {
    return filterAndSortOrderHistory(operationalOrders, {
      searchQuery,
      dateFilter,
      customStartDate: customStart,
      customEndDate: customEnd,
      sortOption,
    });
  }, [operationalOrders, searchQuery, dateFilter, customStart, customEnd, sortOption]);

  const filteredLegacyOrders = useMemo(() => {
    return filterAndSortOrderHistory(legacyLocalOrders, {
      searchQuery,
      dateFilter,
      customStartDate: customStart,
      customEndDate: customEnd,
      sortOption,
    });
  }, [legacyLocalOrders, searchQuery, dateFilter, customStart, customEnd, sortOption]);

  const displayedOrders =
    effectiveViewMode === 'legacy' ? filteredLegacyOrders : filteredOperationalOrders;

  const finalizedFilteredOrders = useMemo(() => {
    return filteredOperationalOrders.filter(isOrderFinalizedForReporting);
  }, [filteredOperationalOrders]);

  const pendingOrExcludedCount =
    filteredOperationalOrders.length - finalizedFilteredOrders.length;

  const totalRevenuePaise = useMemo(() => {
    return calculateHistoryRevenuePaise(filteredOperationalOrders);
  }, [filteredOperationalOrders]);

  const lifecycleCounts = useMemo(
    () => summarizeOrderLifecycleCounts(operationalOrders),
    [operationalOrders]
  );

  const actionableUnsyncedCount = lifecycleCounts.outboxPendingTotal;
  const manualAttentionCount = lifecycleCounts.manualAttentionTotal;
  const awaitingOwnerReviewCount = lifecycleCounts.pendingOwnerReview;

  const getOrderRetryAction = useCallback(
    (
      order: PosOrder
    ): { allowed: boolean; label: string; blockedReason?: string } => {
      const status = classifyLocalOrderSyncStatus(order);
      if (status === 'LEGACY_LOCAL_ONLY') {
        return { allowed: false, label: 'Retry Sync' };
      }
      const lifecycleState = mapOrderToLifecycleState(order);
      if (lifecycleState === 'MANUAL_REVIEW') {
        // MANUAL_REVIEW is excluded from the stale-auth clearing path by design,
        // so a record that still carries an auth requirement can never be
        // submitted by signing in again. Offering the action here would send
        // Staff into a sign-in loop that cannot resolve the restriction.
        if (
          Boolean(order.syncRequiresAuth) ||
          order.syncErrorKind === 'auth_expired'
        ) {
          return {
            allowed: false,
            label: 'Recover & Sync',
            blockedReason:
              'This order requires Owner investigation. Its authentication restriction cannot be cleared by signing in again.',
          };
        }
        const recovery = canActorRecoverManualReviewOrder(order, currentActor);
        return {
          allowed: recovery.allowed,
          label: 'Recover & Sync',
          ...(recovery.allowed || !recovery.reason
            ? {}
            : { blockedReason: recovery.reason }),
        };
      }
      if (
        isAutoSyncEligibleState(lifecycleState) &&
        status !== 'PENDING_SYNC'
      ) {
        return { allowed: true, label: 'Retry Sync' };
      }
      return { allowed: false, label: 'Retry Sync' };
    },
    [currentActor]
  );

  if (!isOpen) return null;

  const dateFilterLabels: { id: DateFilterOption; label: string }[] = [
    { id: 'all', label: 'All Orders' },
    { id: 'today', label: 'Today' },
    { id: 'yesterday', label: 'Yesterday' },
    { id: 'week', label: 'Last 7 Days' },
    { id: 'last30', label: 'Last 30 Days' },
    { id: 'custom', label: 'Custom Range' },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Order History"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-2xs animate-in fade-in duration-150"
    >
      <div className="bg-card rounded-2xl border border-border w-full max-w-4xl h-[90vh] max-h-[820px] shadow-2xl flex flex-col overflow-hidden animate-in zoom-in-95 duration-150">
        {selectedOrder ? (
          (() => {
            const selectedRetry = getOrderRetryAction(selectedOrder);
            return (
              <OrderReceiptView
                order={selectedOrder}
                onBack={() => setSelectedOrder(null)}
                onClose={handleClose}
                onRetrySync={
                  onRetryOrderSync && selectedRetry.allowed
                    ? () => handleRetrySync(selectedOrder.id)
                    : undefined
                }
                retryLabel={selectedRetry.label}
                retryBlockedReason={selectedRetry.blockedReason}
                isRetryingSync={retryingOrderId === selectedOrder.id}
              />
            );
          })()
        ) : (
          <>
            {/* Header */}
            <div className="px-5 py-4 border-b border-border bg-elevated flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-primary text-white flex items-center justify-center shadow-xs">
                  <History className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-base font-black text-foreground tracking-tight">
                    Order History & Cloud Transactions
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    Live Supabase Database • Immutable Finalized Receipts
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRefresh}
                  disabled={isLoading}
                  aria-label="Refresh Database Orders"
                  className="h-8 px-2.5 rounded-lg border border-border bg-card hover:bg-elevated text-xs font-bold text-foreground flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 text-brand ${isLoading ? 'animate-spin' : ''}`} />
                  <span className="hidden sm:inline">{isLoading ? 'Refreshing...' : 'Refresh'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleClose}
                  aria-label="Close Order History"
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Metrics Bar */}
            <div className="px-5 py-3 border-b border-border bg-elevated grid grid-cols-2 sm:grid-cols-4 gap-3 shrink-0">
              <div className="bg-card p-2.5 rounded-xl border border-border">
                <div className="text-[10.5px] font-bold text-muted-foreground uppercase tracking-wider">Finalized Orders</div>
                <div className="text-lg font-black text-foreground tabular-nums mt-0.5">{finalizedFilteredOrders.length}</div>
                {pendingOrExcludedCount > 0 && (
                  <div className="text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                    +{pendingOrExcludedCount} pending/excluded
                  </div>
                )}
              </div>

              <div className="bg-card p-2.5 rounded-xl border border-border">
                <div className="text-[10.5px] font-bold text-muted-foreground uppercase tracking-wider">Finalized Sales</div>
                <div className="text-lg font-black text-brand tabular-nums mt-0.5">{formatPaise(totalRevenuePaise)}</div>
              </div>

              <div className="bg-card p-2.5 rounded-xl border border-border">
                <div className="text-[10.5px] font-bold text-muted-foreground uppercase tracking-wider">Avg Ticket</div>
                <div className="text-lg font-black text-foreground tabular-nums mt-0.5">
                  {formatPaise(
                    finalizedFilteredOrders.length > 0
                      ? Math.round(totalRevenuePaise / finalizedFilteredOrders.length)
                      : 0
                  )}
                </div>
              </div>

              <div className="bg-card p-2.5 rounded-xl border border-border">
                <div className="text-[10.5px] font-bold text-muted-foreground uppercase tracking-wider">Database Status</div>
                {dbAuthExpired ? (
                  <div className="text-xs font-bold text-red-700 dark:text-red-300 flex items-center gap-1 mt-1">
                    <AlertCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400" />
                    <span>Auth Expired</span>
                  </div>
                ) : dbError ? (
                  <div className="text-xs font-bold text-amber-700 dark:text-amber-300 flex items-center gap-1 mt-1">
                    <AlertCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    <span>Offline / Local</span>
                  </div>
                ) : actionableUnsyncedCount > 0 ? (
                  <div className="text-xs font-bold text-amber-700 dark:text-amber-300 flex items-center gap-1 mt-1">
                    <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    <span>{actionableUnsyncedCount} Unsynced</span>
                  </div>
                ) : manualAttentionCount > 0 ? (
                  <div className="text-xs font-bold text-red-700 dark:text-red-300 flex items-center gap-1 mt-1">
                    <AlertCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400" />
                    <span>{manualAttentionCount} Manual Attention</span>
                  </div>
                ) : awaitingOwnerReviewCount > 0 ? (
                  <div className="text-xs font-bold text-amber-800 dark:text-amber-300 flex items-center gap-1 mt-1">
                    <Clock className="w-3.5 h-3.5 text-amber-700 dark:text-amber-300" />
                    <span>{awaitingOwnerReviewCount} Awaiting Review</span>
                  </div>
                ) : (
                  <div>
                    <div className="text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center gap-1 mt-1">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span>Cloud Live</span>
                    </div>
                    {legacyLocalOrders.length > 0 && (
                      <div className="text-[10px] font-medium text-muted-foreground mt-0.5">
                        {legacyLocalOrders.length} pre-cloud local
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Search and Filters */}
            <div className="p-3 sm:p-4 border-b border-border bg-card flex flex-col gap-2.5 shrink-0">
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <div className="relative flex-1">
                  <Search className="size-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <Input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search by order number, transaction ID, item, or date..."
                    aria-label="Search orders"
                    className="w-full h-9 pl-9 pr-8 rounded-xl border-border bg-elevated focus:bg-card text-xs font-medium text-foreground"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="Clear order search"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </div>

                <select
                  value={sortOption}
                  onChange={(e) => setSortOption(e.target.value as HistorySortOption)}
                  className="h-9 px-3 rounded-xl border border-border bg-card text-xs font-bold text-foreground focus:outline-none focus:ring-2 focus:ring-ring/30 cursor-pointer"
                >
                  <option value="newest">Newest First</option>
                  <option value="oldest">Oldest First</option>
                  <option value="highest">Highest Amount</option>
                  <option value="lowest">Lowest Amount</option>
                </select>
              </div>

              {/* Date Filter Pills & Optional Legacy Local Toggle */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-1 text-xs">
                <div className="flex items-center gap-1.5 overflow-x-auto">
                  {dateFilterLabels.map((df) => (
                    <button
                      key={df.id}
                      type="button"
                      onClick={() => setDateFilter(df.id)}
                      className={`px-3 py-1 rounded-lg font-bold text-xs shrink-0 transition-all cursor-pointer ${dateFilter === df.id
                        ? 'bg-primary text-white shadow-xs'
                        : 'bg-elevated text-muted-foreground hover:bg-border hover:text-foreground'
                        }`}
                    >
                      {df.label}
                    </button>
                  ))}
                </div>

                {dateFilter === 'custom' && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <label
                      htmlFor="order-history-custom-start"
                      className="text-[11px] font-bold text-muted-foreground"
                    >
                      From
                    </label>
                    <input
                      id="order-history-custom-start"
                      type="date"
                      value={customStart}
                      max={customEnd || undefined}
                      onChange={(e) => setCustomStart(e.target.value)}
                      aria-label="Custom range start date"
                      className="h-7 px-2 rounded-lg border border-border bg-card text-xs font-semibold text-foreground"
                    />
                    <label
                      htmlFor="order-history-custom-end"
                      className="text-[11px] font-bold text-muted-foreground"
                    >
                      To
                    </label>
                    <input
                      id="order-history-custom-end"
                      type="date"
                      value={customEnd}
                      min={customStart || undefined}
                      onChange={(e) => setCustomEnd(e.target.value)}
                      aria-label="Custom range end date"
                      className="h-7 px-2 rounded-lg border border-border bg-card text-xs font-semibold text-foreground"
                    />
                    {customRangeError && (
                      <span
                        role="alert"
                        className="text-[11px] font-bold text-red-700 dark:text-red-300"
                      >
                        {customRangeError}
                      </span>
                    )}
                  </div>
                )}

                {legacyLocalOrders.length > 0 && (
                  <div
                    role="tablist"
                    aria-label="Order History Scope"
                    className="inline-flex items-center rounded-lg border border-border bg-elevated p-0.5 shrink-0"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveViewMode === 'operational'}
                      onClick={() => setViewMode('operational')}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${effectiveViewMode === 'operational'
                        ? 'bg-card text-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground'
                        }`}
                    >
                      Active Orders ({operationalOrders.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveViewMode === 'legacy'}
                      onClick={() => setViewMode('legacy')}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${effectiveViewMode === 'legacy'
                        ? 'bg-slate-700 text-white shadow-2xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                        }`}
                    >
                      Legacy Local ({legacyLocalOrders.length})
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Orders List */}
            <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-2">
              {effectiveViewMode === 'legacy' && (
                <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-subtle px-3.5 py-2.5 text-[11px] text-slate-700 dark:text-slate-300 font-medium">
                  Pre-cloud legacy local records preserved read-only on this browser. They are excluded from finalized sales and cannot be synced to Supabase.
                </div>
              )}

              {displayedOrders.length === 0 ? (
                <div className="text-center py-16 flex flex-col items-center justify-center">
                  <div className="w-12 h-12 rounded-full bg-elevated text-muted-foreground flex items-center justify-center mb-3">
                    <Receipt className="w-6 h-6" />
                  </div>
                  <h3 className="text-sm font-bold text-foreground">
                    {effectiveViewMode === 'legacy'
                      ? 'No matching legacy local records'
                      : 'No completed orders found'}
                  </h3>
                  <p className="text-xs text-muted-foreground mt-1 max-w-xs">
                    {effectiveViewMode === 'legacy'
                      ? 'Adjust your search or date filter to view archived pre-cloud local records.'
                      : 'Completed orders from this terminal are saved directly to the Supabase database.'}
                  </p>
                </div>
              ) : (
                displayedOrders.map((order) => {
                  const status = classifyLocalOrderSyncStatus(order);
                  const lifecycleState = mapOrderToLifecycleState(order);
                  const isSynced = status === 'SYNCED';
                  const isLegacy = status === 'LEGACY_LOCAL_ONLY';
                  const isPending = status === 'PENDING_SYNC';
                  const isPendingReview =
                    status === 'PENDING_OWNER_REVIEW' ||
                    lifecycleState === 'PENDING_OWNER_REVIEW';
                  const isRejected =
                    status === 'REJECTED' || lifecycleState === 'SERVER_REJECTED';
                  const retryAction = getOrderRetryAction(order);
                  const isRetryable = retryAction.allowed;
                  const paymentSummary = getOrderPaymentSummary(order);

                  return (
                    <div
                      key={order.id}
                      data-order-id={order.id}
                      className="w-full rounded-xl border border-border bg-card hover:bg-elevated hover:border-primary/40 transition-all flex items-center justify-between gap-2 shadow-2xs group pr-2"
                    >
                      <button
                        type="button"
                        aria-label={`View receipt for order ${order.token}`}
                        onClick={() => setSelectedOrder(order)}
                        className="flex-1 text-left p-3.5 flex items-center justify-between gap-3 cursor-pointer"
                      >
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 rounded-xl bg-elevated border border-border flex items-center justify-center text-brand font-black text-xs shrink-0">
                            {order.token}
                          </div>

                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-xs text-foreground">
                                {order.totalQuantity} {order.totalQuantity === 1 ? 'item' : 'items'}
                              </span>
                              <span className="text-[10px] text-muted-foreground">
                                {formatOrderDate(order.completedAt)} • {formatOrderTime(order.completedAt)}
                              </span>
                            </div>

                            <div className="text-[11px] text-muted-foreground truncate max-w-xs sm:max-w-md mt-0.5">
                              {order.items
                                .map((it) =>
                                  `${it.quantity}x ${it.productName}${it.variantLabel ? ` (${it.variantLabel})` : ''}`
                                )
                                .join(', ')}
                            </div>
                            {order.syncError && !isSynced && !isLegacy && (
                              <div className={`text-[10px] truncate max-w-xs sm:max-w-md mt-0.5 ${isPendingReview ? 'text-amber-800 dark:text-amber-300 font-semibold' : 'text-red-700 dark:text-red-300'}`}>
                                {order.syncError}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-3 shrink-0">
                          {isSynced ? (
                            <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70 px-2 py-0.5 rounded-full flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                              <span className="hidden sm:inline">Database</span>
                            </span>
                          ) : isLegacy ? (
                            <span className="text-[10px] font-bold text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800/80 border border-slate-300 dark:border-slate-700 px-2 py-0.5 rounded-full flex items-center gap-1">
                              <Clock className="w-3 h-3 text-slate-600 dark:text-slate-400" />
                              <span>Legacy Local</span>
                            </span>
                          ) : isPendingReview ? (
                            <span className="text-[10px] font-bold text-amber-900 dark:text-amber-200 bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700/70 px-2 py-0.5 rounded-full flex items-center gap-1">
                              <Clock className="w-3 h-3 text-amber-700 dark:text-amber-300" />
                              <span>Awaiting Owner Review</span>
                            </span>
                          ) : isRejected ? (
                            <span className="text-[10px] font-bold text-red-900 dark:text-red-200 bg-red-100 dark:bg-red-950/60 border border-red-300 dark:border-red-800/70 px-2 py-0.5 rounded-full flex items-center gap-1">
                              <AlertCircle className="w-3 h-3 text-red-700 dark:text-red-300" />
                              <span>Owner Rejected</span>
                            </span>
                          ) : isPending ? (
                            <span className="text-[10px] font-bold text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-700/70 px-2 py-0.5 rounded-full flex items-center gap-1">
                              <Clock className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                              <span>{order.lifecycleState === 'SYNCING' ? 'Syncing' : 'Pending Sync'}</span>
                            </span>
                          ) : (
                            <span className="text-[10px] font-bold text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 px-2 py-0.5 rounded-full flex items-center gap-1">
                              <AlertCircle className="w-3 h-3 text-red-600 dark:text-red-400" />
                              <span>
                                {lifecycleState === 'MANUAL_REVIEW'
                                  ? 'Manual Attention'
                                  : status === 'SYNC_FAILED'
                                    ? 'Sync Failed'
                                    : 'Local Only'}
                              </span>
                            </span>
                          )}

                          <div className="text-right">
                            <div className="text-sm font-black text-foreground tabular-nums">
                              {formatPaise(order.totalPaise)}
                            </div>
                            <div className="text-[10px] font-bold text-muted-foreground uppercase">
                              {paymentSummary.label}
                            </div>
                            {paymentSummary.upiUtrs.length > 0 && (
                              <div className="text-[9.5px] font-mono text-muted-foreground truncate max-w-[140px]">
                                UTR: {paymentSummary.upiUtrs.join(', ')}
                              </div>
                            )}
                          </div>

                          <ChevronRight className="w-4 h-4 text-muted-foreground group-hover:text-brand transition-colors" />
                        </div>
                      </button>
                      {isRetryable && onRetryOrderSync && (
                        <button
                          type="button"
                          disabled={retryingOrderId === order.id}
                          onClick={(e) => void handleRetrySync(order.id, e)}
                          className="px-2.5 py-1.5 rounded-lg bg-primary text-white text-[10.5px] font-bold shrink-0 cursor-pointer disabled:opacity-50"
                        >
                          {retryingOrderId === order.id ? 'Syncing...' : retryAction.label}
                        </button>
                      )}
                    </div>
                  );
                })
              )}

              {displayedOrders.length > 0 &&
                (searchTruncated ||
                  (hasMoreOrders && nextOrderOffset !== null && effectiveViewMode === 'operational')) && (
                  <div className="pt-2 pb-1 flex flex-col items-center gap-1.5">
                    {searchTruncated && (
                      <p
                        role="status"
                        aria-label="Search result limit reached"
                        className="text-[11px] font-semibold text-amber-800 dark:text-amber-300 text-center"
                      >
                        Many orders match this text search. Results are capped for safety — refine your search to narrow the list.
                      </p>
                    )}
                    {hasMoreOrders &&
                      nextOrderOffset !== null &&
                      effectiveViewMode === 'operational' && (
                        <button
                          type="button"
                          onClick={() => void handleLoadMore()}
                          disabled={isLoadingMore}
                          className="px-3 py-1.5 rounded-lg border border-border bg-elevated hover:bg-card text-xs font-bold text-foreground cursor-pointer disabled:opacity-50"
                        >
                          {isLoadingMore ? 'Loading More Orders...' : 'Load More Orders'}
                        </button>
                      )}
                  </div>
                )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
