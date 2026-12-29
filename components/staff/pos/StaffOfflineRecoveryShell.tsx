'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BrandLogo } from '@/components/shared/BrandLogo';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { ThemeToggle } from '@/components/theme/ThemeToggle';
import { OfflineSyncStatusBar } from '@/components/staff/pos/OfflineSyncStatusBar';
import { OrderReceiptView } from '@/components/staff/pos/OrderReceiptView';
import { formatPaise } from '@/lib/pos/calculations';
import {
  sanitizeRestoredDraftOrders,
  type PosOrder,
} from '@/lib/pos/order';
import {
  isLegacyLocalOnlyOrder,
  loadOrderHistory,
} from '@/lib/pos/orderHistory';
import {
  buildOfflineTransactionRecord,
  getAllOfflineTransactionRecords,
  isIndexedDBAvailable,
  loadCachedSessionContext,
  loadDraftTicketsFromIndexedDB,
  loadSyncMetadata,
  offlineRecordToPosOrder,
  recoverInterruptedSyncingTransactions,
  type CachedTerminalSessionContext,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import {
  isPendingOutboxState,
  mapOrderToLifecycleState,
  requiresManualAttentionState,
} from '@/lib/offline/stateMachine';
import {
  computeClockSkewMs,
  deriveConnectivityState,
  getBrowserOnlineFlag,
  probeBackendHealth,
  type ConnectivitySnapshot,
} from '@/lib/offline/connectivity';
import { LAST_SUCCESSFUL_SYNC_METADATA_KEY } from '@/lib/offline/syncEngine';
import { usePwaLifecycle } from '@/lib/pwa/serviceWorkerClient';
import {
  AlertTriangle,
  Clock,
  Database,
  FileText,
  Lock,
  LogIn,
  RefreshCw,
  ShoppingBag,
  ShieldAlert,
  WifiOff,
  CheckCircle2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';

export type OfflineAuthRecoveryState =
  | 'UNVERIFIED_OFFLINE'
  | 'CHECKING'
  | 'AUTH_REQUIRED'
  | 'VERIFIED_RESTORING';

export interface StaffOfflineRecoveryShellProps {
  /**
   * Optional override used in automated tests instead of calling
   * `window.location.replace('/staff')` when backend & auth recover.
   */
  onRestoreLivePos?: () => void;
  /**
   * Optional custom health probe for deterministic unit testing.
   */
  probeHealthImpl?: typeof probeBackendHealth;
  /**
   * Disables automatic online redirect on initial mount (useful for inspecting
   * the static `/offline/staff` route directly during tests).
   */
  disableAutoRedirect?: boolean;
}

function createInitialOfflineRecoveryConnectivity(): ConnectivitySnapshot {
  // Deterministic across SSR and initial client hydration (never reads navigator.onLine during render).
  // Real browser connectivity is synchronized immediately post-mount in useEffect.
  return {
    status: 'OFFLINE',
    browserOnline: false,
    backendReachable: false,
    authExpired: false,
    lastCheckedAt: null,
    lastHealthyAt: null,
    serverClockSkewMs: null,
    hasClockSkewWarning: false,
    lastError:
      'Loaded cached offline shell — verifying connectivity and authentication.',
  };
}

function getPaymentHonestyBadge(record: OfflineTransactionRecord): {
  label: string;
  classes: string;
} {
  switch (record.paymentConfirmationStatus) {
    case 'SERVER_CONFIRMED':
      return {
        label: 'Server Confirmed',
        classes:
          'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800/70',
      };
    case 'AWAITING_OWNER_REVIEW':
      return {
        label: 'Awaiting Owner Review',
        classes:
          'bg-amber-100 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100 border-amber-300 dark:border-amber-700/70',
      };
    case 'REJECTED':
      return {
        label: 'Rejected (Manual Review)',
        classes:
          'bg-red-100 dark:bg-red-950/60 text-red-900 dark:text-red-200 border-red-300 dark:border-red-800/70',
      };
    case 'UNCONFIRMED_LOCAL':
    default:
      return {
        label: 'Unconfirmed Local Payment',
        classes:
          'bg-amber-100 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100 border-amber-300 dark:border-amber-700/70',
      };
  }
}

/**
 * Upper bound for settling the local IndexedDB recovery read. A stalled browser
 * storage read must surface a controlled error instead of an endless
 * "Reading IndexedDB..." state.
 */
export const LOCAL_RECOVERY_TIMEOUT_MS = 12_000;

export function StaffOfflineRecoveryShell({
  onRestoreLivePos,
  probeHealthImpl = probeBackendHealth,
  disableAutoRedirect = false,
}: StaffOfflineRecoveryShellProps = {}) {
  const [connectivity, setConnectivity] = useState<ConnectivitySnapshot>(() =>
    createInitialOfflineRecoveryConnectivity()
  );
  const [authRecoveryState, setAuthRecoveryState] =
    useState<OfflineAuthRecoveryState>('UNVERIFIED_OFFLINE');
  const [isCheckingConnection, setIsCheckingConnection] = useState(false);

  const [isRecoveringLocal, setIsRecoveringLocal] = useState(true);
  const [localRecoveryError, setLocalRecoveryError] = useState<string | null>(
    null
  );
  const [recoveredTransactions, setRecoveredTransactions] = useState<
    OfflineTransactionRecord[]
  >([]);
  const [recoveredDrafts, setRecoveredDrafts] = useState<PosOrder[]>([]);
  const [activeDraftId, setActiveDraftId] = useState<string>('');
  const [cachedSessionMeta, setCachedSessionMeta] =
    useState<CachedTerminalSessionContext | null>(null);
  const [lastSuccessfulSyncAt, setLastSuccessfulSyncAt] = useState<
    string | null
  >(null);
  const [selectedReceiptOrder, setSelectedReceiptOrder] =
    useState<PosOrder | null>(null);

  const { pwaStatus, applyPendingUpdate } = usePwaLifecycle({
    isCheckoutActive: false,
  });

  const isRestoringRef = useRef(false);

  // 1. Recover durable IndexedDB transactions, active cart drafts, and non-sensitive shift metadata
  const recoveryRunIdRef = useRef(0);

  const runLocalRecovery = useCallback(async () => {
    const runId = recoveryRunIdRef.current + 1;
    recoveryRunIdRef.current = runId;

    // Bounded watchdog: a stalled local storage read must never leave the shell
    // stuck on "Reading IndexedDB..." or reporting a false empty outbox.
    const watchdog = setTimeout(() => {
      if (recoveryRunIdRef.current !== runId) return;
      setIsRecoveringLocal(false);
      setLocalRecoveryError(
        'Local IndexedDB recovery did not finish in time. The pending order count is not confirmed yet — retry the local read.'
      );
    }, LOCAL_RECOVERY_TIMEOUT_MS);

    try {
        let idbRecords: OfflineTransactionRecord[] = [];
        let drafts: PosOrder[] = [];
        let nextActiveDraftId = '';
        let sessionCtx: CachedTerminalSessionContext | null = null;
        let lastSyncIso: string | null = null;
        let idbError: string | null = null;

        if (isIndexedDBAvailable()) {
          await recoverInterruptedSyncingTransactions();

          const [txRes, draftsRes, ctxRes, lastSyncRes] = await Promise.all([
            getAllOfflineTransactionRecords(),
            loadDraftTicketsFromIndexedDB(),
            loadCachedSessionContext(),
            loadSyncMetadata(LAST_SUCCESSFUL_SYNC_METADATA_KEY),
          ]);

          if (!txRes.ok && txRes.error) {
            idbError = txRes.error;
          }
          idbRecords = txRes.data || [];

          if (draftsRes.ok && draftsRes.data && draftsRes.data.tickets.length > 0) {
            drafts = sanitizeRestoredDraftOrders(draftsRes.data.tickets);
            nextActiveDraftId = draftsRes.data.activeOrderId || drafts[0]?.id || '';
          }

          if (ctxRes.ok && ctxRes.data) {
            sessionCtx = ctxRes.data;
          }

          if (lastSyncRes.ok && typeof lastSyncRes.data?.value === 'string') {
            lastSyncIso = lastSyncRes.data.value;
          }
        }

        // Fallback draft recovery from localStorage only if IndexedDB had no drafts
        if (drafts.length === 0 && typeof window !== 'undefined') {
          try {
            const saved = window.localStorage.getItem('active_pos_tickets_v1');
            if (saved) {
              const parsed = JSON.parse(saved);
              if (Array.isArray(parsed?.tickets) && parsed.tickets.length > 0) {
                drafts = sanitizeRestoredDraftOrders(parsed.tickets);
                nextActiveDraftId = parsed.activeOrderId || drafts[0]?.id || '';
              }
            }
          } catch {
            // ignore localStorage read errors
          }
        }

        // Non-destructively surface any actionable localStorage history rows if IDB was empty
        if (idbRecords.length === 0 && typeof window !== 'undefined') {
          const localHistory = loadOrderHistory().filter(
            (o) => !isLegacyLocalOnlyOrder(o) && o.status === 'COMPLETED'
          );
          if (localHistory.length > 0) {
            idbRecords = localHistory.map((order) =>
              buildOfflineTransactionRecord({
                order,
                state: mapOrderToLifecycleState(order),
              })
            );
          }
        }

        if (recoveryRunIdRef.current !== runId) return;
        setLocalRecoveryError(idbError);
        setRecoveredTransactions(idbRecords);
        setRecoveredDrafts(drafts);
        setActiveDraftId(nextActiveDraftId);
        setCachedSessionMeta(sessionCtx);
        setLastSuccessfulSyncAt(lastSyncIso);
    } catch (err) {
      if (recoveryRunIdRef.current !== runId) return;
      setLocalRecoveryError(
        err instanceof Error
          ? err.message
          : 'Unable to read local IndexedDB recovery store.'
      );
    } finally {
      clearTimeout(watchdog);
      if (recoveryRunIdRef.current === runId) {
        setIsRecoveringLocal(false);
      }
    }
  }, []);

  useEffect(() => {
    // Deferred to a macrotask so recovery state changes never happen synchronously
    // inside the effect body (same pattern as the connectivity check below).
    const initialTimer = setTimeout(() => {
      void runLocalRecovery();
    }, 0);
    return () => {
      clearTimeout(initialTimer);
      // Invalidate any in-flight recovery run on unmount / StrictMode remount.
      recoveryRunIdRef.current += 1;
    };
  }, [runLocalRecovery]);

  const handleRetryLocalRecovery = useCallback(() => {
    setIsRecoveringLocal(true);
    setLocalRecoveryError(null);
    void runLocalRecovery();
  }, [runLocalRecovery]);

  // 2. Honest connectivity & authentication verification (strictly network-only /api/pos/health)
  const verifyConnectivityAndAuth = useCallback(
    async (options?: { allowRedirect?: boolean }) => {
      const allowRedirect = options?.allowRedirect ?? !disableAutoRedirect;
      const browserOnline = getBrowserOnlineFlag();
      const nowIso = new Date().toISOString();

      if (!browserOnline) {
        setAuthRecoveryState('UNVERIFIED_OFFLINE');
        setConnectivity((prev) => ({
          ...prev,
          status: 'OFFLINE',
          browserOnline: false,
          backendReachable: false,
          authExpired: false,
          lastCheckedAt: nowIso,
          lastError:
            'Internet connection is offline. Authentication cannot be verified offline.',
        }));
        return;
      }

      setIsCheckingConnection(true);
      setAuthRecoveryState('CHECKING');

      try {
        const probe = await probeHealthImpl();
        const checkedAt = new Date().toISOString();
        const skew = computeClockSkewMs(probe.serverNow);

        const nextStatus = deriveConnectivityState({
          browserOnline: getBrowserOnlineFlag(),
          backendReachable: probe.backendReachable,
        });

        setConnectivity((prev) => ({
          ...prev,
          status: nextStatus,
          browserOnline: getBrowserOnlineFlag(),
          backendReachable: probe.backendReachable,
          authExpired: probe.backendReachable && !probe.authenticated,
          lastCheckedAt: checkedAt,
          lastHealthyAt: probe.backendReachable ? checkedAt : prev.lastHealthyAt,
          serverClockSkewMs: skew.skewMs ?? prev.serverClockSkewMs,
          hasClockSkewWarning: probe.serverNow
            ? skew.hasWarning
            : prev.hasClockSkewWarning,
          lastError: probe.backendReachable
            ? probe.authenticated
              ? null
              : probe.error || 'Staff authentication session expired.'
            : probe.error || 'Backend server is currently unreachable.',
        }));

        if (probe.backendReachable && probe.authenticated) {
          setAuthRecoveryState('VERIFIED_RESTORING');
          if (allowRedirect && !isRestoringRef.current) {
            isRestoringRef.current = true;
            if (onRestoreLivePos) {
              onRestoreLivePos();
            } else if (typeof window !== 'undefined') {
              window.location.replace('/staff');
            }
          }
        } else if (probe.backendReachable && !probe.authenticated) {
          setAuthRecoveryState('AUTH_REQUIRED');
        } else {
          setAuthRecoveryState('UNVERIFIED_OFFLINE');
        }
      } finally {
        setIsCheckingConnection(false);
      }
    },
    [disableAutoRedirect, onRestoreLivePos, probeHealthImpl]
  );

  // Listen for browser online/offline transitions; automatically verify when connectivity returns
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleOnline = () => {
      void verifyConnectivityAndAuth({ allowRedirect: !disableAutoRedirect });
    };

    const handleOffline = () => {
      setAuthRecoveryState('UNVERIFIED_OFFLINE');
      setConnectivity((prev) => ({
        ...prev,
        status: 'OFFLINE',
        browserOnline: false,
        backendReachable: false,
        authExpired: false,
        lastCheckedAt: new Date().toISOString(),
        lastError: 'Internet connection is offline.',
      }));
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Synchronize real navigator.onLine post-mount; if online, verify honestly via /api/pos/health.
    const initialTimer = setTimeout(() => {
      if (getBrowserOnlineFlag()) {
        void verifyConnectivityAndAuth({ allowRedirect: !disableAutoRedirect });
      } else {
        handleOffline();
      }
    }, 0);

    return () => {
      if (initialTimer) clearTimeout(initialTimer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [disableAutoRedirect, verifyConnectivityAndAuth]);

  const pendingTransactions = useMemo(
    () => recoveredTransactions.filter((r) => isPendingOutboxState(r.state)),
    [recoveredTransactions]
  );

  const manualAttentionTransactions = useMemo(
    () =>
      recoveredTransactions.filter((r) => requiresManualAttentionState(r.state)),
    [recoveredTransactions]
  );

  const pendingOwnerReviewTransactions = useMemo(
    () =>
      recoveredTransactions.filter((r) => r.state === 'PENDING_OWNER_REVIEW'),
    [recoveredTransactions]
  );

  const nonEmptyDrafts = useMemo(
    () => recoveredDrafts.filter((d) => d.items.length > 0),
    [recoveredDrafts]
  );

  const terminalNumber = cachedSessionMeta?.terminalNumber || '01';
  const showOfflineShellReady =
    pwaStatus.offlineShellReady || !connectivity.browserOnline;

  return (
    <div className="h-full max-h-full flex flex-col gap-2 overflow-hidden select-none">
      {/* 1. Offline Recovery Header (matches Staff POS design system) */}
      <header className="h-14 bg-card border-b border-border px-3 sm:px-5 flex items-center justify-between gap-2 sm:gap-4 shadow-2xs shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <BrandLogo size="md" href="" />
          <div className="hidden lg:block h-5 w-px bg-border" />
          <div className="hidden lg:flex items-center gap-2">
            <StatusBadge label="Offline Application Shell" variant="brand" />
            <span className="text-xs text-muted-foreground font-semibold truncate">
              Terminal #{terminalNumber} · Session Unverified Offline
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isCheckingConnection}
            onClick={() => void verifyConnectivityAndAuth({ allowRedirect: true })}
            className="h-9 px-3 rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${isCheckingConnection ? 'animate-spin' : ''}`}
            />
            <span>
              {isCheckingConnection ? 'Checking...' : 'Reconnect & Verify'}
            </span>
          </button>

          <a
            href="/owner/login?redirect=/staff&error=session_expired"
            className="h-9 px-3 rounded-xl bg-card hover:bg-elevated border border-border text-foreground text-xs font-bold flex items-center gap-1.5 transition-colors"
          >
            <LogIn className="w-3.5 h-3.5 text-brand" />
            <span>Sign In</span>
          </a>

          <ThemeToggle compact />
        </div>
      </header>

      {/* 2. Reused Connectivity & Sync Telemetry Bar */}
      <OfflineSyncStatusBar
        connectivity={connectivity}
        pendingCount={pendingTransactions.length}
        manualAttentionCount={manualAttentionTransactions.length}
        pendingOwnerReviewCount={pendingOwnerReviewTransactions.length}
        isSyncing={false}
        lastSuccessfulSyncAt={lastSuccessfulSyncAt}
        terminalNumber={terminalNumber}
        isRecoveringLocal={isRecoveringLocal}
        outboxUnverified={
          !isRecoveringLocal &&
          Boolean(localRecoveryError) &&
          recoveredTransactions.length === 0
        }
        persistenceError={localRecoveryError}
        offlineShellReady={showOfflineShellReady}
        authRequiredOffline={authRecoveryState !== 'VERIFIED_RESTORING'}
        updateAvailable={pwaStatus.updateAvailable}
        isUpdateDeferred={pwaStatus.updateDeferred}
        updateDeferredReason={pwaStatus.updateDeferredReason}
        onApplyUpdate={() => void applyPendingUpdate()}
        onCheckConnection={() =>
          void verifyConnectivityAndAuth({ allowRedirect: true })
        }
      />

      {/* 3. Explicit Authentication & Sync-Paused Recovery Banner */}
      <section
        role="alert"
        aria-label="Offline Authentication Recovery Notice"
        className={`mx-3 sm:mx-5 rounded-xl border px-3.5 py-2.5 text-xs flex flex-wrap items-center justify-between gap-3 shrink-0 ${
          authRecoveryState === 'VERIFIED_RESTORING'
            ? 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-300 dark:border-emerald-800/70 text-emerald-950 dark:text-emerald-100'
            : authRecoveryState === 'AUTH_REQUIRED'
              ? 'bg-red-50 dark:bg-red-950/45 border-red-300 dark:border-red-800/70 text-red-950 dark:text-red-100'
              : 'bg-amber-50 dark:bg-amber-950/45 border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100'
        }`}
      >
        <div className="flex items-start gap-2.5 flex-1 min-w-[260px]">
          {authRecoveryState === 'VERIFIED_RESTORING' ? (
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-emerald-700 dark:text-emerald-300" />
          ) : authRecoveryState === 'AUTH_REQUIRED' ? (
            <Lock className="w-4 h-4 mt-0.5 shrink-0 text-red-700 dark:text-red-300" />
          ) : (
            <WifiOff className="w-4 h-4 mt-0.5 shrink-0 text-amber-800 dark:text-amber-200" />
          )}

          <div className="space-y-0.5">
            {authRecoveryState === 'VERIFIED_RESTORING' ? (
              <>
                <p className="font-bold">
                  Connection &amp; Staff Session Verified — Restoring Live Staff POS
                </p>
                <p className="opacity-90">
                  Reloading the authenticated Staff POS terminal to resume active
                  drafts and synchronize pending transactions safely.
                </p>
              </>
            ) : authRecoveryState === 'AUTH_REQUIRED' ? (
              <>
                <p className="font-bold">
                  Authentication Required — Synchronization Paused
                </p>
                <p className="opacity-90">
                  The backend is reachable, but your Staff session could not be
                  verified or has expired. Sign in again to resume live checkout
                  and synchronize your local pending transactions. No IndexedDB
                  records were lost.
                </p>
              </>
            ) : (
              <>
                <p className="font-bold">
                  Cold Offline Recovery Mode — Authentication Unverified (Sync Paused)
                </p>
                <p className="opacity-90">
                  Loaded the cached non-sensitive Staff POS application shell while
                  offline. Staff authentication and billing status cannot be
                  verified without the server, so live checkout and cloud sync are
                  paused. Pending transactions and active cart drafts are safely
                  preserved in IndexedDB.
                </p>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {authRecoveryState === 'AUTH_REQUIRED' && (
            <a
              href="/owner/login?redirect=/staff&error=session_expired"
              className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-hover text-primary-foreground font-bold text-xs inline-flex items-center gap-1.5"
            >
              <LogIn className="w-3.5 h-3.5" />
              <span>Sign In to Resume POS</span>
            </a>
          )}
          <span
            role="status"
            aria-label="Local transaction recovery status"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-card/80 border border-border text-foreground font-semibold"
          >
            <Database className="w-3.5 h-3.5 text-brand" />
            <span>
              {isRecoveringLocal
                ? 'Reading IndexedDB...'
                : localRecoveryError && recoveredTransactions.length === 0
                  ? 'Local Queue Unverified'
                  : `Recovered: ${pendingTransactions.length} Pending · ${nonEmptyDrafts.length} Active Draft(s)`}
            </span>
          </span>
          {!isRecoveringLocal && localRecoveryError && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={handleRetryLocalRecovery}
              className="h-8 px-2.5 rounded-lg bg-card hover:bg-muted border-border text-foreground font-bold text-xs inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="size-3.5 text-brand" />
              <span>Retry Local Read</span>
            </Button>
          )}
        </div>
      </section>

      {/* 4. Two-Column Recovered Local Data View (Independent Scroll, No Second Cart/Checkout) */}
      <div className="flex-1 min-h-0 mx-3 sm:mx-5 mb-2 grid grid-cols-1 lg:grid-cols-12 gap-3 overflow-hidden">
        {/* Left: Recovered Pending & Local Transactions from IndexedDB */}
        <section
          aria-label="Recovered Pending Transactions"
          className="lg:col-span-7 flex flex-col min-h-0 bg-card rounded-2xl border border-border overflow-hidden shadow-2xs"
        >
          <div className="px-4 py-3 border-b border-border bg-elevated flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-brand" />
              <div>
                <h1 className="text-sm font-black text-foreground">
                  Recovered Local Transactions (IndexedDB)
                </h1>
                <p className="text-[11px] text-muted-foreground">
                  Unconfirmed offline orders remain queued here until online
                  authentication and Owner review complete.
                </p>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-lg bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-xs font-black tabular-nums">
              {isRecoveringLocal
                ? 'Reading IndexedDB...'
                : localRecoveryError && recoveredTransactions.length === 0
                  ? 'Unverified'
                  : `${pendingTransactions.length} Pending Sync`}
            </span>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2.5">
            {isRecoveringLocal ? (
              <div className="py-10 text-center text-xs text-muted-foreground">
                Recovering local transaction queue from IndexedDB...
              </div>
            ) : recoveredTransactions.length === 0 && localRecoveryError ? (
              <div className="py-10 text-center space-y-1.5">
                <p className="text-sm font-bold text-foreground">
                  Local offline queue could not be read
                </p>
                <p className="text-xs text-muted-foreground">
                  {localRecoveryError} Stored orders are not shown until the local
                  read succeeds — this is not an empty outbox.
                </p>
              </div>
            ) : recoveredTransactions.length === 0 ? (
              <div className="py-10 text-center space-y-1.5">
                <p className="text-sm font-bold text-foreground">
                  No local offline transactions stored
                </p>
                <p className="text-xs text-muted-foreground">
                  When offline orders are recorded in Staff POS, they will appear
                  here automatically even after a browser restart.
                </p>
              </div>
            ) : (
              recoveredTransactions.map((record) => {
                const badge = getPaymentHonestyBadge(record);
                const itemCount = record.cartSnapshot.reduce(
                  (sum, item) => sum + item.quantity,
                  0
                );
                return (
                  <article
                    key={record.localId}
                    aria-label={`Recovered transaction ${record.localToken}`}
                    className="rounded-xl border border-border bg-elevated/70 p-3 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-[200px] flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-black text-foreground">
                          Order {record.serverToken || record.localToken}
                        </span>
                        <span className="px-2 py-0.5 rounded-md bg-muted border border-border text-[10px] font-black uppercase text-foreground">
                          {record.state}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-md border text-[10px] font-bold ${badge.classes}`}
                        >
                          {badge.label}
                        </span>
                      </div>

                      <div className="text-xs text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-0.5">
                        <span>
                          {itemCount} item{itemCount === 1 ? '' : 's'}
                        </span>
                        <span>Method: {record.paymentMethod}</span>
                        {record.businessDate && (
                          <span>Business Date: {record.businessDate}</span>
                        )}
                      </div>

                      <div className="text-[11px] text-foreground/90">
                        {record.cartSnapshot
                          .map((it) => `${it.quantity}x ${it.productName}`)
                          .join(', ')}
                      </div>

                      {record.lastError && (
                        <p className="text-[11px] text-amber-900 dark:text-amber-200 flex items-center gap-1">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>{record.lastError}</span>
                        </p>
                      )}
                    </div>

                    <div className="flex flex-col items-end gap-1.5 shrink-0">
                      <span className="text-base font-black text-foreground tabular-nums">
                        {formatPaise(record.pricingSnapshot.totalPaise)}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedReceiptOrder(offlineRecordToPosOrder(record))
                        }
                        className="px-2.5 py-1 rounded-lg bg-card hover:bg-muted border border-border text-[11px] font-bold text-foreground inline-flex items-center gap-1 cursor-pointer"
                      >
                        <FileText className="w-3 h-3 text-brand" />
                        <span>View Local Receipt</span>
                      </button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </section>

        {/* Right: Recovered Active Cart Drafts (Read-Only Preservation View) */}
        <section
          aria-label="Recovered Active Cart Drafts"
          className="lg:col-span-5 flex flex-col min-h-0 bg-card rounded-2xl border border-border overflow-hidden shadow-2xs"
        >
          <div className="px-4 py-3 border-b border-border bg-elevated flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <ShoppingBag className="w-4 h-4 text-brand" />
              <div>
                <h2 className="text-sm font-black text-foreground">
                  Recovered Active Cart Drafts
                </h2>
                <p className="text-[11px] text-muted-foreground">
                  Preserved in IndexedDB; resumes automatically once live Staff
                  POS reconnects.
                </p>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-lg bg-card border border-border text-foreground text-xs font-black tabular-nums">
              {nonEmptyDrafts.length} Active
            </span>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2.5">
            {isRecoveringLocal ? (
              <div className="py-10 text-center text-xs text-muted-foreground">
                Loading active cart drafts from IndexedDB...
              </div>
            ) : nonEmptyDrafts.length === 0 ? (
              <div className="py-10 text-center space-y-1.5">
                <p className="text-sm font-bold text-foreground">
                  No active cart drafts with items
                </p>
                <p className="text-xs text-muted-foreground">
                  Any in-progress counter cart saved before closing the browser
                  will recover here automatically.
                </p>
              </div>
            ) : (
              nonEmptyDrafts.map((draft) => {
                const isActive = draft.id === activeDraftId;
                return (
                  <article
                    key={draft.id}
                    aria-label={`Recovered draft ${draft.token}`}
                    className={`rounded-xl border p-3 space-y-2 ${
                      isActive
                        ? 'border-primary/50 bg-elevated'
                        : 'border-border bg-elevated/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-black text-foreground">
                          Draft {draft.token}
                        </span>
                        <span className="px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-[10px] font-black uppercase">
                          PROCESSING DRAFT
                        </span>
                        {isActive && (
                          <span className="text-[10px] font-bold text-brand">
                            Active Ticket
                          </span>
                        )}
                      </div>
                      <span className="text-sm font-black text-foreground tabular-nums">
                        {formatPaise(draft.totalPaise)}
                      </span>
                    </div>

                    <ul className="space-y-1 border-t border-border/70 pt-2">
                      {draft.items.map((item) => (
                        <li
                          key={item.lineId}
                          className="flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <span className="font-semibold text-foreground">
                              {item.quantity}x {item.productName}
                            </span>
                            {(item.variantLabel || item.addOnLabel) && (
                              <span className="text-[11px] text-muted-foreground ml-1">
                                ({[item.variantLabel, item.addOnLabel]
                                  .filter(Boolean)
                                  .join(' · ')})
                              </span>
                            )}
                          </div>
                          <span className="font-bold text-foreground tabular-nums shrink-0">
                            {formatPaise(item.lineTotalPaise)}
                          </span>
                        </li>
                      ))}
                    </ul>

                    <div className="border-t border-border/70 pt-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>
                        Subtotal {formatPaise(draft.subtotalPaise)} + GST{' '}
                        {formatPaise(draft.taxPreviewPaise)}
                      </span>
                      <span className="font-semibold text-foreground">
                        {draft.totalQuantity} item
                        {draft.totalQuantity === 1 ? '' : 's'}
                      </span>
                    </div>
                  </article>
                );
              })
            )}

            {/* Honest Security Notice Footer */}
            <div className="rounded-xl border border-border bg-subtle/60 p-3 text-[11px] text-muted-foreground space-y-1">
              <div className="flex items-center gap-1.5 font-bold text-foreground">
                <ShieldAlert className="w-3.5 h-3.5 text-brand shrink-0" />
                <span>Security &amp; Billing Protections Active</span>
              </div>
              <p>
                Offline recovery never fabricates authentication, never activates
                or stops billing sessions, and never marks unconfirmed offline
                payments as settled.
              </p>
              {cachedSessionMeta && (
                <p className="text-[10px]">
                  Last cached terminal metadata: Terminal #
                  {cachedSessionMeta.terminalNumber} (informational only —
                  unverified offline).
                </p>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* 5. Read-Only Local Receipt Inspection Modal */}
      {selectedReceiptOrder && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Local receipt for order ${selectedReceiptOrder.token}`}
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
        >
          <div className="w-full max-w-lg max-h-[90dvh] bg-card rounded-2xl border border-border shadow-xl overflow-y-auto p-4">
            <OrderReceiptView
              order={selectedReceiptOrder}
              onBack={() => setSelectedReceiptOrder(null)}
              onClose={() => setSelectedReceiptOrder(null)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
