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
  AlertCircle,
  RefreshCw,
  Banknote,
  QrCode,
  Store,
  Wifi,
  WifiOff,
  Pencil,
  Search,
  Printer,
  CalendarClock,
  ReceiptText,
  Info,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DatePicker } from '@/components/ui/date-picker';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Separator } from '@/components/ui/separator';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { OwnerOrderEditModal } from './OwnerOrderActionModal';
import { SubtleCardEntrance } from '@/components/shared/MotionPrimitives';
import { OwnerMenuManagementView } from './menu/OwnerMenuManagementView';
import { StaffManagementView } from './StaffManagementView';
import { BillingMonitoringView } from './BillingMonitoringView';
import { OwnerReportsView } from './OwnerReportsView';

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
      return <OwnerReportsView storeId={storeId} />;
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
        <Alert variant="destructive" role="alert" className="rounded-xl">
          <AlertCircle className="size-4 shrink-0" />
          <AlertDescription className="text-xs">
            Unable to load live dashboard records: {fetchError}
          </AlertDescription>
        </Alert>
      )}

      {/* Staleness / Terminal Status Bar */}
      <Card className="rounded-2xl border-border/90 shadow-xs py-0">
        <CardContent className="p-3.5 sm:px-5 sm:py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="size-8 rounded-lg bg-elevated border border-border/80 flex items-center justify-center text-brand shrink-0">
              <Store className="size-4" />
            </div>
            <div>
              <span className="text-xs font-bold text-foreground block leading-tight">
                Terminal Sync Monitoring
              </span>
              <span className="text-[11px] text-muted-foreground">
                Live counter heartbeat & billing state
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {displayTerminals.length === 0 ? (
              <span className="text-xs text-muted-foreground italic">
                No terminals registered
              </span>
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
                    className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border ${
                      isOnline
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800/70'
                        : 'bg-elevated text-muted-foreground border-border'
                    }`}
                  >
                    {isOnline ? (
                      <Wifi className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <WifiOff className="size-3.5 text-muted-foreground" />
                    )}
                    <span>
                      Terminal #{term.terminal_number} ({isOnline ? 'Online' : 'Offline'}):
                    </span>
                    <span className="font-normal">
                      {formatRelativeTime(term.last_synced_at, nowMs)}
                    </span>
                    <Badge
                      variant={term.billing_active ? 'success' : 'destructive'}
                      className={`ml-1 h-4.5 px-1.5 text-[10px] font-black uppercase ${
                        term.billing_active
                          ? 'bg-emerald-600 text-white border-emerald-700 dark:bg-emerald-600 dark:text-white'
                          : 'bg-rose-700 text-white border-rose-800 dark:bg-rose-700 dark:text-white'
                      }`}
                    >
                      Billing {term.status}
                    </Badge>
                  </div>
                );
              })
            )}

            <div className="flex items-center gap-1.5">
              <label
                htmlFor="owner-dashboard-business-date"
                className="text-[11px] font-bold text-muted-foreground whitespace-nowrap"
              >
                Business Date (IST):
              </label>
              <DatePicker
                value={selectedBusinessDate}
                onChange={(next) => {
                  if (next) setSelectedBusinessDate(next);
                }}
                ariaLabel="Open dashboard calendar picker"
                className="h-8 text-xs"
              />
              <input
                id="owner-dashboard-business-date"
                type="date"
                value={selectedBusinessDate}
                onChange={(e) => {
                  if (e.target.value) setSelectedBusinessDate(e.target.value);
                }}
                className="sr-only"
              />
            </div>

            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={fetchData}
              aria-label="Refresh Dashboard"
              className="size-8 rounded-lg border-border bg-card text-muted-foreground hover:text-foreground hover:bg-elevated cursor-pointer"
            >
              <RefreshCw className={`size-3.5 ${loading ? 'animate-spin text-brand' : ''}`} />
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Metric Cards Row */}
      {loading && orders.length === 0 && !monitoring ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4" aria-label="Loading dashboard metrics">
          {[0, 1, 2, 3].map((idx) => (
            <Card key={idx} className="rounded-2xl border-border/90 shadow-xs py-0">
              <CardContent className="p-5 space-y-3">
                <Skeleton className="h-3.5 w-28" />
                <Skeleton className="h-7 w-32" />
                <Skeleton className="h-3 w-24" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <SubtleCardEntrance index={0} className="h-full">
          <Card className="rounded-2xl border-border/90 shadow-xs hover:shadow-sm transition-shadow duration-150 py-0 h-full">
            <CardContent className="p-5 flex flex-col justify-between h-full">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-muted-foreground">
                  Gross Sales ({isViewingToday ? 'Today' : selectedBusinessDate})
                </span>
                <div className="size-9 rounded-xl bg-elevated border border-border/70 flex items-center justify-center text-brand shrink-0">
                  <TrendingUp className="size-4" />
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
            </CardContent>
          </Card>
          </SubtleCardEntrance>

          <SubtleCardEntrance index={1} className="h-full">
          <Card className="rounded-2xl border-border/90 shadow-xs hover:shadow-sm transition-shadow duration-150 py-0 h-full">
            <CardContent className="p-5 flex flex-col justify-between h-full">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-muted-foreground">
                  Completed Orders
                </span>
                <div className="size-9 rounded-xl bg-elevated border border-border/70 flex items-center justify-center text-brand shrink-0">
                  <ShoppingBag className="size-4" />
                </div>
              </div>
              <div className="mt-4">
                <div className="text-2xl font-black text-foreground tabular-nums tracking-tight">
                  {completedOrderCount}
                </div>
                <div className="text-[11px] text-muted-foreground mt-1">
                  Finalized counter tickets
                </div>
              </div>
            </CardContent>
          </Card>
          </SubtleCardEntrance>

          <SubtleCardEntrance index={2} className="h-full">
          <Card className="rounded-2xl border-border/90 shadow-xs hover:shadow-sm transition-shadow duration-150 py-0 h-full">
            <CardContent className="p-5 flex flex-col justify-between h-full">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-muted-foreground">
                  Average Ticket Size
                </span>
                <div className="size-9 rounded-xl bg-elevated border border-border/70 flex items-center justify-center text-brand shrink-0">
                  <CreditCard className="size-4" />
                </div>
              </div>
              <div className="mt-4">
                <div className="text-2xl font-black text-foreground tabular-nums tracking-tight">
                  {formatPaise(avgTicketPaise)}
                </div>
                <div className="text-[11px] text-muted-foreground mt-1">
                  Per transaction
                </div>
              </div>
            </CardContent>
          </Card>
          </SubtleCardEntrance>

          <SubtleCardEntrance index={3} className="h-full">
          <Card
            aria-label="Live Terminal Billing and Session Attribution"
            className="rounded-2xl border-border/90 shadow-xs hover:shadow-sm transition-shadow duration-150 py-0 h-full"
          >
            <CardContent className="p-5 flex flex-col justify-between h-full">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-muted-foreground">
                  Billing & Session Attribution
                </span>
                <Badge
                  variant={activeBillingTerminal ? 'success' : 'destructive'}
                  className={`h-5 px-2 text-[10px] font-black uppercase ${
                    activeBillingTerminal
                      ? 'bg-emerald-600 text-white border-emerald-700 dark:bg-emerald-600 dark:text-white'
                      : 'bg-rose-700 text-white border-rose-800 dark:bg-rose-700 dark:text-white'
                  }`}
                >
                  {activeBillingTerminal ? 'Billing ON' : 'Billing OFF'}
                </Badge>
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
            </CardContent>
          </Card>
          </SubtleCardEntrance>
        </div>
      )}

      {/* Recent Synced Transactions Feed */}
      <Card className="rounded-2xl border-border/90 shadow-xs py-0">
        <CardHeader className="px-5 pt-5 pb-3 border-b border-border/70 flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle className="text-sm font-bold text-foreground">
              Live Synced Orders Feed ({isViewingToday ? 'Today' : selectedBusinessDate})
            </CardTitle>
            <CardDescription className="text-xs">
              Latest finalized transactions synced in real time from the counter.
            </CardDescription>
          </div>
          {orders.length > 0 && (
            <Badge variant="subtle" className="tabular-nums">
              Showing {Math.min(orders.length, 10)} of {orders.length}
            </Badge>
          )}
        </CardHeader>
        <CardContent className="p-5 pt-3">
          {orders.length === 0 ? (
            <Empty className="py-8 border-0">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ShoppingBag className="size-5 text-brand" />
                </EmptyMedia>
                <EmptyTitle className="text-sm font-bold">No finalized orders yet</EmptyTitle>
                <EmptyDescription className="text-xs">
                  No orders recorded in Supabase {isViewingToday ? 'yet today' : `for ${selectedBusinessDate}`}. Completed orders sync automatically from the counter.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="divide-y divide-border/60">
              {orders.slice(0, 10).map((order) => (
                <div
                  key={order.id}
                  className="py-3 flex items-center justify-between gap-3 text-xs hover:bg-elevated/40 -mx-2 px-2 rounded-lg transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="font-mono font-bold text-brand bg-elevated px-2.5 py-1 rounded-lg border border-border/80 shrink-0">
                      {order.token_terminal
                        ? `${order.token_terminal}-${order.token_seq.toString().padStart(3, '0')}`
                        : `#${order.token_seq}`}
                    </span>
                    <span className="text-muted-foreground tabular-nums">
                      {new Date(order.client_completed_at).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="font-black text-foreground tabular-nums text-sm">
                      {formatPaise(order.total_paise)}
                    </span>
                    <Badge
                      variant={order.status === 'COMPLETED' ? 'success' : 'subtle'}
                      className="text-[10px] font-bold uppercase"
                    >
                      {order.status}
                    </Badge>

                    <div className="flex items-center gap-1 pl-2 border-l border-border">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-xs"
                        onClick={() => setEditingOrder(order)}
                        aria-label="Inspect Order & Correct Tender"
                        className="size-7 rounded-lg border-border bg-card hover:bg-elevated text-muted-foreground hover:text-brand cursor-pointer"
                        title="Inspect Order & Correct Tender"
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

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
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [page, setPage] = useState<number>(1);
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

  const filteredOrders = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return orders;
    return orders.filter((o) => {
      const tokenStr = o.token_terminal
        ? `${o.token_terminal}-${String(o.token_seq).padStart(3, '0')}`
        : `#${o.token_seq}`;
      return (
        tokenStr.toLowerCase().includes(q) ||
        String(o.id || '').toLowerCase().includes(q) ||
        String(o.status || '').toLowerCase().includes(q)
      );
    });
  }, [orders, searchTerm]);

  const PAGE_SIZE = 15;
  const totalPages = Math.max(1, Math.ceil(filteredOrders.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedOrders = filteredOrders.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE
  );

  return (
    <div className="space-y-6">
      {fetchError && (
        <Alert variant="destructive" role="alert" className="rounded-xl">
          <AlertCircle className="size-4 shrink-0" />
          <AlertDescription className="text-xs">
            Unable to load sales records: {fetchError}
          </AlertDescription>
        </Alert>
      )}

      {/* Payment Tender Split Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="rounded-2xl border-border/90 shadow-xs py-0">
          <CardContent className="p-5 flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-muted-foreground">Cash Tendered</div>
              <div className="text-2xl font-black text-foreground tabular-nums mt-1.5">
                {formatPaise(cashTotal)}
              </div>
            </div>
            <div className="size-11 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200/70 dark:border-emerald-800/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
              <Banknote className="size-5" />
            </div>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-border/90 shadow-xs py-0">
          <CardContent className="p-5 flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-muted-foreground">UPI / QR Digital</div>
              <div className="text-2xl font-black text-foreground tabular-nums mt-1.5">
                {formatPaise(upiTotal)}
              </div>
            </div>
            <div className="size-11 rounded-xl bg-blue-50 dark:bg-blue-950/50 border border-blue-200/70 dark:border-blue-800/60 text-blue-700 dark:text-blue-300 flex items-center justify-center shrink-0">
              <QrCode className="size-5" />
            </div>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-border/90 shadow-xs py-0">
          <CardContent className="p-5 flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-muted-foreground">Card / EDC Machine</div>
              <div className="text-2xl font-black text-foreground tabular-nums mt-1.5">
                {formatPaise(cardTotal)}
              </div>
            </div>
            <div className="size-11 rounded-xl bg-purple-50 dark:bg-purple-950/50 border border-purple-200/70 dark:border-purple-800/60 text-purple-700 dark:text-purple-300 flex items-center justify-center shrink-0">
              <CreditCard className="size-5" />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Orders Table */}
      <Card className="rounded-2xl border-border/90 shadow-xs py-0">
        <CardHeader className="px-5 pt-5 pb-4 border-b border-border/70 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="text-sm font-bold text-foreground">
              All Finalized Orders ({selectedBusinessDate || 'All Business Dates'})
            </CardTitle>
            <CardDescription className="text-xs">
              Audited sales ledger with tender inspection and payment correction.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-44 sm:w-52">
              <Search className="size-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                type="text"
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setPage(1);
                }}
                placeholder="Search token..."
                aria-label="Search sales orders"
                className="h-8 pl-8 text-xs bg-card border-border rounded-lg"
              />
            </div>

            <div className="flex items-center gap-1.5">
              <label
                htmlFor="owner-sales-business-date"
                className="text-[11px] font-bold text-muted-foreground whitespace-nowrap"
              >
                Business Date:
              </label>
              <DatePicker
                value={selectedBusinessDate}
                onChange={(next) => {
                  setSelectedBusinessDate(next);
                  setPage(1);
                }}
                allowClear
                placeholder="All dates"
                ariaLabel="Open sales calendar picker"
                className="h-8 text-xs"
              />
              <input
                id="owner-sales-business-date"
                type="date"
                value={selectedBusinessDate}
                onChange={(e) => {
                  setSelectedBusinessDate(e.target.value);
                  setPage(1);
                }}
                className="sr-only"
              />
            </div>

            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                setSelectedBusinessDate(resolveBusinessDate());
                setPage(1);
              }}
              className="h-8 px-2.5 rounded-lg bg-elevated hover:bg-card text-[11px] font-bold cursor-pointer"
            >
              Today
            </Button>
            {selectedBusinessDate && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  setSelectedBusinessDate('');
                  setPage(1);
                }}
                className="h-8 px-2.5 rounded-lg text-[11px] font-bold text-muted-foreground cursor-pointer"
              >
                All Dates
              </Button>
            )}
          </div>
        </CardHeader>

        <CardContent className="p-0">
          {loading ? (
            <div className="p-5 space-y-2.5" aria-label="Loading sales ledger">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : filteredOrders.length === 0 ? (
            <Empty className="py-10 border-0">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ReceiptText className="size-5 text-brand" />
                </EmptyMedia>
                <EmptyTitle className="text-sm font-bold">No finalized sales found</EmptyTitle>
                <EmptyDescription className="text-xs">
                  {searchTerm
                    ? `No finalized orders match "${searchTerm}".`
                    : 'No finalized sales records exist for the selected date filter.'}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              <div className="overflow-x-auto">
                <Table className="text-xs">
                  <TableHeader className="bg-elevated/80">
                    <TableRow className="border-border hover:bg-transparent">
                      <TableHead className="px-4 py-2.5 font-bold text-muted-foreground">Token</TableHead>
                      <TableHead className="px-4 py-2.5 font-bold text-muted-foreground">Date & Time</TableHead>
                      <TableHead className="px-4 py-2.5 font-bold text-muted-foreground">Subtotal</TableHead>
                      <TableHead className="px-4 py-2.5 font-bold text-muted-foreground">Discount</TableHead>
                      <TableHead className="px-4 py-2.5 font-bold text-muted-foreground">Tax (GST)</TableHead>
                      <TableHead className="px-4 py-2.5 font-bold text-muted-foreground">Final Total</TableHead>
                      <TableHead className="px-4 py-2.5 font-bold text-muted-foreground">Status</TableHead>
                      <TableHead className="px-4 py-2.5 text-right font-bold text-muted-foreground">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="divide-y divide-border/50">
                    {paginatedOrders.map((o) => (
                      <TableRow key={o.id} className="hover:bg-elevated/50 border-border/50">
                        <TableCell className="px-4 py-2.5 font-mono font-bold text-brand">
                          {o.token_terminal
                            ? `${o.token_terminal}-${o.token_seq.toString().padStart(3, '0')}`
                            : `#${o.token_seq}`}
                        </TableCell>
                        <TableCell className="px-4 py-2.5 text-muted-foreground tabular-nums">
                          {new Date(o.client_completed_at).toLocaleString('en-IN')}
                        </TableCell>
                        <TableCell className="px-4 py-2.5 tabular-nums text-foreground">
                          {formatPaise(o.subtotal_paise)}
                        </TableCell>
                        <TableCell className="px-4 py-2.5 tabular-nums text-amber-700 dark:text-amber-300">
                          {formatPaise(o.discount_paise)}
                        </TableCell>
                        <TableCell className="px-4 py-2.5 tabular-nums text-foreground">
                          {formatPaise(o.tax_paise)}
                        </TableCell>
                        <TableCell className="px-4 py-2.5 font-black text-foreground tabular-nums">
                          {formatPaise(o.total_paise)}
                        </TableCell>
                        <TableCell className="px-4 py-2.5">
                          <Badge
                            variant={
                              o.status === 'COMPLETED'
                                ? 'success'
                                : o.status === 'VOID'
                                  ? 'subtle'
                                  : 'destructive'
                            }
                            className="text-[10px] font-bold uppercase"
                          >
                            {o.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="px-4 py-2.5 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-xs"
                              onClick={() => setEditingOrder(o)}
                              aria-label={`Inspect Order ${o.token_seq}`}
                              className="size-7 rounded-lg border-border bg-card hover:bg-elevated text-muted-foreground hover:text-brand cursor-pointer"
                              title="Inspect Order & Correct Tender"
                            >
                              <Pencil className="size-3.5" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {totalPages > 1 && (
                <div className="px-5 py-3 border-t border-border/70 bg-elevated/40 flex items-center justify-between text-xs">
                  <span className="text-muted-foreground tabular-nums">
                    Page {safePage} of {totalPages} ({filteredOrders.length} orders)
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={safePage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="cursor-pointer"
                    >
                      Previous
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      className="cursor-pointer"
                    >
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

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
    <div className="max-w-3xl space-y-5">
      <Card className="rounded-2xl border-border/90 shadow-xs py-0">
        <CardHeader className="px-6 pt-5 pb-4 border-b border-border/70 flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base font-bold text-foreground">
              Store Settings & Hardware Parameters
            </CardTitle>
            <CardDescription className="text-xs">
              Authoritative tax, business-day rollover, and thermal receipt configuration.
            </CardDescription>
          </div>
          <Badge variant="brand">Active Policy</Badge>
        </CardHeader>

        <CardContent className="p-6 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div className="p-4 bg-elevated/80 rounded-xl border border-border/80 flex items-start gap-3">
              <div className="size-8 rounded-lg bg-card border border-border flex items-center justify-center text-brand shrink-0">
                <Store className="size-4" />
              </div>
              <div>
                <span className="text-muted-foreground block text-[10px] font-bold uppercase tracking-wider">
                  Store Name
                </span>
                <span className="font-bold text-foreground text-sm mt-0.5 block">
                  Everytime Creamery
                </span>
              </div>
            </div>

            <div className="p-4 bg-elevated/80 rounded-xl border border-border/80 flex items-start gap-3">
              <div className="size-8 rounded-lg bg-card border border-border flex items-center justify-center text-brand shrink-0">
                <ReceiptText className="size-4" />
              </div>
              <div>
                <span className="text-muted-foreground block text-[10px] font-bold uppercase tracking-wider">
                  Tax Configuration
                </span>
                <span className="font-bold text-foreground text-sm mt-0.5 block">
                  5% GST (2.5% CGST + 2.5% SGST)
                </span>
              </div>
            </div>

            <div className="p-4 bg-elevated/80 rounded-xl border border-border/80 flex items-start gap-3">
              <div className="size-8 rounded-lg bg-card border border-border flex items-center justify-center text-brand shrink-0">
                <CalendarClock className="size-4" />
              </div>
              <div>
                <span className="text-muted-foreground block text-[10px] font-bold uppercase tracking-wider">
                  Business Day Rollover
                </span>
                <span className="font-bold text-foreground text-sm mt-0.5 block">
                  12:00 AM IST (Midnight Daily)
                </span>
              </div>
            </div>

            <div className="p-4 bg-elevated/80 rounded-xl border border-border/80 flex items-start gap-3">
              <div className="size-8 rounded-lg bg-card border border-border flex items-center justify-center text-brand shrink-0">
                <Printer className="size-4" />
              </div>
              <div>
                <span className="text-muted-foreground block text-[10px] font-bold uppercase tracking-wider">
                  Thermal Printer Width
                </span>
                <span className="font-bold text-foreground text-sm mt-0.5 block">
                  80mm ESC/POS Roll
                </span>
              </div>
            </div>
          </div>

          <Separator />

          <Alert className="rounded-xl bg-elevated/60 border-border">
            <Info className="size-4 text-brand shrink-0" />
            <AlertDescription className="text-xs text-muted-foreground">
              Financial tax rates, midnight IST business-date rollover, and no-refund accounting rules are enforced server-side in PostgreSQL to preserve audit integrity.
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    </div>
  );
}
