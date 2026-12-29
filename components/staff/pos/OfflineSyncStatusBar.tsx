'use client';

import React from 'react';
import type { ConnectivitySnapshot } from '@/lib/offline/connectivity';
import {
  Wifi,
  WifiOff,
  AlertTriangle,
  RefreshCw,
  Clock,
  CheckCircle2,
  ShieldAlert,
  HardDrive,
  Lock,
  ArrowUpCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';

interface OfflineSyncStatusBarProps {
  connectivity: ConnectivitySnapshot;
  pendingCount: number;
  manualAttentionCount: number;
  pendingOwnerReviewCount: number;
  isSyncing: boolean;
  /** True while the local IndexedDB outbox is still being read; the pending count is not yet known. */
  isRecoveringLocal?: boolean;
  /** True when the local read failed, so an empty pending count cannot be trusted. */
  outboxUnverified?: boolean;
  lastSuccessfulSyncAt: string | null;
  terminalNumber: string;
  isOfflineBillingContinuity?: boolean;
  persistenceError?: string | null;
  isDegradedStorage?: boolean;
  offlineShellReady?: boolean;
  authRequiredOffline?: boolean;
  updateAvailable?: boolean;
  isUpdateDeferred?: boolean;
  updateDeferredReason?: string | null;
  onApplyUpdate?: () => void;
  onSyncNow?: () => void;
  onCheckConnection?: () => void;
  onOpenOrderHistory?: () => void;
}

function formatSyncTime(iso?: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Never';
  return d.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

export function OfflineSyncStatusBar({
  connectivity,
  pendingCount,
  manualAttentionCount,
  pendingOwnerReviewCount,
  isSyncing,
  lastSuccessfulSyncAt,
  terminalNumber,
  isRecoveringLocal = false,
  outboxUnverified = false,
  isOfflineBillingContinuity = false,
  persistenceError = null,
  isDegradedStorage = false,
  offlineShellReady = false,
  authRequiredOffline = false,
  updateAvailable = false,
  isUpdateDeferred = false,
  updateDeferredReason = null,
  onApplyUpdate,
  onSyncNow,
  onCheckConnection,
  onOpenOrderHistory,
}: OfflineSyncStatusBarProps) {
  const isOnline = connectivity.status === 'ONLINE';
  const isOffline = connectivity.status === 'OFFLINE';

  const statusPill = isOnline
    ? {
        label: 'Online · Backend Ready',
        classes:
          'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800/70',
        Icon: Wifi,
      }
    : isOffline
      ? {
          label: isDegradedStorage
            ? 'Offline Mode (Degraded Local Storage)'
            : 'Offline Mode (Local IndexedDB)',
          classes:
            'bg-amber-100 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100 border-amber-300 dark:border-amber-700/70',
          Icon: WifiOff,
        }
      : {
          label: 'Backend Unavailable (Local Safe)',
          classes:
            'bg-rose-100 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border-rose-300 dark:border-rose-800/70',
          Icon: AlertTriangle,
        };

  const StatusIcon = statusPill.Icon;

  return (
    <section
      aria-label="Connectivity and Synchronization Status"
      className="mx-3 sm:mx-5 rounded-xl border border-border bg-card px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0 transition-colors duration-200"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          role="status"
          aria-label={`Connectivity: ${statusPill.label}`}
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border font-bold transition-colors duration-200 ${statusPill.classes}`}
        >
          <StatusIcon className="w-3 h-3 shrink-0" />
          <span>{statusPill.label}</span>
        </span>

        <span className="text-muted-foreground font-semibold">
          Terminal #{terminalNumber}
        </span>

        {offlineShellReady && (
          <span
            role="status"
            aria-label="Offline application shell cached and ready"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-elevated border border-border text-foreground font-semibold"
          >
            <HardDrive className="w-3 h-3 shrink-0 text-brand" />
            <span>Offline Shell Ready</span>
          </span>
        )}

        {(authRequiredOffline || connectivity.authExpired) && (
          <span
            role="status"
            aria-label="Authentication required before synchronization"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-100 dark:bg-red-950/60 border border-red-300 dark:border-red-800/70 text-red-900 dark:text-red-200 font-bold"
          >
            <Lock className="w-3 h-3 shrink-0" />
            <span>
              {connectivity.authExpired
                ? 'Authentication Required'
                : 'Auth Unverified Offline'}
            </span>
          </span>
        )}

        {isOfflineBillingContinuity && (
          <span className="px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-700/70 text-amber-900 dark:text-amber-200 font-bold">
            Cached Shift Continuity (Unverified Offline)
          </span>
        )}

        {connectivity.hasClockSkewWarning && (
          <span
            role="status"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/45 border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 font-bold"
          >
            <Clock className="w-3 h-3 shrink-0" />
            <span>Device clock differs from server</span>
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {isRecoveringLocal ? (
          <span
            role="status"
            aria-label="Reading local offline outbox"
            className="inline-flex items-center gap-1 font-bold text-muted-foreground"
          >
            <RefreshCw className="w-3 h-3 animate-spin" />
            <span>Reading Local Outbox...</span>
          </span>
        ) : isSyncing ? (
          <span className="inline-flex items-center gap-1 font-bold text-brand">
            <RefreshCw className="w-3 h-3 animate-spin" />
            <span>Synchronizing...</span>
          </span>
        ) : outboxUnverified && pendingCount === 0 ? (
          <span
            role="status"
            aria-label="Local offline outbox could not be verified"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-100 dark:bg-red-950/60 border border-red-300 dark:border-red-800/70 text-red-900 dark:text-red-200 font-bold"
          >
            <ShieldAlert className="w-3 h-3" />
            <span>Outbox Unverified</span>
          </span>
        ) : pendingCount > 0 ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-700/70 text-amber-900 dark:text-amber-200 font-bold tabular-nums">
            <Clock className="w-3 h-3" />
            <span>{pendingCount} Pending Sync</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 font-semibold">
            <CheckCircle2 className="w-3 h-3" />
            <span>Outbox Clear</span>
          </span>
        )}

        {manualAttentionCount > 0 && (
          <button
            type="button"
            onClick={onOpenOrderHistory}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-100 dark:bg-red-950/60 border border-red-300 dark:border-red-800/70 text-red-900 dark:text-red-200 font-bold cursor-pointer"
          >
            <ShieldAlert className="w-3 h-3" />
            <span>{manualAttentionCount} Manual Attention</span>
          </button>
        )}

        {pendingOwnerReviewCount > 0 && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 font-bold tabular-nums">
            <span>{pendingOwnerReviewCount} Owner Review</span>
          </span>
        )}

        <span className="text-muted-foreground hidden sm:inline tabular-nums">
          Last Sync: {formatSyncTime(lastSuccessfulSyncAt)}
        </span>

        {updateAvailable && (
          <div className="inline-flex items-center gap-1.5">
            <span
              role="status"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800/70 text-blue-900 dark:text-blue-200 font-bold"
            >
              <ArrowUpCircle className="w-3 h-3 shrink-0" />
              <span>New Version Available</span>
            </span>
            {onApplyUpdate && (
              <button
                type="button"
                disabled={isUpdateDeferred}
                title={
                  isUpdateDeferred
                    ? updateDeferredReason ||
                      'Finish active checkout before updating.'
                    : 'Reload to apply the new application version'
                }
                onClick={onApplyUpdate}
                className="px-2 py-0.5 rounded-md bg-blue-600 hover:bg-blue-700 text-white font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isUpdateDeferred ? 'Update Deferred' : 'Update App'}
              </button>
            )}
          </div>
        )}

        {!isOnline && onCheckConnection && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onCheckConnection}
            className="h-7 px-2.5 rounded-lg border-border bg-elevated hover:bg-muted text-foreground text-[11px] font-bold cursor-pointer"
          >
            Check Connection
          </Button>
        )}

        {pendingCount > 0 && onSyncNow && (
          <Button
            type="button"
            size="xs"
            disabled={isSyncing}
            onClick={onSyncNow}
            className="h-7 px-2.5 rounded-lg bg-primary hover:bg-primary-hover text-primary-foreground text-[11px] font-bold cursor-pointer"
          >
            {isSyncing ? 'Syncing...' : 'Sync Now'}
          </Button>
        )}
      </div>

      {persistenceError && (
        <div
          role="alert"
          className="w-full mt-1 px-2.5 py-1.5 rounded-lg bg-red-100 dark:bg-red-950/60 border border-red-300 dark:border-red-800/70 text-red-950 dark:text-red-100 font-bold flex items-center gap-1.5"
        >
          <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
          <span>{persistenceError}</span>
        </div>
      )}
    </section>
  );
}
