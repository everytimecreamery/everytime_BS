'use client';

import React, {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from 'react';
import { createClient } from '@/utils/supabase/client';
import { formatPaise } from '@/lib/pos/calculations';
import {
  getOwnerBillingMonitoringAction,
  getBillingSessionDetailsAction,
  reviewDelayedOfflineOrderAction,
  type OwnerBillingMonitoringPayload,
  type BillingSessionSummary,
  type BillingSessionDetailPayload,
  type DelayedOfflineOrderReviewItem,
} from '@/app/actions/billing-sessions';
import {
  Clock,
  Store,
  RefreshCw,
  AlertCircle,
  Eye,
  X,
  Bell,
  History,
  Activity,
  Receipt,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';

function formatDurationSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${pad(hours)}h ${pad(minutes)}m ${pad(seconds)}s`;
  }
  return `${pad(minutes)}m ${pad(seconds)}s`;
}

function formatTimestampIST(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
}

interface BillingMonitoringViewProps {
  pollIntervalMs?: number;
  enableSse?: boolean;
  storeId?: string | null;
}

export function BillingMonitoringView({
  pollIntervalMs = 10000,
  enableSse = true,
  storeId = null,
}: BillingMonitoringViewProps) {
  const supabase = useMemo(() => createClient(), []);
  const [monitoring, setMonitoring] =
    useState<OwnerBillingMonitoringPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'STOPPED'>(
    'ALL'
  );
  const [liveNotifications, setLiveNotifications] = useState<
    Array<{ id: string; message: string; timestamp: string; type: 'start' | 'stop' | 'order' }>
  >([]);
  const [nowTickMs, setNowTickMs] = useState<number | null>(null);
  const [lastSnapshotAt, setLastSnapshotAt] = useState<number | null>(null);
  const [snapshotStale, setSnapshotStale] = useState(false);
  const [liveStreamConnected, setLiveStreamConnected] = useState(false);

  // Detail inspection drawer/modal state
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null
  );
  const [sessionDetail, setSessionDetail] =
    useState<BillingSessionDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Delayed Offline Order Owner Review state
  const [reviewActionOrderId, setReviewActionOrderId] = useState<string | null>(
    null
  );
  const [rejectingOrderId, setRejectingOrderId] = useState<string | null>(null);
  const [rejectionReasons, setRejectionReasons] = useState<
    Record<string, string>
  >({});
  const [approvalDateChoices, setApprovalDateChoices] = useState<
    Record<string, 'SERVER_RECEIVED_DATE' | 'CLAIMED_DATE'>
  >({});
  const [reviewFeedback, setReviewFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const prevSnapshotRef = useRef<OwnerBillingMonitoringPayload | null>(null);
  const selectedSessionIdRef = useRef<string | null>(null);
  selectedSessionIdRef.current = selectedSessionId;
  const authTerminatedRef = useRef(false);
  const eventSourceRef = useRef<EventSource | null>(null);

  // Tick every second so active session durations update live without waiting for network
  useEffect(() => {
    const timer = setInterval(() => {
      setNowTickMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const detectAndEmitNotifications = useCallback(
    (nextData: OwnerBillingMonitoringPayload) => {
      const prev = prevSnapshotRef.current;
      prevSnapshotRef.current = nextData;
      if (!prev) return;

      const newAlerts: Array<{
        id: string;
        message: string;
        timestamp: string;
        type: 'start' | 'stop' | 'order';
      }> = [];

      for (const nextTerm of nextData.terminals) {
        const prevTerm = prev.terminals.find(
          (t) => t.terminal_id === nextTerm.terminal_id
        );
        if (!prevTerm) continue;

        const termLabel = `${nextTerm.store_name} · Terminal #${nextTerm.terminal_number}`;

        if (!prevTerm.billing_active && nextTerm.billing_active && nextTerm.active_session) {
          const staff =
            nextTerm.active_session.staff_member_name ||
            nextTerm.active_session.started_by_name ||
            'Staff';
          newAlerts.push({
            id: `start-${nextTerm.active_session.session_id}-${Date.now()}`,
            type: 'start',
            timestamp: nextTerm.active_session.started_at,
            message: `Billing STARTED on ${termLabel} by ${staff}`,
          });
        } else if (prevTerm.billing_active && !nextTerm.billing_active) {
          const stoppedSess = nextTerm.last_session;
          const staff =
            stoppedSess?.stopped_by_name ||
            stoppedSess?.staff_member_name ||
            'Staff';
          newAlerts.push({
            id: `stop-${stoppedSess?.session_id || nextTerm.terminal_id}-${Date.now()}`,
            type: 'stop',
            timestamp: stoppedSess?.stopped_at || nextData.server_now,
            message: `Billing STOPPED on ${termLabel} by ${staff} (${stoppedSess?.order_count ?? 0} orders · ${formatPaise(stoppedSess?.sales_total_paise ?? 0)})`,
          });
        } else if (
          prevTerm.billing_active &&
          nextTerm.billing_active &&
          prevTerm.active_session &&
          nextTerm.active_session &&
          nextTerm.active_session.order_count >
            prevTerm.active_session.order_count
        ) {
          const diffOrders =
            nextTerm.active_session.order_count -
            prevTerm.active_session.order_count;
          newAlerts.push({
            id: `order-${nextTerm.active_session.session_id}-${nextTerm.active_session.order_count}`,
            type: 'order',
            timestamp: nextData.server_now,
            message: `${diffOrders} new order(s) completed on ${termLabel} — Session total now ${formatPaise(nextTerm.active_session.sales_total_paise)} (${nextTerm.active_session.order_count} orders)`,
          });
        }
      }

      if (newAlerts.length > 0) {
        setLiveNotifications((curr) => [...newAlerts, ...curr].slice(0, 8));
      }
    },
    []
  );

  const loadSessionDetail = useCallback(async (sessionId: string, silent = false) => {
    if (!silent) {
      setDetailLoading(true);
      setDetailError(null);
    }
    try {
      const res = await getBillingSessionDetailsAction(sessionId);
      if (!res.success || !res.data) {
        if (!silent) {
          setDetailError(res.error || 'Failed to load session order details.');
        }
        return;
      }
      setSessionDetail(res.data);
    } catch (err: any) {
      if (!silent) {
        setDetailError(err?.message || 'Unexpected error loading session details.');
      }
    } finally {
      if (!silent) {
        setDetailLoading(false);
      }
    }
  }, []);

  const fetchMonitoringSnapshot = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await getOwnerBillingMonitoringAction();
        if (!res.success || !res.data) {
          const errMsg = res.error || 'Failed to fetch billing monitoring data.';
          const isAuthFailure =
            /authentication required|forbidden|unauthorized|session expired/i.test(
              errMsg
            );
          if (isAuthFailure) {
            authTerminatedRef.current = true;
            if (eventSourceRef.current) {
              eventSourceRef.current.close();
              eventSourceRef.current = null;
            }
            setError(errMsg);
          } else if (!silent) {
            setError(errMsg);
          }
          setSnapshotStale(true);
          return;
        }
        authTerminatedRef.current = false;
        detectAndEmitNotifications(res.data);
        setMonitoring(res.data);
        setNowTickMs(Date.now());
        setLastSnapshotAt(Date.now());
        setSnapshotStale(false);
        setError(null);

        if (selectedSessionIdRef.current) {
          void loadSessionDetail(selectedSessionIdRef.current, true);
        }
      } catch (err: any) {
        if (!silent) {
          setError(err?.message || 'Network error fetching billing monitoring data.');
        }
        setSnapshotStale(true);
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [detectAndEmitNotifications, loadSessionDetail]
  );

  // Initial load
  useEffect(() => {
    void fetchMonitoringSnapshot(false);
  }, [fetchMonitoringSnapshot]);

  // 1. Server-Sent Events (SSE) BFF stream connection
  useEffect(() => {
    if (!enableSse || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return;
    }
    if (authTerminatedRef.current) {
      return;
    }

    let disposed = false;
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/owner/billing-stream');
      eventSourceRef.current = es;
      es.addEventListener('monitoring_update', (event: MessageEvent) => {
        try {
          const payload = JSON.parse(event.data) as OwnerBillingMonitoringPayload;
          if (payload && Array.isArray(payload.terminals)) {
            authTerminatedRef.current = false;
            detectAndEmitNotifications(payload);
            setMonitoring(payload);
            setLiveStreamConnected(true);
            setLastSnapshotAt(Date.now());
            setSnapshotStale(false);
            setError(null);
            setLoading(false);
          }
        } catch {
          // ignore malformed event
        }
      });
      es.addEventListener('auth_error', (event: MessageEvent) => {
        let message = 'Owner session expired or unauthorized. Please sign in again.';
        try {
          const parsed = JSON.parse(event.data) as { error?: string };
          if (parsed?.error) message = parsed.error;
        } catch {
          // use default message
        }
        authTerminatedRef.current = true;
        setLiveStreamConnected(false);
        setError(message);
        setLoading(false);
        es?.close();
        if (eventSourceRef.current === es) {
          eventSourceRef.current = null;
        }
      });
      es.onerror = () => {
        if (disposed || authTerminatedRef.current || typeof fetch !== 'function') {
          return;
        }
        setLiveStreamConnected(false);
        void fetch('/api/owner/billing-stream?mode=snapshot', {
          credentials: 'same-origin',
        })
          .then(async (probe) => {
            if (disposed) return;
            if (probe.status === 401 || probe.status === 403) {
              let errText =
                probe.status === 401
                  ? 'Authentication required. Please sign in again.'
                  : 'Forbidden: Owner access required.';
              try {
                const body = (await probe.json()) as { error?: string };
                if (body?.error) errText = body.error;
              } catch {
                // ignore JSON parse error
              }
              authTerminatedRef.current = true;
              setError(errText);
              setLoading(false);
              es?.close();
              if (eventSourceRef.current === es) {
                eventSourceRef.current = null;
              }
            }
          })
          .catch(() => {
            // transient network error; allow EventSource to retry
          });
      };
    } catch {
      // fallback to realtime & polling
    }

    return () => {
      disposed = true;
      if (es) {
        es.close();
        if (eventSourceRef.current === es) {
          eventSourceRef.current = null;
        }
      }
    };
  }, [enableSse, detectAndEmitNotifications]);

  const effectiveStoreId =
    storeId ||
    monitoring?.store_id ||
    monitoring?.terminals?.[0]?.store_id ||
    null;

  // 2. Store-scoped Supabase Realtime subscription on billing_sessions, billing_session_events,
  // orders, and delayed_offline_orders (backed by PostgreSQL store-scoped RLS policies).
  useEffect(() => {
    if (!effectiveStoreId) {
      return;
    }

    const storeFilter = `store_id=eq.${effectiveStoreId}`;
    const channel = supabase
      .channel(`owner-billing-monitoring-realtime-${effectiveStoreId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'billing_sessions', filter: storeFilter },
        () => {
          void fetchMonitoringSnapshot(true);
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'billing_session_events', filter: storeFilter },
        () => {
          void fetchMonitoringSnapshot(true);
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'orders', filter: storeFilter },
        () => {
          void fetchMonitoringSnapshot(true);
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'delayed_offline_orders', filter: storeFilter },
        () => {
          void fetchMonitoringSnapshot(true);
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
  }, [supabase, fetchMonitoringSnapshot, effectiveStoreId]);

  // 3. Automatic Polling Fallback so owner sees changes even if WebSockets/SSE are blocked
  useEffect(() => {
    if (!pollIntervalMs || pollIntervalMs <= 0) return;
    const timer = setInterval(() => {
      if (authTerminatedRef.current) return;
      void fetchMonitoringSnapshot(true);
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [pollIntervalMs, fetchMonitoringSnapshot]);

  const handleOpenSessionDetails = (sessionId: string) => {
    setSelectedSessionId(sessionId);
    setSessionDetail(null);
    void loadSessionDetail(sessionId, false);
  };

  const handleCloseSessionDetails = () => {
    setSelectedSessionId(null);
    setSessionDetail(null);
    setDetailError(null);
  };

  const handleApproveDelayedOrder = async (item: DelayedOfflineOrderReviewItem) => {
    const orderId = item.id;
    if (reviewActionOrderId) return;

    const serverReceivedDate = item.server_received_date || item.business_date;
    const claimedDate = item.claimed_business_date || null;
    const isClaimedValid = Boolean(item.claimed_business_date_valid && claimedDate);
    const chosenMode: 'SERVER_RECEIVED_DATE' | 'CLAIMED_DATE' =
      isClaimedValid && approvalDateChoices[orderId] === 'CLAIMED_DATE'
        ? 'CLAIMED_DATE'
        : 'SERVER_RECEIVED_DATE';
    const approvedBusinessDate =
      chosenMode === 'CLAIMED_DATE' ? claimedDate : serverReceivedDate;

    setReviewActionOrderId(orderId);
    setReviewFeedback(null);
    try {
      const res = await reviewDelayedOfflineOrderAction({
        delayedOrderId: orderId,
        decision: 'APPROVED',
        approvalDateChoice: chosenMode,
        approvedBusinessDate,
      });
      if (!res.success) {
        setReviewFeedback({
          type: 'error',
          message: res.error || 'Failed to approve delayed offline order.',
        });
        return;
      }
      setReviewFeedback({
        type: 'success',
        message: `Delayed order ${orderId} approved for business date ${approvedBusinessDate} and included in finalized sales.`,
      });
      setRejectingOrderId(null);
      await fetchMonitoringSnapshot(true);
    } catch (err: unknown) {
      setReviewFeedback({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Error approving delayed offline order.',
      });
    } finally {
      setReviewActionOrderId(null);
    }
  };

  const handleRejectDelayedOrder = async (orderId: string) => {
    if (reviewActionOrderId) return;
    const reason = (rejectionReasons[orderId] || '').trim();
    if (!reason) {
      setReviewFeedback({
        type: 'error',
        message: 'A rejection reason is required when rejecting a delayed offline order.',
      });
      return;
    }

    setReviewActionOrderId(orderId);
    setReviewFeedback(null);
    try {
      const res = await reviewDelayedOfflineOrderAction({
        delayedOrderId: orderId,
        decision: 'REJECTED',
        reason,
      });
      if (!res.success) {
        setReviewFeedback({
          type: 'error',
          message: res.error || 'Failed to reject delayed offline order.',
        });
        return;
      }
      setReviewFeedback({
        type: 'success',
        message: `Delayed order ${orderId} rejected and excluded from finalized sales.`,
      });
      setRejectingOrderId(null);
      await fetchMonitoringSnapshot(true);
    } catch (err: unknown) {
      setReviewFeedback({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Error rejecting delayed offline order.',
      });
    } finally {
      setReviewActionOrderId(null);
    }
  };

  const delayedOrders: DelayedOfflineOrderReviewItem[] = useMemo(
    () => monitoring?.delayed_offline_orders || [],
    [monitoring]
  );

  const pendingDelayedCount = useMemo(
    () =>
      monitoring?.pending_delayed_review_count ??
      delayedOrders.filter((d) => d.review_status === 'PENDING_REVIEW').length,
    [monitoring, delayedOrders]
  );

  const filteredSessions = useMemo(() => {
    const all = monitoring?.historical_sessions || [];
    if (statusFilter === 'ALL') return all;
    return all.filter((s) => s.status === statusFilter);
  }, [monitoring, statusFilter]);

  const computeLiveDuration = (session: BillingSessionSummary): number => {
    if (session.status === 'STOPPED' || session.stopped_at || nowTickMs === null) {
      return session.duration_seconds;
    }
    const startMs = new Date(session.started_at).getTime();
    if (Number.isNaN(startMs)) return session.duration_seconds;
    return Math.max(0, Math.floor((nowTickMs - startMs) / 1000));
  };

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 bg-card p-5 rounded-xl border border-border shadow-2xs">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-extrabold text-foreground">
              Live Billing Session Monitor
            </h2>
            {snapshotStale ? (
              <span
                role="status"
                aria-label="Monitoring connection status: stale data"
                className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase px-2.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100 border border-amber-300 dark:border-amber-700/70"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-amber-700" />
                Updates Interrupted · Showing Stale Data
              </span>
            ) : liveStreamConnected ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase px-2.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800/70">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 animate-pulse" />
                Live Auto-Sync
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase px-2.5 py-0.5 rounded-full bg-elevated text-muted-foreground border border-border">
                <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground" />
                Auto-Refresh · Polling
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            Real-time counter billing ON/OFF status, employee attribution, session sales totals, and line-item order audits. Operating hours (11:00 AM – 2:00 AM) are informational; billing activates automatically on counter login or first checkout and can be stopped via Owner Daily Closure.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchMonitoringSnapshot(false)}
          disabled={loading}
          aria-label="Refresh Billing Monitor"
          className="h-9 px-3.5 rounded-lg bg-elevated hover:bg-border/60 border border-border text-xs font-bold text-foreground inline-flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Stale Data Warning (live stream / polling interrupted) */}
      {snapshotStale && !error && (
        <div
          role="status"
          aria-label="Stale Monitoring Data Warning"
          className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/45 border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-xs font-semibold flex flex-wrap items-center gap-2.5"
        >
          <AlertCircle className="w-4 h-4 text-amber-700 dark:text-amber-300 shrink-0" />
          <span>
            Live updates are interrupted. Showing last known data
            {lastSnapshotAt
              ? ` from ${formatTimestampIST(new Date(lastSnapshotAt).toISOString())}`
              : ''}
            . Use Refresh to retry.
          </span>
        </div>
      )}

      {/* Error Alert */}
      {error && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-900 dark:text-red-200 text-xs font-semibold flex items-center gap-2.5"
        >
          <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Instant Live Notification Banner Feed */}
      {liveNotifications.length > 0 && (
        <div
          role="region"
          aria-label="Live Billing Notifications"
          className="bg-card rounded-xl border border-primary/30 p-4 shadow-xs space-y-2"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-brand">
              <Bell className="w-3.5 h-3.5" />
              <span>Instant Billing Notifications</span>
            </div>
            <button
              type="button"
              onClick={() => setLiveNotifications([])}
              className="text-[11px] font-bold text-muted-foreground hover:text-foreground underline cursor-pointer"
            >
              Clear notifications
            </button>
          </div>
          <div className="space-y-1.5">
            {liveNotifications.map((item) => (
              <div
                key={item.id}
                role="status"
                className={`px-3 py-2 rounded-lg border text-xs font-bold flex flex-wrap items-center justify-between gap-2 ${
                  item.type === 'start'
                    ? 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-200 dark:border-emerald-800/70 text-emerald-950 dark:text-emerald-100'
                    : item.type === 'stop'
                      ? 'bg-amber-50 dark:bg-amber-950/45 border-amber-200 dark:border-amber-700/70 text-amber-950 dark:text-amber-100'
                      : 'bg-elevated border-border text-foreground'
                }`}
              >
                <span>{item.message}</span>
                <span className="text-[11px] font-medium opacity-75">
                  {formatTimestampIST(item.timestamp)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 1. Store & Terminal Current Billing Status Cards */}
      <section aria-label="Terminal Billing Status Overview" className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-extrabold text-foreground uppercase tracking-wider flex items-center gap-2">
            <Store className="w-4 h-4 text-brand" />
            <span>Current Status by Store & Terminal</span>
          </h3>
        </div>

        {loading && !monitoring ? (
          <div className="p-8 bg-card rounded-xl border border-border text-center text-xs text-muted-foreground">
            Loading live terminal billing status...
          </div>
        ) : (monitoring?.terminals || []).length === 0 ? (
          <div className="p-8 bg-card rounded-xl border border-border text-center text-xs text-muted-foreground">
            No registered terminals found.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {(monitoring?.terminals || []).map((term) => {
              const activeSess = term.active_session;
              const lastSess = term.last_session;
              const lastEvent = term.last_event;

              return (
                <article
                  key={term.terminal_id}
                  aria-label={`${term.store_name} Terminal #${term.terminal_number}`}
                  className={`rounded-xl border p-5 bg-card shadow-2xs transition-all ${
                    term.billing_active
                      ? 'border-emerald-300 dark:border-emerald-800/70 ring-1 ring-emerald-200 dark:ring-emerald-800/60'
                      : 'border-border'
                  }`}
                >
                  {/* Card Top: Store, Terminal & ON/OFF Badge */}
                  <div className="flex items-start justify-between gap-3 pb-3.5 border-b border-border/70">
                    <div>
                      <div className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                        {term.store_name}
                      </div>
                      <h4 className="text-base font-extrabold text-foreground mt-0.5">
                        Terminal #{term.terminal_number} ·{' '}
                        {term.device_name || 'Counter Terminal'}
                      </h4>
                      <div className="text-[11px] text-muted-foreground mt-0.5">
                        Last Synced:{' '}
                        <span className="font-semibold text-foreground">
                          {term.last_synced_at
                            ? formatTimestampIST(term.last_synced_at)
                            : 'Never synced'}
                        </span>
                      </div>
                    </div>

                    <Badge
                      variant={term.billing_active ? 'success' : 'destructive'}
                      className={`h-auto inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-black uppercase tracking-wider border ${
                        term.billing_active
                          ? 'bg-emerald-600 text-white border-emerald-700 dark:bg-emerald-600 dark:text-white'
                          : 'bg-rose-700 text-white border-rose-800 dark:bg-rose-700 dark:text-white'
                      }`}
                    >
                      <span
                        className={`size-2 rounded-full ${
                          term.billing_active
                            ? 'bg-white animate-pulse'
                            : 'bg-rose-200'
                        }`}
                      />
                      <span>BILLING {term.status}</span>
                    </Badge>
                  </div>

                  {/* Card Body: Active or Stopped Session Metrics */}
                  {term.billing_active && activeSess ? (
                    <div className="mt-4 space-y-3">
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70">
                          <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                            Session Starter
                          </span>
                          <span className="text-xs font-extrabold text-foreground mt-0.5 block">
                            {activeSess.staff_member_name ||
                              activeSess.started_by_name ||
                              'Counter Staff'}
                          </span>
                          {activeSess.cashier_code && (
                            <span className="text-[10px] font-bold text-emerald-800 dark:text-emerald-200 block">
                              {activeSess.cashier_code}
                            </span>
                          )}
                          {activeSess.latest_order_cashier_name && (
                            <span className="text-[10px] text-foreground/80 mt-1 block">
                              Order Cashier:{' '}
                              <strong>{activeSess.latest_order_cashier_name}</strong>
                              {activeSess.latest_order_cashier_code
                                ? ` (${activeSess.latest_order_cashier_code})`
                                : ''}
                            </span>
                          )}
                        </div>

                        <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70">
                          <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                            Session Duration
                          </span>
                          <span className="text-xs font-black text-emerald-900 dark:text-emerald-200 mt-0.5 block tabular-nums">
                            {formatDurationSeconds(computeLiveDuration(activeSess))}
                          </span>
                          <span className="text-[10px] text-muted-foreground block">
                            Started {formatTimestampIST(activeSess.started_at)}
                          </span>
                        </div>

                        <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70">
                          <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                            Session Orders
                          </span>
                          <span className="text-sm font-black text-foreground mt-0.5 block tabular-nums">
                            {activeSess.order_count}
                          </span>
                        </div>

                        <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70">
                          <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                            Session Sales
                          </span>
                          <span className="text-sm font-black text-emerald-800 dark:text-emerald-200 mt-0.5 block tabular-nums">
                            {formatPaise(activeSess.sales_total_paise)}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/70 text-xs">
                        <div className="text-foreground/80">
                          <span className="font-bold">Payment Split:</span> Cash{' '}
                          {formatPaise(activeSess.cash_paise)} · UPI{' '}
                          {formatPaise(activeSess.upi_paise)} · Card{' '}
                          {formatPaise(activeSess.card_paise)}
                        </div>
                        <Button
                          type="button"
                          size="xs"
                          onClick={() =>
                            handleOpenSessionDetails(activeSess.session_id)
                          }
                          aria-label={`Inspect active session for Terminal #${term.terminal_number}`}
                          className="h-8 px-3 rounded-lg bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Eye className="size-3.5" />
                          <span>Inspect Active Session</span>
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-4 space-y-3">
                      <div className="p-3 rounded-lg bg-elevated border border-border text-xs">
                        <div className="font-bold text-foreground">
                          Billing is currently OFF on this terminal.
                        </div>
                        {lastSess ? (
                          <div className="text-foreground/80 mt-1 space-y-0.5">
                            <div>
                              <strong>Last Session:</strong>{' '}
                              {formatTimestampIST(lastSess.started_at)} →{' '}
                              {formatTimestampIST(lastSess.stopped_at)} (
                              {formatDurationSeconds(lastSess.duration_seconds)})
                            </div>
                            <div>
                              <strong>Staff:</strong>{' '}
                              {lastSess.staff_member_name ||
                                lastSess.started_by_name ||
                                '—'}{' '}
                              {lastSess.cashier_code
                                ? `(${lastSess.cashier_code})`
                                : ''}{' '}
                              · <strong>Orders:</strong> {lastSess.order_count} ·{' '}
                              <strong>Sales:</strong>{' '}
                              {formatPaise(lastSess.sales_total_paise)}
                            </div>
                            {lastSess.stop_reason && (
                              <div>
                                <strong>Stop Reason:</strong>{' '}
                                {lastSess.stop_reason}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="text-muted-foreground mt-1">
                            No historical billing sessions recorded yet.
                          </div>
                        )}
                      </div>

                      {lastSess && (
                        <div className="flex justify-end">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() =>
                              handleOpenSessionDetails(lastSess.session_id)
                            }
                            aria-label={`Inspect last session for Terminal #${term.terminal_number}`}
                            className="h-8 px-3 rounded-lg bg-card hover:bg-elevated border-border text-foreground text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <Eye className="size-3.5 text-brand" />
                            <span>Inspect Last Session</span>
                          </Button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Last Start/Stop Event Audit Footer */}
                  {lastEvent && (
                    <div className="mt-3 pt-2.5 border-t border-border/70 text-[11px] text-muted-foreground flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <strong>Last Event:</strong>{' '}
                        {lastEvent.event_type === 'SESSION_STARTED'
                          ? 'Billing Started'
                          : 'Billing Stopped'}{' '}
                        by{' '}
                        {lastEvent.staff_member_name ||
                          lastEvent.actor_name ||
                          'Staff'}
                        {lastEvent.reason ? ` (${lastEvent.reason})` : ''}
                      </span>
                      <span className="font-semibold">
                        {formatTimestampIST(lastEvent.created_at)}
                      </span>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 1B. Delayed Offline Order Owner Review Section */}
      <section
        aria-label="Delayed Offline Orders Review"
        className="bg-card rounded-xl border border-border p-5 shadow-2xs space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-extrabold text-foreground uppercase tracking-wider flex items-center gap-2">
                <Clock className="w-4 h-4 text-brand" />
                <span>Delayed Offline Order Review</span>
              </h3>
              <span
                aria-label="Pending delayed review count"
                className={`px-2.5 py-0.5 rounded-full text-[11px] font-black uppercase border ${
                  pendingDelayedCount > 0
                    ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100 border-amber-300 dark:border-amber-700/70'
                    : 'bg-elevated text-neutral-700 dark:text-neutral-300 border-neutral-300 dark:border-neutral-700'
                }`}
              >
                {pendingDelayedCount} Pending Review
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              Offline orders whose original billing session was already stopped before reconnection are held here and excluded from finalized financial totals until explicitly approved by the Owner.
            </p>
          </div>
        </div>

        {/* Explicit Security Limitation Warning Banner */}
        <div
          role="note"
          aria-label="Untrusted Client Timestamp Security Warning"
          className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-xs space-y-1"
        >
          <div className="font-extrabold flex items-center gap-1.5">
            <AlertCircle className="w-4 h-4 text-amber-700 dark:text-amber-300 shrink-0" />
            <span>
              Security Warning — Client Completion Timestamp Is Unverified & Untrusted
            </span>
          </div>
          <p className="text-[11px] text-amber-900 dark:text-amber-200 leading-relaxed">
            A browser-generated <code>client_completed_at</code> timestamp is untrusted client input and cannot independently prove that payment occurred during the original billing session. Verify physical cash/UPI/card receipt and cashier shift records before approving any delayed offline order.
          </p>
        </div>

        {reviewFeedback && (
          <div
            role="status"
            className={`p-3 rounded-xl border text-xs font-bold flex items-center justify-between gap-2 ${
              reviewFeedback.type === 'success'
                ? 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-200 dark:border-emerald-800/70 text-emerald-900 dark:text-emerald-200'
                : 'bg-red-50 dark:bg-red-950/45 border-red-200 dark:border-red-800/70 text-red-900 dark:text-red-200'
            }`}
          >
            <span>{reviewFeedback.message}</span>
            <button
              type="button"
              onClick={() => setReviewFeedback(null)}
              className="text-[11px] underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {delayedOrders.length === 0 ? (
          <div className="p-6 text-center text-xs text-muted-foreground bg-elevated rounded-xl border border-border">
            No delayed offline orders pending or recorded.
          </div>
        ) : (
          <div className="space-y-3">
            {delayedOrders.map((item) => {
              const isPending = item.review_status === 'PENDING_REVIEW';
              const isApproved = item.review_status === 'APPROVED';
              const isRejected = item.review_status === 'REJECTED';
              const isActionBusy = reviewActionOrderId === item.id;

              return (
                <article
                  key={item.id}
                  aria-label={`Delayed Order ${item.id}`}
                  className={`rounded-xl border p-4 space-y-3 ${
                    isPending
                      ? 'bg-amber-50 dark:bg-amber-950/45 border-amber-300 dark:border-amber-700/70'
                      : isApproved
                        ? 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-200 dark:border-emerald-800/70'
                        : 'bg-rose-50 dark:bg-rose-950/45 border-rose-200 dark:border-rose-800/70'
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2 pb-2.5 border-b border-border">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-black text-foreground">
                          Order ID: {item.id}
                        </span>
                        <span className="px-2 py-0.5 rounded bg-elevated border border-border text-[11px] font-bold text-foreground">
                          Token {item.token}
                        </span>
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase border ${
                            isPending
                              ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100 border-amber-300 dark:border-amber-700/70'
                              : isApproved
                                ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800/70'
                                : 'bg-rose-100 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border-rose-300 dark:border-rose-800/70'
                          }`}
                        >
                          {item.review_status}
                        </span>
                      </div>
                      <div className="text-[11px] text-foreground/80 mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>
                          <strong>Original Terminal:</strong> {item.store_name} · Terminal #{item.terminal_number}
                        </span>
                        <span>
                          <strong>Original Billing Session:</strong>{' '}
                          <code className="font-mono text-[10px]">
                            {item.billing_session_id}
                          </code>
                          {item.session_started_at
                            ? ` (${formatTimestampIST(item.session_started_at)} → ${
                                item.session_stopped_at
                                  ? formatTimestampIST(item.session_stopped_at)
                                  : 'Stopped'
                              })`
                            : ''}
                        </span>
                        <span>
                          <strong>Original Cashier:</strong>{' '}
                          {item.staff_member_name ||
                            item.cashier_profile_name ||
                            'Staff'}
                          {item.cashier_code ? ` (${item.cashier_code})` : ''}
                        </span>
                      </div>
                    </div>

                    <div className="text-right">
                      <div className="text-sm font-black text-brand tabular-nums">
                        {formatPaise(item.total_paise)}
                      </div>
                      <div className="text-[10px] text-muted-foreground tabular-nums">
                        Subtotal {formatPaise(item.subtotal_paise)}
                        {item.discount_paise > 0
                          ? ` · Disc -${formatPaise(item.discount_paise)}`
                          : ''}{' '}
                        · GST {formatPaise(item.tax_paise)}
                      </div>
                    </div>
                  </div>

                  {/* Timestamps & Payment Details */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                    <div className="p-2.5 rounded-lg bg-card border border-border">
                      <span className="text-[10px] font-bold uppercase text-amber-800 dark:text-amber-300 block">
                        Client Completion Time (Unverified / Untrusted)
                      </span>
                      <span className="font-bold text-foreground mt-0.5 block">
                        {formatTimestampIST(item.client_completed_at)}
                      </span>
                    </div>

                    <div className="p-2.5 rounded-lg bg-card border border-border">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        Server Receipt Timestamp (Authoritative)
                      </span>
                      <span className="font-bold text-foreground mt-0.5 block">
                        {formatTimestampIST(item.server_received_at)}
                      </span>
                    </div>

                    <div className="p-2.5 rounded-lg bg-card border border-border">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        Payment Details
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                        {item.payments.map((p, idx) => (
                          <span
                            key={`${item.id}-pay-${idx}`}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70 text-emerald-950 dark:text-emerald-100 font-bold uppercase text-[11px]"
                          >
                            <span>{p.method}</span>
                            <span>{formatPaise(p.amount_paise)}</span>
                            {p.upi_utr && (
                              <span className="font-mono text-[10px]">
                                (UTR: {p.upi_utr})
                              </span>
                            )}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Line Items Summary */}
                  <div className="text-xs text-foreground/80 bg-card p-2.5 rounded-lg border border-border">
                    <span className="font-bold text-foreground">Items: </span>
                    {item.items
                      .map(
                        (it) =>
                          `${it.quantity}x ${it.product_name}${
                            it.variant_label ? ` (${it.variant_label})` : ''
                          }${it.addon_label ? ` + ${it.addon_label}` : ''} [${formatPaise(
                            it.total_price_paise
                          )}]`
                      )
                      .join(', ')}
                  </div>

                  {/* Decision & Audit Information or Action Controls */}
                  {isPending ? (
                    <div className="pt-2 flex flex-col gap-3">
                      {/* Strict Two-Choice Business Date Approval Policy (No Arbitrary Date Input) */}
                      {(() => {
                        const serverReceivedDate =
                          item.server_received_date || item.business_date;
                        const claimedDate = item.claimed_business_date || null;
                        const isClaimedValid = Boolean(
                          item.claimed_business_date_valid && claimedDate
                        );
                        const selectedChoice: 'SERVER_RECEIVED_DATE' | 'CLAIMED_DATE' =
                          isClaimedValid &&
                          approvalDateChoices[item.id] === 'CLAIMED_DATE'
                            ? 'CLAIMED_DATE'
                            : 'SERVER_RECEIVED_DATE';

                        return (
                          <fieldset
                            aria-label={`Approval business date choice for ${item.id}`}
                            className="p-3 rounded-lg bg-card border border-border space-y-2 text-xs"
                          >
                            <legend className="text-[11px] font-extrabold text-foreground px-1">
                              Approval Business Date (Strict Two-Choice Policy)
                            </legend>
                            <label className="flex items-start gap-2 cursor-pointer">
                              <input
                                type="radio"
                                name={`approval-date-choice-${item.id}`}
                                value="SERVER_RECEIVED_DATE"
                                checked={selectedChoice === 'SERVER_RECEIVED_DATE'}
                                disabled={isActionBusy}
                                onChange={() =>
                                  setApprovalDateChoices((prev) => ({
                                    ...prev,
                                    [item.id]: 'SERVER_RECEIVED_DATE',
                                  }))
                                }
                                className="mt-0.5 accent-primary"
                              />
                              <span>
                                <strong className="text-foreground">
                                  Server-Received Date ({serverReceivedDate})
                                </strong>
                                <span className="block text-[10.5px] text-muted-foreground">
                                  Default authoritative IST date when the server received this offline sync.
                                </span>
                              </span>
                            </label>

                            <label
                              className={`flex items-start gap-2 ${
                                isClaimedValid
                                  ? 'cursor-pointer'
                                  : 'opacity-60 cursor-not-allowed'
                              }`}
                            >
                              <input
                                type="radio"
                                name={`approval-date-choice-${item.id}`}
                                value="CLAIMED_DATE"
                                checked={selectedChoice === 'CLAIMED_DATE'}
                                disabled={isActionBusy || !isClaimedValid}
                                onChange={() =>
                                  setApprovalDateChoices((prev) => ({
                                    ...prev,
                                    [item.id]: 'CLAIMED_DATE',
                                  }))
                                }
                                className="mt-0.5 accent-primary"
                              />
                              <span>
                                <strong className="text-foreground">
                                  Validated Claimed Date (
                                  {claimedDate || 'Unavailable'})
                                </strong>
                                <span className="block text-[10.5px] text-muted-foreground">
                                  {isClaimedValid
                                    ? 'Database verified that client timestamp falls within the original billing session and lookback bounds.'
                                    : 'Unavailable — claimed timestamp failed database session/lookback validation. Only Server-Received Date is allowed.'}
                                </span>
                              </span>
                            </label>
                          </fieldset>
                        );
                      })()}

                      {rejectingOrderId === item.id ? (
                        <div className="p-3 rounded-lg bg-card border border-rose-300 dark:border-rose-800/70 space-y-2">
                          <label
                            htmlFor={`reject-reason-${item.id}`}
                            className="text-xs font-bold text-rose-900 dark:text-rose-200 block"
                          >
                            Mandatory Rejection Reason
                          </label>
                          <input
                            id={`reject-reason-${item.id}`}
                            type="text"
                            value={rejectionReasons[item.id] || ''}
                            onChange={(e) =>
                              setRejectionReasons((prev) => ({
                                ...prev,
                                [item.id]: e.target.value,
                              }))
                            }
                            placeholder="Explain why this delayed offline order is rejected..."
                            className="w-full px-3 py-1.5 rounded-lg border border-border bg-elevated text-foreground placeholder:text-muted-foreground text-xs focus:outline-none focus:border-primary"
                          />
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              disabled={isActionBusy}
                              onClick={() => setRejectingOrderId(null)}
                              className="px-3 py-1.5 rounded-lg bg-elevated text-neutral-800 dark:text-neutral-200 text-xs font-bold cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={isActionBusy}
                              onClick={() =>
                                void handleRejectDelayedOrder(item.id)
                              }
                              className="px-3 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                            >
                              {isActionBusy
                                ? 'Rejecting...'
                                : 'Confirm Rejection'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            disabled={isActionBusy}
                            onClick={() => setRejectingOrderId(item.id)}
                            aria-label={`Reject delayed order ${item.id}`}
                            className="px-3 py-1.5 rounded-lg bg-card hover:bg-rose-50 dark:hover:bg-rose-950/50 border border-rose-300 dark:border-rose-800/70 text-rose-800 dark:text-rose-300 text-xs font-bold cursor-pointer disabled:opacity-50"
                          >
                            Reject Order
                          </button>
                          <button
                            type="button"
                            disabled={isActionBusy}
                            onClick={() =>
                              void handleApproveDelayedOrder(item)
                            }
                            aria-label={`Approve delayed order ${item.id}`}
                            className="px-3.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                          >
                            {isActionBusy ? 'Approving...' : 'Approve Order'}
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="pt-2 border-t border-border text-xs text-foreground flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <strong>Owner Decision:</strong>{' '}
                        <span
                          className={
                            isApproved
                              ? 'text-emerald-800 dark:text-emerald-200 font-bold'
                              : 'text-rose-800 dark:text-rose-300 font-bold'
                          }
                        >
                          {item.review_status}
                        </span>{' '}
                        by {item.reviewed_by_name || 'Owner'} at{' '}
                        {formatTimestampIST(item.reviewed_at)}
                        {isApproved && (
                          <span className="block text-emerald-900 dark:text-emerald-200 mt-0.5">
                            <strong>Approved Business Date:</strong>{' '}
                            {item.approved_business_date || item.business_date}
                            {item.approved_business_date_choice
                              ? ` (${item.approved_business_date_choice})`
                              : ''}
                          </span>
                        )}
                        {isRejected && item.rejection_reason && (
                          <span className="block text-rose-900 dark:text-rose-200 mt-0.5">
                            <strong>Rejection Reason:</strong>{' '}
                            {item.rejection_reason}
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] text-muted-foreground">
                        {isApproved
                          ? `Included once in Session ${item.billing_session_id}`
                          : 'Excluded from finalized sales'}
                      </span>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. Recent Billing Start / Stop Event Log */}
      {(monitoring?.recent_events || []).length > 0 && (
        <section
          aria-label="Recent Billing Start and Stop Events"
          className="bg-card rounded-xl border border-border p-5 shadow-2xs space-y-3"
        >
          <h3 className="text-sm font-extrabold text-foreground uppercase tracking-wider flex items-center gap-2">
            <Activity className="w-4 h-4 text-brand" />
            <span>Every Billing Start & Stop Event Log</span>
          </h3>

          <div className="divide-y divide-border/70 max-h-56 overflow-y-auto">
            {(monitoring?.recent_events || []).slice(0, 12).map((ev) => (
              <div
                key={ev.id}
                className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded-md text-[10px] font-black uppercase ${
                      ev.event_type === 'SESSION_STARTED'
                        ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800/70'
                        : 'bg-rose-100 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border border-rose-300 dark:border-rose-800/70'
                    }`}
                  >
                    {ev.event_type === 'SESSION_STARTED' ? 'START' : 'STOP'}
                  </span>
                  <span className="font-bold text-foreground">
                    {ev.store_name} · Terminal #{ev.terminal_number}
                  </span>
                  <span className="text-foreground/80">
                    Staff:{' '}
                    <strong>
                      {ev.staff_member_name || ev.actor_name || 'Staff'}
                    </strong>
                    {ev.cashier_code ? ` (${ev.cashier_code})` : ''}
                  </span>
                  {ev.reason && (
                    <span className="text-muted-foreground italic">
                      Reason: &ldquo;{ev.reason}&rdquo;
                    </span>
                  )}
                </div>
                <span className="text-[11px] font-semibold text-muted-foreground tabular-nums">
                  {formatTimestampIST(ev.created_at)}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 3. Historical & Active Billing Sessions Table */}
      <section
        aria-label="Billing Sessions History"
        className="bg-card rounded-xl border border-border p-5 shadow-2xs space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-extrabold text-foreground uppercase tracking-wider flex items-center gap-2">
              <History className="w-4 h-4 text-brand" />
              <span>Billing Sessions & Sales Totals</span>
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Select any active or historical session to inspect every order, item, variant, discount, tax, and payment breakdown.
            </p>
          </div>

          <div className="flex items-center gap-1.5">
            {(['ALL', 'ACTIVE', 'STOPPED'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  statusFilter === st
                    ? 'bg-primary text-white'
                    : 'bg-elevated text-foreground hover:bg-border/60'
                }`}
              >
                {st === 'ALL'
                  ? 'All Sessions'
                  : st === 'ACTIVE'
                    ? 'Active Only'
                    : 'Historical (Stopped)'}
              </button>
            ))}
          </div>
        </div>

        {filteredSessions.length === 0 ? (
          <div className="p-8 text-center text-xs text-muted-foreground bg-elevated rounded-xl border border-border">
            No billing sessions match the current filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border text-[11px] font-bold uppercase text-muted-foreground bg-elevated">
                  <th className="py-3 px-3">Status</th>
                  <th className="py-3 px-3">Store & Terminal</th>
                  <th className="py-3 px-3">Staff Member</th>
                  <th className="py-3 px-3">Started / Stopped (Server)</th>
                  <th className="py-3 px-3">Duration</th>
                  <th className="py-3 px-3 text-right">Orders</th>
                  <th className="py-3 px-3 text-right">Sales Total</th>
                  <th className="py-3 px-3">Payment Breakdown</th>
                  <th className="py-3 px-3 text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {filteredSessions.map((sess) => (
                  <tr
                    key={sess.session_id}
                    className="hover:bg-elevated transition-colors"
                  >
                    <td className="py-3 px-3">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black uppercase ${
                          sess.status === 'ACTIVE'
                            ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800/70'
                            : 'bg-elevated text-neutral-800 dark:text-neutral-200 border border-neutral-300 dark:border-neutral-700'
                        }`}
                      >
                        {sess.status}
                      </span>
                    </td>
                    <td className="py-3 px-3">
                      <div className="font-bold text-foreground">
                        {sess.store_name}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        Terminal #{sess.terminal_number}
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="font-bold text-foreground">
                        {sess.staff_member_name ||
                          sess.started_by_name ||
                          'Counter Staff'}
                      </div>
                      {sess.cashier_code && (
                        <div className="text-[11px] font-mono text-muted-foreground">
                          {sess.cashier_code}
                        </div>
                      )}
                      {sess.stop_reason && (
                        <div className="text-[11px] text-amber-800 dark:text-amber-300 mt-0.5">
                          Stop reason: {sess.stop_reason}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-3 tabular-nums">
                      <div>
                        <span className="text-muted-foreground">Start:</span>{' '}
                        <span className="font-semibold text-foreground">
                          {formatTimestampIST(sess.started_at)}
                        </span>
                      </div>
                      <div>
                        <span className="text-muted-foreground">Stop:</span>{' '}
                        <span className="font-semibold text-foreground">
                          {sess.stopped_at
                            ? formatTimestampIST(sess.stopped_at)
                            : 'Active Now'}
                        </span>
                      </div>
                    </td>
                    <td className="py-3 px-3 font-bold tabular-nums text-foreground">
                      {formatDurationSeconds(computeLiveDuration(sess))}
                    </td>
                    <td className="py-3 px-3 text-right font-extrabold tabular-nums text-foreground">
                      {sess.order_count}
                    </td>
                    <td className="py-3 px-3 text-right font-black tabular-nums text-brand">
                      {formatPaise(sess.sales_total_paise)}
                    </td>
                    <td className="py-3 px-3 text-[11px] text-foreground/80 tabular-nums">
                      <div>Cash: {formatPaise(sess.cash_paise)}</div>
                      <div>UPI: {formatPaise(sess.upi_paise)}</div>
                      <div>Card: {formatPaise(sess.card_paise)}</div>
                    </td>
                    <td className="py-3 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => handleOpenSessionDetails(sess.session_id)}
                        aria-label={`View session orders for ${sess.session_id}`}
                        className="px-3 py-1.5 rounded-lg bg-elevated hover:bg-primary hover:text-white border border-border text-foreground text-xs font-bold inline-flex items-center gap-1 transition-colors cursor-pointer"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>View Orders</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 4. Detailed Session Orders & Financial Audit Modal */}
      {selectedSessionId && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="session-detail-dialog-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-2xs overflow-y-auto"
        >
          <div className="bg-card rounded-2xl border border-border w-full max-w-4xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden my-6">
            {/* Modal Header */}
            <div className="p-5 border-b border-border flex items-center justify-between bg-elevated">
              <div>
                <div className="flex items-center gap-2">
                  <h3
                    id="session-detail-dialog-title"
                    className="text-base sm:text-lg font-extrabold text-foreground"
                  >
                    Billing Session Detailed Audit
                  </h3>
                  {sessionDetail?.session && (
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase ${
                        sessionDetail.session.status === 'ACTIVE'
                          ? 'bg-emerald-600 text-white'
                          : 'bg-neutral-800 dark:bg-zinc-700 dark:border dark:border-border text-white'
                      }`}
                    >
                      {sessionDetail.session.status}
                    </span>
                  )}
                </div>
                {sessionDetail?.session && (
                  <p className="text-xs text-foreground/80 mt-0.5">
                    {sessionDetail.session.store_name} · Terminal #
                    {sessionDetail.session.terminal_number} · Staff:{' '}
                    <strong>
                      {sessionDetail.session.staff_member_name ||
                        sessionDetail.session.started_by_name ||
                        'Staff'}
                    </strong>
                    {sessionDetail.session.cashier_code
                      ? ` (${sessionDetail.session.cashier_code})`
                      : ''}
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={handleCloseSessionDetails}
                aria-label="Close session details"
                className="w-8 h-8 rounded-lg bg-card border border-border flex items-center justify-center text-foreground/80 hover:text-foreground cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-5 flex-1">
              {detailLoading ? (
                <div className="p-8 text-center text-xs text-muted-foreground">
                  Loading authoritative session orders and item breakdowns...
                </div>
              ) : detailError ? (
                <div
                  role="alert"
                  className="p-4 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-900 dark:text-red-200 text-xs font-semibold"
                >
                  {detailError}
                </div>
              ) : sessionDetail ? (
                <>
                  {/* Financial Summary Cards */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                    <div className="p-3 rounded-xl bg-elevated border border-border">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        Orders
                      </span>
                      <span className="text-sm font-black text-foreground mt-0.5 block">
                        {sessionDetail.session.order_count}
                      </span>
                    </div>

                    <div className="p-3 rounded-xl bg-elevated border border-border">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        Subtotal
                      </span>
                      <span className="text-sm font-extrabold text-foreground mt-0.5 block">
                        {formatPaise(sessionDetail.session.subtotal_paise)}
                      </span>
                    </div>

                    <div className="p-3 rounded-xl bg-elevated border border-border">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        Discounts
                      </span>
                      <span className="text-sm font-extrabold text-amber-800 dark:text-amber-300 mt-0.5 block">
                        -{formatPaise(sessionDetail.session.discount_paise)}
                      </span>
                    </div>

                    <div className="p-3 rounded-xl bg-elevated border border-border">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        GST (CGST + SGST)
                      </span>
                      <span className="text-sm font-extrabold text-foreground mt-0.5 block">
                        {formatPaise(sessionDetail.session.tax_paise)}
                      </span>
                      <span className="text-[10px] text-muted-foreground block">
                        {formatPaise(sessionDetail.session.cgst_paise)} +{' '}
                        {formatPaise(sessionDetail.session.sgst_paise)}
                      </span>
                    </div>

                    <div className="p-3 rounded-xl bg-elevated border border-border">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        Final Sales Total
                      </span>
                      <span className="text-sm font-black text-brand mt-0.5 block">
                        {formatPaise(sessionDetail.session.sales_total_paise)}
                      </span>
                    </div>

                    <div className="p-3 rounded-xl bg-elevated border border-border">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        Payment Methods
                      </span>
                      <div className="text-[11px] font-bold text-foreground mt-0.5 space-y-0.5">
                        <div>Cash: {formatPaise(sessionDetail.session.cash_paise)}</div>
                        <div>UPI: {formatPaise(sessionDetail.session.upi_paise)}</div>
                        <div>Card: {formatPaise(sessionDetail.session.card_paise)}</div>
                      </div>
                    </div>
                  </div>

                  {/* Session Timestamps & Metadata */}
                  <div className="p-3.5 rounded-xl bg-subtle border border-border text-xs text-foreground flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <strong>Started At:</strong>{' '}
                      {formatTimestampIST(sessionDetail.session.started_at)} (by{' '}
                      {sessionDetail.session.started_by_name || 'Staff'})
                    </div>
                    <div>
                      <strong>Stopped At:</strong>{' '}
                      {sessionDetail.session.stopped_at
                        ? `${formatTimestampIST(sessionDetail.session.stopped_at)} (by ${sessionDetail.session.stopped_by_name || 'Staff'})`
                        : 'Currently Active'}
                    </div>
                    <div>
                      <strong>Duration:</strong>{' '}
                      {formatDurationSeconds(
                        computeLiveDuration(sessionDetail.session)
                      )}
                    </div>
                    {sessionDetail.session.stop_reason && (
                      <div>
                        <strong>Stop Reason:</strong>{' '}
                        {sessionDetail.session.stop_reason}
                      </div>
                    )}
                  </div>

                  {/* Individual Orders List */}
                  <div className="space-y-3">
                    <h4 className="text-xs font-extrabold uppercase tracking-wider text-foreground flex items-center gap-1.5">
                      <Receipt className="w-4 h-4 text-brand" />
                      <span>
                        Complete Individual Orders ({sessionDetail.orders.length})
                      </span>
                    </h4>

                    {sessionDetail.orders.length === 0 ? (
                      <div className="p-6 text-center text-xs text-muted-foreground bg-elevated rounded-xl border border-border">
                        No completed orders were processed during this billing session.
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {sessionDetail.orders.map((ord) => (
                          <div
                            key={ord.id}
                            aria-label={`Session Order ${ord.token}`}
                            className="rounded-xl border border-border bg-card p-4 space-y-3 shadow-2xs"
                          >
                            {/* Order Top Bar */}
                            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-border/70">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="px-2.5 py-0.5 rounded-md bg-elevated border border-border text-xs font-black text-foreground">
                                  Order {ord.token}
                                </span>
                                <span className="text-xs text-foreground/80">
                                  Cashier Attribution:{' '}
                                  <strong>
                                    {ord.staff_member_name ||
                                      ord.cashier_profile_name ||
                                      'Staff'}
                                  </strong>
                                  {ord.cashier_code
                                    ? ` (${ord.cashier_code})`
                                    : ''}
                                </span>
                              </div>
                              <div className="text-[11px] text-muted-foreground font-semibold">
                                Completed: {formatTimestampIST(ord.client_completed_at)} ·
                                Business Date: {ord.business_date}
                              </div>
                            </div>

                            {/* Line Items Table */}
                            <div className="overflow-x-auto">
                              <table className="w-full text-xs border-collapse">
                                <thead>
                                  <tr className="text-[10px] font-bold uppercase text-muted-foreground border-b border-border/70">
                                    <th className="py-1.5 text-left">Item & Variant / Add-on</th>
                                    <th className="py-1.5 text-right">Qty</th>
                                    <th className="py-1.5 text-right">Unit Price</th>
                                    <th className="py-1.5 text-right">Line Total</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-border/70">
                                  {ord.items.map((item) => (
                                    <tr key={item.id}>
                                      <td className="py-2 pr-2">
                                        <span className="font-bold text-foreground">
                                          {item.product_name}
                                        </span>
                                        {item.variant_label && (
                                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-elevated text-[10px] font-bold text-foreground/80">
                                            {item.variant_label}
                                          </span>
                                        )}
                                        {item.addon_label && (
                                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/45 text-[10px] font-bold text-amber-900 dark:text-amber-200">
                                            + {item.addon_label}
                                          </span>
                                        )}
                                      </td>
                                      <td className="py-2 px-2 text-right font-bold tabular-nums text-foreground">
                                        {item.quantity}
                                      </td>
                                      <td className="py-2 px-2 text-right tabular-nums text-foreground/80">
                                        {formatPaise(item.effective_unit_price_paise)}
                                      </td>
                                      <td className="py-2 pl-2 text-right font-bold tabular-nums text-foreground">
                                        {formatPaise(item.total_price_paise)}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>

                            {/* Order Totals & Payment Breakdown Footer */}
                            <div className="pt-2.5 border-t border-border/70 flex flex-wrap items-center justify-between gap-3 text-xs">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-bold text-foreground/80">
                                  Payments:
                                </span>
                                {ord.payments.map((pay) => (
                                  <span
                                    key={pay.id}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70 text-emerald-950 dark:text-emerald-100 font-bold uppercase text-[11px]"
                                  >
                                    <span>{pay.method}</span>
                                    <span>{formatPaise(pay.amount_paise)}</span>
                                    {pay.upi_utr && (
                                      <span className="text-[10px] font-mono text-emerald-800 dark:text-emerald-200">
                                        (UTR: {pay.upi_utr})
                                      </span>
                                    )}
                                  </span>
                                ))}
                              </div>

                              <div className="flex flex-wrap items-center gap-3 tabular-nums text-foreground">
                                <span>
                                  Subtotal:{' '}
                                  <strong>{formatPaise(ord.subtotal_paise)}</strong>
                                </span>
                                {ord.discount_paise > 0 && (
                                  <span className="text-amber-800 dark:text-amber-300">
                                    Discount:{' '}
                                    <strong>-{formatPaise(ord.discount_paise)}</strong>
                                  </span>
                                )}
                                <span>
                                  Tax (CGST {formatPaise(ord.cgst_paise)} + SGST{' '}
                                  {formatPaise(ord.sgst_paise)}):{' '}
                                  <strong>{formatPaise(ord.tax_paise)}</strong>
                                </span>
                                <span className="text-sm font-black text-brand">
                                  Total: {formatPaise(ord.total_paise)}
                                </span>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
