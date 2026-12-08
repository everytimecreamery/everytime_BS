'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createClient } from '@/utils/supabase/client';
import { formatPaise } from '@/lib/pos/calculations';
import { resolveBusinessDate } from '@/lib/business-day';
import { getFinalizedSalesSummaryAction } from '@/app/actions/orders';
import {
  getOwnerBillingMonitoringAction,
  type OwnerBillingMonitoringPayload,
} from '@/app/actions/billing-sessions';
import {
  TrendingUp,
  CreditCard,
  ShoppingBag,
  Users,
  Layers,
  Settings2,
  Clock,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Banknote,
  QrCode,
  Store,
  Wifi,
  WifiOff,
  Pencil,
} from 'lucide-react';
import { OwnerOrderEditModal } from './OwnerOrderActionModal';
import { OwnerMenuManagementView } from './menu/OwnerMenuManagementView';
import { StaffManagementView } from './StaffManagementView';
import { BillingMonitoringView } from './BillingMonitoringView';
import { OwnerDailyClosureView } from './OwnerDailyClosureView';

interface OwnerSectionViewProps {
  sectionId: string;
  storeId?: string | null;
}

export function OwnerSectionView({ sectionId, storeId }: OwnerSectionViewProps) {
  switch (sectionId) {
    case 'billing-sessions':
      return <BillingMonitoringView storeId={storeId} />;
    case 'sales':
      return <SalesView storeId={storeId} />;
    case 'reports':
      return <OwnerDailyClosureView storeId={storeId} />;
    case 'menu':
      return <OwnerMenuManagementView />;
    case 'staff-management':
      return <StaffManagementView />;
    case 'settings':
      return <SettingsView />;
    case 'dashboard':
    default:
      return <DashboardView storeId={storeId} />;
  }
}

function formatRelativeTime(
  dateString?: string | null,
  nowMs?: number | null
): string {
  if (!dateString) return 'Never synced';
  if (nowMs == null) return 'Synced';
  const diffMs = nowMs - new Date(dateString).getTime();
  const diffSec = Math.max(0, Math.floor(diffMs / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  return new Date(dateString).toLocaleDateString('en-IN');
}

// -----------------------------------------------------------------------------
// 1. DASHBOARD VIEW (LIVE SUPABASE READS & REALTIME ORDERS)
// -----------------------------------------------------------------------------
function DashboardView({ storeId }: { storeId?: string | null }) {
  const supabase = useMemo(() => createClient(), []);
  const [selectedBusinessDate, setSelectedBusinessDate] = useState<string>(() =>
    resolveBusinessDate()
  );
  const [orders, setOrders] = useState<any[]>([]);
  const [finalizedSummary, setFinalizedSummary] = useState<{
    order_count: number;
    total_sales_paise: number;
    pending_offline_review_count?: number;
  } | null>(null);
  const [terminals, setTerminals] = useState<any[]>([]);
  const [monitoring, setMonitoring] =
    useState<OwnerBillingMonitoringPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [editingOrder, setEditingOrder] = useState<any | null>(null);
  const [nowMs, setNowMs] = useState<number | null>(null);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const targetDate = selectedBusinessDate || resolveBusinessDate();

      if (typeof (supabase as { auth?: { getSession?: () => Promise<{ data?: { session?: unknown } }> } }).auth?.getSession === 'function') {
        const { data: sessionData } = await (
          supabase as { auth: { getSession: () => Promise<{ data?: { session?: unknown } }> } }
        ).auth.getSession();
        if (!sessionData?.session) {
          setMonitoring(null);
          setTerminals([]);
          setOrders([]);
          setFinalizedSummary(null);
          setFetchError('Owner session expired or signed out. Please sign in again.');
          return;
        }
      }

      // 1. Fetch completed orders for selected IST business date (midnight IST rollover)
      let ordersQuery = supabase
        .from('orders')
        .select('*, order_items(*), payments(*)')
        .eq('status', 'COMPLETED')
        .eq('business_date', targetDate);
      if (storeId) {
        ordersQuery = ordersQuery.eq('store_id', storeId);
      }
      const { data: ordersData, error: ordersError } = await ordersQuery.order(
        'client_completed_at',
        { ascending: false }
      );

      if (ordersError) {
        setFetchError(ordersError.message);
      } else if (ordersData) {
        setOrders(ordersData);
      }

      // 1B. Fetch authoritative finalized sales summary for Owner/Staff parity
      try {
        if (typeof getFinalizedSalesSummaryAction === 'function') {
          const sumRes = await getFinalizedSalesSummaryAction({
            startDate: targetDate,
            endDate: targetDate,
          });
          const finalizedBlock = sumRes?.data?.finalized_sales;
          const pendingBlock = sumRes?.data?.pending_offline_review;
          if (
            sumRes?.success &&
            finalizedBlock &&
            typeof finalizedBlock.net_sales_paise === 'number'
          ) {
            setFinalizedSummary({
              order_count: Number(finalizedBlock.order_count || 0),
              total_sales_paise: Number(finalizedBlock.net_sales_paise || 0),
              pending_offline_review_count: Number(pendingBlock?.pending_count || 0),
            });
          } else {
            setFinalizedSummary(null);
          }
        }
      } catch {
        setFinalizedSummary(null);
      }

      // 2. Fetch terminals for staleness badge
      const terminalsBase = supabase.from('terminals').select('*');
      const { data: termData, error: termError } = await (storeId
        ? terminalsBase.eq('store_id', storeId)
        : terminalsBase);

      if (termError) {
        setFetchError((prev) => prev || termError.message);
      } else if (termData) {
        setTerminals(termData);
      }

      // 3. Fetch authoritative store-scoped billing session monitoring snapshot
      try {
        const monitorRes = await getOwnerBillingMonitoringAction();
        if (monitorRes && monitorRes.success && monitorRes.data) {
          setMonitoring(monitorRes.data);
        }
      } catch {
        // Fallback cleanly to direct queries if server action is unavailable
      }
    } catch (err: any) {
      setFetchError(err?.message || 'Failed to load dashboard data.');
    } finally {
      setNowMs(Date.now());
      setLoading(false);
    }
  }, [supabase, selectedBusinessDate, storeId]);

  useEffect(() => {
    const tickTimer = setInterval(() => {
      setNowMs(Date.now());
    }, 15_000);
    return () => clearInterval(tickTimer);
  }, []);

  useEffect(() => {
    fetchData();

    // Realtime subscription for finalized orders matching the owner's store and selected IST business date
    const orderFilter = storeId ? { filter: `store_id=eq.${storeId}` } : {};
    const channel = supabase
      .channel(storeId ? `owner_orders_realtime_${storeId}` : 'owner_orders_realtime')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'orders', ...orderFilter },
        (payload) => {
          const nextOrder = payload.new as {
            id?: string;
            store_id?: string;
            status?: string;
            business_date?: string;
          };
          if (!isEligibleSalesOrder(nextOrder, storeId, selectedBusinessDate)) {
            return;
          }
          setOrders((prev) =>
            applySalesOrderRealtimeEvent(prev, nextOrder, storeId, selectedBusinessDate)
          );
          setFinalizedSummary(null);
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'orders', ...orderFilter },
        (payload) => {
          const nextOrder = payload.new as {
            id?: string;
            store_id?: string;
            status?: string;
            business_date?: string;
          };
          if (storeId && nextOrder?.store_id && nextOrder.store_id !== storeId) {
            return;
          }
          setOrders((prev) =>
            applySalesOrderRealtimeEvent(prev, nextOrder, storeId, selectedBusinessDate)
          );
          setFinalizedSummary(null);
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'orders', ...orderFilter },
        (payload) => {
          const deletedId = (payload.old as { id?: string } | null | undefined)?.id;
          setOrders((prev) => prev.filter((o) => o.id !== deletedId));
          setFinalizedSummary(null);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [fetchData, supabase, selectedBusinessDate, storeId]);

  // Aggregate metrics (strictly finalized COMPLETED orders; excludes pending/rejected offline orders)
  const finalizedOrdersOnly = useMemo(
    () => orders.filter((o) => !o.status || o.status === 'COMPLETED'),
    [orders]
  );
  const grossRevenuePaise = useMemo(
    () =>
      finalizedSummary !== null
        ? finalizedSummary.total_sales_paise
        : finalizedOrdersOnly.reduce((sum, o) => sum + (o.total_paise || 0), 0),
    [finalizedSummary, finalizedOrdersOnly]
  );
  const completedOrderCount =
    finalizedSummary !== null ? finalizedSummary.order_count : finalizedOrdersOnly.length;
  const avgTicketPaise =
    completedOrderCount > 0 ? Math.round(grossRevenuePaise / completedOrderCount) : 0;
  const isViewingToday = selectedBusinessDate === resolveBusinessDate();

  // Merge terminal telemetry & billing session state from direct terminal rows + monitoring action
  const displayTerminals = useMemo(() => {
    const monitoredByTermId = new Map(
      (monitoring?.terminals || []).map((t) => [t.terminal_id, t])
    );

    if (terminals.length > 0) {
      return terminals.map((term) => {
        const m = monitoredByTermId.get(term.id);
        return {
          terminal_id: term.id,
          terminal_number: term.terminal_number || m?.terminal_number || '01',
          device_name:
            term.device_name ||
            m?.device_name ||
            `Counter Terminal #${term.terminal_number || '01'}`,
          last_synced_at: term.last_synced_at ?? m?.last_synced_at ?? null,
          billing_active: Boolean(m?.billing_active),
          status: (m?.status || 'OFF') as 'ON' | 'OFF',
          active_session: m?.active_session || null,
          last_session: m?.last_session || null,
        };
      });
    }

    return (monitoring?.terminals || []).map((m) => ({
      terminal_id: m.terminal_id,
      terminal_number: m.terminal_number || '01',
      device_name:
        m.device_name || `Counter Terminal #${m.terminal_number || '01'}`,
      last_synced_at: m.last_synced_at ?? null,
      billing_active: Boolean(m.billing_active),
      status: m.status,
      active_session: m.active_session,
      last_session: m.last_session,
    }));
  }, [terminals, monitoring]);

  const activeBillingTerminal = useMemo(
    () =>
      displayTerminals.find((t) => t.billing_active && t.active_session) ||
      null,
    [displayTerminals]
  );
  const primaryTerminal = activeBillingTerminal || displayTerminals[0] || null;
  const activeSession = activeBillingTerminal?.active_session || null;

  const sessionStarterLabel = useMemo(() => {
    if (!activeSession) return null;
    const starterStaff =
      activeSession.staff_member_name || activeSession.started_by_name || null;
    if (!starterStaff) return 'Unassigned';
    return activeSession.cashier_code
      ? `${starterStaff} (${activeSession.cashier_code})`
      : starterStaff;
  }, [activeSession]);

  const latestOrderCashierLabel = useMemo(() => {
    if (!activeSession?.latest_order_cashier_name) return null;
    return activeSession.latest_order_cashier_code
      ? `${activeSession.latest_order_cashier_name} (${activeSession.latest_order_cashier_code})`
      : activeSession.latest_order_cashier_name;
  }, [activeSession]);

  return (
    <div className="space-y-6">
      {fetchError && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/60 text-red-800 dark:text-red-200 text-xs flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
          <span>Unable to load live dashboard records: {fetchError}</span>
        </div>
      )}

      {/* Staleness / Terminal Status Bar */}
      <div className="bg-card p-3 sm:px-4 sm:py-3 rounded-xl border border-border shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Store className="w-4 h-4 text-brand" />
          <span className="text-xs font-bold text-foreground">Terminal Sync Monitoring:</span>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {displayTerminals.length === 0 ? (
            <span className="text-xs text-muted-foreground italic">No terminals registered</span>
          ) : (
            displayTerminals.map((term) => {
              const diffMs =
                term.last_synced_at && nowMs !== null
                  ? nowMs - new Date(term.last_synced_at).getTime()
                  : Infinity;
              const isOnline = diffMs < 120_000; // online if synced in last 2 mins

              return (
                <div
                  key={term.terminal_id}
                  aria-label={`Terminal #${term.terminal_number} sync status`}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold border ${
                    isOnline
                      ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800/70'
                      : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 border-zinc-300 dark:border-zinc-700'
                  }`}
                >
                  {isOnline ? (
                    <Wifi className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <WifiOff className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400" />
                  )}
                  <span>
                    Terminal #{term.terminal_number} ({isOnline ? 'Online' : 'Offline'}):
                  </span>
                  <span className="font-normal">
                    {formatRelativeTime(term.last_synced_at, nowMs)}
                  </span>
                  <span
                    className={`ml-1 px-1.5 py-0.2 rounded text-[10px] font-black uppercase ${
                      term.billing_active
                        ? 'bg-emerald-600 text-white'
                        : 'bg-rose-700 text-white'
                    }`}
                  >
                    Billing {term.status}
                  </span>
                </div>
              );
            })
          )}

          <div className="flex items-center gap-1.5">
            <label
              htmlFor="owner-dashboard-business-date"
              className="text-[11px] font-bold text-muted-foreground"
            >
              Business Date (IST):
            </label>
            <input
              id="owner-dashboard-business-date"
              type="date"
              value={selectedBusinessDate}
              onChange={(e) => {
                if (e.target.value) setSelectedBusinessDate(e.target.value);
              }}
              className="h-7 px-2 rounded-lg border border-border bg-elevated text-xs font-bold text-foreground"
            />
          </div>

          <button
            type="button"
            onClick={fetchData}
            aria-label="Refresh Dashboard"
            className="w-7 h-7 rounded-lg border border-border bg-card flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-elevated transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-brand' : ''}`} />
          </button>
        </div>
      </div>

      {/* Metric Cards Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-card p-5 rounded-xl border border-border shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-muted-foreground">
              Gross Sales ({isViewingToday ? 'Today' : selectedBusinessDate})
            </span>
            <div className="w-8 h-8 rounded-lg bg-elevated flex items-center justify-center text-brand">
              <TrendingUp className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-2xl font-black text-foreground tabular-nums tracking-tight">
              {formatPaise(grossRevenuePaise)}
            </div>
            <div className="text-[11px] text-muted-foreground mt-1">
              Finalized Orders Only
              {(finalizedSummary?.pending_offline_review_count ?? 0) > 0 && (
                <span className="ml-1 text-amber-800 dark:text-amber-300 font-semibold">
                  ({finalizedSummary?.pending_offline_review_count} pending review excluded)
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="bg-card p-5 rounded-xl border border-border shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-muted-foreground">Completed Orders</span>
            <div className="w-8 h-8 rounded-lg bg-elevated flex items-center justify-center text-brand">
              <ShoppingBag className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-2xl font-black text-foreground tabular-nums tracking-tight">
              {completedOrderCount}
            </div>
            <div className="text-[11px] text-muted-foreground mt-1">Finalized counter tickets</div>
          </div>
        </div>

        <div className="bg-card p-5 rounded-xl border border-border shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-muted-foreground">Average Ticket Size</span>
            <div className="w-8 h-8 rounded-lg bg-elevated flex items-center justify-center text-brand">
              <CreditCard className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-2xl font-black text-foreground tabular-nums tracking-tight">
              {formatPaise(avgTicketPaise)}
            </div>
            <div className="text-[11px] text-muted-foreground mt-1">Per transaction</div>
          </div>
        </div>

        <div
          aria-label="Live Terminal Billing and Session Attribution"
          className="bg-card p-5 rounded-xl border border-border shadow-xs flex flex-col justify-between"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-muted-foreground">
              Billing & Session Attribution
            </span>
            <span
              className={`px-2 py-0.5 rounded-md text-[10px] font-black uppercase border ${
                activeBillingTerminal
                  ? 'bg-emerald-600 text-white border-emerald-700'
                  : 'bg-rose-700 text-white border-rose-800'
              }`}
            >
              {activeBillingTerminal ? 'Billing ON' : 'Billing OFF'}
            </span>
          </div>
          <div className="mt-3 space-y-1">
            {activeBillingTerminal && activeSession ? (
              <>
                <div className="text-sm font-black text-foreground tracking-tight">
                  Terminal #{activeBillingTerminal.terminal_number}
                  {activeBillingTerminal.device_name
                    ? ` · ${activeBillingTerminal.device_name}`
                    : ''}
                </div>
                <div className="text-xs text-foreground">
                  <span className="font-semibold text-muted-foreground">
                    Session Starter:
                  </span>{' '}
                  <span className="font-bold">{sessionStarterLabel}</span>
                </div>
                <div className="text-xs text-foreground">
                  <span className="font-semibold text-muted-foreground">
                    Order Cashier:
                  </span>{' '}
                  <span className="font-bold">
                    {latestOrderCashierLabel || 'No orders in session yet'}
                  </span>
                </div>
              </>
            ) : (
              <>
                <div className="text-base font-black text-foreground tracking-tight">
                  {primaryTerminal
                    ? `Terminal #${primaryTerminal.terminal_number} (${primaryTerminal.device_name})`
                    : 'No Terminals Registered'}
                </div>
                <div className="text-[11px] text-rose-700 dark:text-rose-400 font-bold">
                  Billing OFF — Counter checkout disabled
                </div>
                {primaryTerminal?.last_session && (
                  <div className="text-[11px] text-muted-foreground">
                    Last Session Starter:{' '}
                    {primaryTerminal.last_session.staff_member_name ||
                      primaryTerminal.last_session.started_by_name ||
                      '—'}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Recent Synced Transactions Feed */}
      <div className="bg-card rounded-xl border border-border p-5 shadow-xs">
        <h3 className="text-sm font-bold text-foreground mb-3">
          Live Synced Orders Feed ({isViewingToday ? 'Today' : selectedBusinessDate})
        </h3>
        {orders.length === 0 ? (
          <div className="text-center py-8 text-xs text-muted-foreground">
            No orders recorded in Supabase {isViewingToday ? 'yet today' : `for ${selectedBusinessDate}`}. Completed orders sync automatically from the counter.
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {orders.slice(0, 10).map((order) => (
              <div key={order.id} className="py-2.5 flex items-center justify-between text-xs">
                <div className="flex items-center gap-2.5">
                  <span className="font-bold text-brand bg-elevated px-2 py-0.5 rounded border border-border">
                    {order.token_terminal ? `${order.token_terminal}-${order.token_seq.toString().padStart(3, '0')}` : `#${order.token_seq}`}
                  </span>
                  <span className="text-muted-foreground">
                    {new Date(order.client_completed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  <span className="font-black text-foreground tabular-nums">
                    {formatPaise(order.total_paise)}
                  </span>
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                    order.status === 'COMPLETED'
                      ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
                      : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700'
                  }`}>
                    {order.status}
                  </span>

                  <div className="flex items-center gap-1 pl-1 border-l border-border">
                    <button
                      type="button"
                      onClick={() => setEditingOrder(order)}
                      aria-label="Inspect Order & Correct Tender"
                      className="p-1 rounded-md border border-border bg-card hover:bg-elevated text-muted-foreground hover:text-brand transition-colors cursor-pointer"
                      title="Inspect Order & Correct Tender"
                    >
                      <Pencil className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <OwnerOrderEditModal
        isOpen={Boolean(editingOrder)}
        order={editingOrder}
        onClose={() => setEditingOrder(null)}
        onSaved={fetchData}
      />
    </div>
  );
}

function isEligibleSalesOrder(
  nextOrder: {
    id?: string;
    store_id?: string;
    status?: string;
    business_date?: string;
  } | null | undefined,
  storeId?: string | null,
  selectedBusinessDate?: string
): boolean {
  if (!nextOrder?.id) {
    return false;
  }
  if (storeId && nextOrder.store_id && nextOrder.store_id !== storeId) {
    return false;
  }
  const isCompleted = nextOrder.status === 'COMPLETED';
  const matchesDate =
    !selectedBusinessDate ||
    !nextOrder.business_date ||
    nextOrder.business_date === selectedBusinessDate;
  return isCompleted && matchesDate;
}

function applySalesOrderRealtimeEvent(
  prev: any[],
  nextOrder: {
    id?: string;
    store_id?: string;
    status?: string;
    business_date?: string;
  } | null | undefined,
  storeId?: string | null,
  selectedBusinessDate?: string
): any[] {
  if (!nextOrder?.id) {
    return prev;
  }
  if (storeId && nextOrder.store_id && nextOrder.store_id !== storeId) {
    return prev;
  }
  if (!isEligibleSalesOrder(nextOrder, storeId, selectedBusinessDate)) {
    return prev.filter((o) => o.id !== nextOrder.id);
  }

  return prev.some((o) => o.id === nextOrder.id)
    ? prev.map((o) => (o.id === nextOrder.id ? { ...o, ...nextOrder } : o))
    : [nextOrder, ...prev];
}

// -----------------------------------------------------------------------------
// 2. SALES VIEW (TRANSACTION LEDGER & TENDER SPLIT)
// -----------------------------------------------------------------------------
function SalesView({ storeId }: { storeId?: string | null }) {
  const supabase = useMemo(() => createClient(), []);
  const [selectedBusinessDate, setSelectedBusinessDate] = useState<string>('');
  const [orders, setOrders] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [editingOrder, setEditingOrder] = useState<any | null>(null);
  const salesOrdersRef = useRef<any[]>([]);
  const salesRequestIdRef = useRef(0);

  useEffect(() => {
    salesOrdersRef.current = orders;
  }, [orders]);

  const loadSales = useCallback(async (options?: { silent?: boolean }) => {
    const requestId = ++salesRequestIdRef.current;
    const silent = options?.silent === true;
    if (!silent) {
      setLoading(true);
    }
    setFetchError(null);
    try {
      if (typeof (supabase as { auth?: { getSession?: () => Promise<{ data?: { session?: unknown } }> } }).auth?.getSession === 'function') {
        const { data: sessionData } = await (
          supabase as { auth: { getSession: () => Promise<{ data?: { session?: unknown } }> } }
        ).auth.getSession();
        if (!sessionData?.session) {
          if (salesRequestIdRef.current === requestId) {
            setOrders([]);
            setPayments([]);
            setFetchError('Owner session expired or signed out. Please sign in again.');
          }
          return;
        }
      }

      let salesOrdersQuery = supabase
        .from('orders')
        .select('*, order_items(*), payments(*)')
        .eq('status', 'COMPLETED');
      if (storeId) {
        salesOrdersQuery = salesOrdersQuery.eq('store_id', storeId);
      }
      if (selectedBusinessDate) {
        salesOrdersQuery = salesOrdersQuery.eq('business_date', selectedBusinessDate);
      }
      const { data: oData, error: oErr } = await salesOrdersQuery
        .order('client_completed_at', { ascending: false })
        .limit(100);

      if (salesRequestIdRef.current !== requestId) {
        return;
      }

      if (oErr) {
        setFetchError(oErr.message);
      } else {
        const completedOrders = (oData || []).filter(
          (ord: { status?: string }) => !ord.status || ord.status === 'COMPLETED'
        );
        setOrders(completedOrders);

        const finalizedPayments = completedOrders.flatMap(
          (ord: { id?: string; payments?: unknown }) =>
            Array.isArray(ord.payments)
              ? ord.payments.map((p: any) => ({
                  ...p,
                  order_id: p?.order_id ?? ord.id,
                }))
              : []
        );

        const completedOrderIdList = completedOrders
          .map((ord: { id?: string }) => ord.id)
          .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);

        if (completedOrders.length === 0) {
          setPayments([]);
        } else if (finalizedPayments.length > 0) {
          setPayments(finalizedPayments);
        } else if (completedOrderIdList.length === 0) {
          setPayments([]);
        } else {
          let paymentsQuery: any = supabase.from('payments').select('*');
          if (typeof paymentsQuery.in === 'function') {
            paymentsQuery = paymentsQuery.in('order_id', completedOrderIdList);
          }
          const { data: pData, error: pErr } = await paymentsQuery.limit(200);

          if (salesRequestIdRef.current !== requestId) {
            return;
          }

          if (pErr) {
            setFetchError((prev) => prev || pErr.message);
          } else {
            const completedOrderIds = new Set(completedOrderIdList);
            setPayments(
              (pData || []).filter(
                (p: { order_id?: string }) => Boolean(p.order_id && completedOrderIds.has(p.order_id))
              )
            );
          }
        }
      }
    } catch (err: any) {
      if (salesRequestIdRef.current === requestId) {
        setFetchError(err?.message || 'Failed to load sales ledger.');
      }
    } finally {
      if (salesRequestIdRef.current === requestId && !silent) {
        setLoading(false);
      }
    }
  }, [supabase, storeId, selectedBusinessDate]);

  useEffect(() => {
    void loadSales();

    const orderFilter = storeId ? { filter: `store_id=eq.${storeId}` } : {};
    const channel = supabase
      .channel(storeId ? `owner_sales_realtime_${storeId}` : 'owner_sales_realtime')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'orders', ...orderFilter },
        (payload) => {
          const nextOrder = payload.new as {
            id?: string;
            store_id?: string;
            status?: string;
            business_date?: string;
            payments?: any[];
          };
          if (!isEligibleSalesOrder(nextOrder, storeId, selectedBusinessDate)) {
            return;
          }
          const alreadyPresent = salesOrdersRef.current.some((o: { id?: string }) => o.id === nextOrder.id);
          setOrders((prev) =>
            applySalesOrderRealtimeEvent(prev, nextOrder, storeId, selectedBusinessDate)
          );
          if (Array.isArray(nextOrder.payments) && nextOrder.payments.length > 0) {
            const taggedPayments = nextOrder.payments.map((p) => ({
              ...p,
              order_id: p?.order_id ?? nextOrder.id,
            }));
            setPayments((prev) => [
              ...prev.filter((p) => p.order_id !== nextOrder.id),
              ...taggedPayments,
            ]);
          } else if (!alreadyPresent) {
            void loadSales({ silent: true });
          }
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'orders', ...orderFilter },
        (payload) => {
          const nextOrder = payload.new as {
            id?: string;
            store_id?: string;
            status?: string;
            business_date?: string;
            payments?: any[];
          };
          if (!nextOrder?.id) {
            return;
          }
          if (storeId && nextOrder.store_id && nextOrder.store_id !== storeId) {
            return;
          }
          const eligible = isEligibleSalesOrder(nextOrder, storeId, selectedBusinessDate);
          const alreadyPresent = salesOrdersRef.current.some((o: { id?: string }) => o.id === nextOrder.id);
          setOrders((prev) =>
            applySalesOrderRealtimeEvent(prev, nextOrder, storeId, selectedBusinessDate)
          );
          if (!eligible) {
            setPayments((prev) => prev.filter((p) => p.order_id !== nextOrder.id));
            return;
          }
          if (Array.isArray(nextOrder.payments) && nextOrder.payments.length > 0) {
            const taggedPayments = nextOrder.payments.map((p) => ({
              ...p,
              order_id: p?.order_id ?? nextOrder.id,
            }));
            setPayments((prev) => [
              ...prev.filter((p) => p.order_id !== nextOrder.id),
              ...taggedPayments,
            ]);
          } else if (!alreadyPresent) {
            void loadSales({ silent: true });
          }
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'orders', ...orderFilter },
        (payload) => {
          const deletedId = (payload.old as { id?: string } | null | undefined)?.id;
          if (!deletedId) {
            return;
          }
          setOrders((prev) => prev.filter((o) => o.id !== deletedId));
          setPayments((prev) => prev.filter((p) => p.order_id !== deletedId));
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [loadSales, supabase, storeId, selectedBusinessDate]);

  // Split payment totals
  const cashTotal = payments.filter((p) => p.method === 'cash').reduce((sum, p) => sum + p.amount_paise, 0);
  const upiTotal = payments.filter((p) => p.method === 'upi').reduce((sum, p) => sum + p.amount_paise, 0);
  const cardTotal = payments.filter((p) => p.method === 'card').reduce((sum, p) => sum + p.amount_paise, 0);

  return (
    <div className="space-y-6">
      {fetchError && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/60 text-red-800 dark:text-red-200 text-xs flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
          <span>Unable to load sales records: {fetchError}</span>
        </div>
      )}

      {/* Payment Tender Split Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-card p-4 rounded-xl border border-border flex items-center justify-between">
          <div>
            <div className="text-xs font-bold text-muted-foreground">Cash Tendered</div>
            <div className="text-xl font-black text-foreground tabular-nums mt-1">{formatPaise(cashTotal)}</div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 flex items-center justify-center">
            <Banknote className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-card p-4 rounded-xl border border-border flex items-center justify-between">
          <div>
            <div className="text-xs font-bold text-muted-foreground">UPI / QR Digital</div>
            <div className="text-xl font-black text-foreground tabular-nums mt-1">{formatPaise(upiTotal)}</div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 flex items-center justify-center">
            <QrCode className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-card p-4 rounded-xl border border-border flex items-center justify-between">
          <div>
            <div className="text-xs font-bold text-muted-foreground">Card / EDC Machine</div>
            <div className="text-xl font-black text-foreground tabular-nums mt-1">{formatPaise(cardTotal)}</div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300 flex items-center justify-center">
            <CreditCard className="w-5 h-5" />
          </div>
        </div>
      </div>

      {/* Orders Table */}
      <div className="bg-card rounded-xl border border-border p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <h3 className="text-sm font-bold text-foreground">
            All Finalized Orders ({selectedBusinessDate || 'All Business Dates'})
          </h3>
          <div className="flex items-center gap-2">
            <label
              htmlFor="owner-sales-business-date"
              className="text-[11px] font-bold text-muted-foreground"
            >
              Business Date:
            </label>
            <input
              id="owner-sales-business-date"
              type="date"
              value={selectedBusinessDate}
              onChange={(e) => setSelectedBusinessDate(e.target.value)}
              className="h-7 px-2 rounded-lg border border-border bg-card text-xs font-semibold text-foreground"
            />
            <button
              type="button"
              onClick={() => setSelectedBusinessDate(resolveBusinessDate())}
              className="h-7 px-2.5 rounded-lg border border-border bg-elevated hover:bg-card text-[11px] font-bold text-foreground cursor-pointer transition-colors"
            >
              Today
            </button>
            {selectedBusinessDate && (
              <button
                type="button"
                onClick={() => setSelectedBusinessDate('')}
                className="h-7 px-2.5 rounded-lg border border-border bg-card hover:bg-elevated text-[11px] font-bold text-muted-foreground cursor-pointer transition-colors"
              >
                All Dates
              </button>
            )}
          </div>
        </div>
        {loading ? (
          <div className="text-center py-8 text-xs text-muted-foreground">Loading sales ledger...</div>
        ) : orders.length === 0 ? (
          <div className="text-center py-8 text-xs text-muted-foreground">No finalized sales found.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-elevated text-muted-foreground font-bold border-b border-border">
                <tr>
                  <th className="p-2.5">Token</th>
                  <th className="p-2.5">Date & Time</th>
                  <th className="p-2.5">Subtotal</th>
                  <th className="p-2.5">Discount</th>
                  <th className="p-2.5">Tax (GST)</th>
                  <th className="p-2.5">Final Total</th>
                  <th className="p-2.5">Status</th>
                  <th className="p-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {orders.map((o) => (
                  <tr key={o.id} className="hover:bg-elevated/50">
                    <td className="p-2.5 font-bold text-brand">
                      {o.token_terminal ? `${o.token_terminal}-${o.token_seq.toString().padStart(3, '0')}` : `#${o.token_seq}`}
                    </td>
                    <td className="p-2.5 text-muted-foreground">{new Date(o.client_completed_at).toLocaleString('en-IN')}</td>
                    <td className="p-2.5 tabular-nums text-foreground">{formatPaise(o.subtotal_paise)}</td>
                    <td className="p-2.5 tabular-nums text-amber-700 dark:text-amber-300">{formatPaise(o.discount_paise)}</td>
                    <td className="p-2.5 tabular-nums text-foreground">{formatPaise(o.tax_paise)}</td>
                    <td className="p-2.5 font-black text-foreground tabular-nums">{formatPaise(o.total_paise)}</td>
                    <td className="p-2.5">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                        o.status === 'COMPLETED'
                          ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
                          : o.status === 'VOID'
                          ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700'
                          : 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800/70'
                      }`}>
                        {o.status}
                      </span>
                    </td>
                    <td className="p-2.5 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditingOrder(o)}
                          aria-label={`Inspect Order ${o.token_seq}`}
                          className="p-1.5 rounded-lg border border-border bg-card hover:bg-elevated text-muted-foreground hover:text-brand transition-colors cursor-pointer"
                          title="Inspect Order & Correct Tender"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <OwnerOrderEditModal
        isOpen={Boolean(editingOrder)}
        order={editingOrder}
        onClose={() => setEditingOrder(null)}
        onSaved={loadSales}
      />
    </div>
  );
}

// -----------------------------------------------------------------------------
// 5. SETTINGS VIEW
// -----------------------------------------------------------------------------
function SettingsView() {
  return (
    <div className="bg-card rounded-xl border border-border p-6 shadow-xs max-w-2xl space-y-4">
      <h3 className="text-sm font-bold text-foreground">Store Settings & Hardware Parameters</h3>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <div className="p-3 bg-elevated rounded-xl border border-border">
          <span className="text-muted-foreground block text-[10px] font-bold uppercase">Store Name</span>
          <span className="font-bold text-foreground text-sm">Everytime Creamery</span>
        </div>
        <div className="p-3 bg-elevated rounded-xl border border-border">
          <span className="text-muted-foreground block text-[10px] font-bold uppercase">Tax Configuration</span>
          <span className="font-bold text-foreground text-sm">5% GST (2.5% CGST + 2.5% SGST)</span>
        </div>
        <div className="p-3 bg-elevated rounded-xl border border-border">
          <span className="text-muted-foreground block text-[10px] font-bold uppercase">Business Day Rollover</span>
          <span className="font-bold text-foreground text-sm">12:00 AM IST (Midnight Daily)</span>
        </div>
        <div className="p-3 bg-elevated rounded-xl border border-border">
          <span className="text-muted-foreground block text-[10px] font-bold uppercase">Thermal Printer Width</span>
          <span className="font-bold text-foreground text-sm">80mm ESC/POS Roll</span>
        </div>
      </div>
    </div>
  );
}
