'use client';

import React, { useState, useEffect } from 'react';
import { formatPaise } from '@/lib/pos/calculations';
import type {
  ActiveCashierOption,
  TerminalBillingStatusSnapshot,
} from '@/app/actions/billing-sessions';
import {
  Clock,
  UserCheck,
  CheckCircle2,
  AlertCircle,
  ShoppingBag,
  IndianRupee,
  History,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';

function formatDurationHms(totalSeconds: number): string {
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

function formatTimeShort(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

interface BillingSessionBarProps {
  billingStatus: TerminalBillingStatusSnapshot | null;
  isLoading: boolean;
  statusLoaded?: boolean;
  statusError?: string | null;
  activationWarning?: string | null;
  selectedStaffMemberId: string;
  lockCashierSelection?: boolean;
  onSelectStaffMember: (staffMemberId: string) => void;
  onRefreshStatus?: () => Promise<void>;
  feedback: { type: 'success' | 'error'; message: string } | null;
  onClearFeedback: () => void;
}

export function BillingSessionBar({
  billingStatus,
  isLoading,
  statusLoaded = true,
  statusError = null,
  activationWarning = null,
  selectedStaffMemberId,
  lockCashierSelection = false,
  onSelectStaffMember,
  onRefreshStatus,
  feedback,
  onClearFeedback,
}: BillingSessionBarProps) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const isActive = Boolean(
    statusLoaded &&
    billingStatus?.active &&
    billingStatus?.active_session
  );
  const activeSession = billingStatus?.active_session || null;
  const previousSession = billingStatus?.previous_session || null;
  const activeCashiers: ActiveCashierOption[] = billingStatus?.active_cashiers || [];

  // Live duration timer when billing is ON
  useEffect(() => {
    if (!isActive || !activeSession?.started_at) {
      setElapsedSeconds(0);
      return;
    }

    const startMs = new Date(activeSession.started_at).getTime();
    const updateElapsed = () => {
      if (Number.isNaN(startMs)) return;
      const diffSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      setElapsedSeconds(diffSec);
    };

    updateElapsed();
    const timer = setInterval(updateElapsed, 1000);
    return () => clearInterval(timer);
  }, [isActive, activeSession?.started_at]);

  const selectedCashier = activeCashiers.find(
    (c) => c.id === selectedStaffMemberId
  );

  const displayedEmployeeLabel = selectedCashier
    ? `${selectedCashier.full_name} (${selectedCashier.cashier_code})`
    : activeSession?.staff_member_name
      ? `${activeSession.staff_member_name}${activeSession.cashier_code ? ` (${activeSession.cashier_code})` : ''
      }`
      : billingStatus?.actor?.full_name
        ? `${billingStatus.actor.full_name}${billingStatus.actor.cashier_code
          ? ` (${billingStatus.actor.cashier_code})`
          : ''
        }`
        : 'Counter Cashier';

  return (
    <section
      aria-label="Billing Session Status"
      className={`mx-3 sm:mx-5 mt-1.5 rounded-xl border px-3.5 py-2.5 transition-colors shrink-0 ${isActive
        ? 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-300 dark:border-emerald-800/70 text-emerald-950 dark:text-emerald-100'
        : 'bg-amber-50 dark:bg-amber-950/45 border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100'
        }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        {/* Left: Read-Only Current Billing Status & Session Details */}
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Status Badge */}
          <div
            role="status"
            aria-label={isActive ? 'Billing Status: ON' : 'Billing Status: OFF'}
            className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-lg text-xs font-black uppercase tracking-wider border ${isActive
              ? 'bg-emerald-600 text-white border-emerald-700'
              : 'bg-rose-700 text-white border-rose-800'
              }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${isActive ? 'bg-white animate-pulse' : 'bg-rose-200'
                }`}
            />
            <span>{isActive ? 'BILLING ON' : 'BILLING OFF'}</span>
          </div>

          {isActive && activeSession ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1 font-bold text-emerald-950 dark:text-emerald-100 bg-card/90 px-2.5 py-1 rounded-lg border border-emerald-200 dark:border-emerald-800/70">
                <Clock className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-300" />
                <span>Started: {formatTimeShort(activeSession.started_at)}</span>
              </span>

              <span
                aria-label="Current session duration"
                className="inline-flex items-center gap-1 font-black text-emerald-900 dark:text-emerald-200 bg-card/90 px-2.5 py-1 rounded-lg border border-emerald-200 dark:border-emerald-800/70"
              >
                <span>Duration: {formatDurationHms(elapsedSeconds)}</span>
              </span>

              <span
                aria-label="Session order count"
                className="inline-flex items-center gap-1 font-bold text-emerald-950 dark:text-emerald-100 bg-card/90 px-2.5 py-1 rounded-lg border border-emerald-200 dark:border-emerald-800/70"
              >
                <ShoppingBag className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-300" />
                <span>{activeSession.order_count} orders</span>
              </span>

              <span
                aria-label="Session sales total"
                className="inline-flex items-center gap-1 font-black text-emerald-950 dark:text-emerald-100 bg-card/90 px-2.5 py-1 rounded-lg border border-emerald-200 dark:border-emerald-800/70"
              >
                <IndianRupee className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-300" />
                <span>{formatPaise(activeSession.sales_total_paise || 0)}</span>
              </span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-bold text-amber-950 dark:text-amber-100">
                {isLoading && !statusLoaded
                  ? 'Verifying terminal billing status from server...'
                  : !statusLoaded && statusError
                    ? `Billing status unavailable (${statusError}). Counter checkout is blocked until billing status is confirmed.`
                    : 'Billing is currently closed. Sign in again to activate billing for this terminal; checkout remains blocked.'}
              </span>
              {previousSession && (
                <span
                  aria-label="Previous billing session summary"
                  className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-foreground/80 bg-card/90 px-2.5 py-1 rounded-lg border border-amber-200 dark:border-amber-700/70"
                >
                  <History className="w-3.5 h-3.5 text-brand" />
                  <span>
                    Last session: {formatTimeShort(previousSession.started_at)}–
                    {formatTimeShort(previousSession.stopped_at)} ·{' '}
                    {previousSession.order_count} orders (
                    {formatPaise(previousSession.sales_total_paise || 0)})
                    {previousSession.staff_member_name
                      ? ` · ${previousSession.staff_member_name}`
                      : ''}
                    {previousSession.stop_reason
                      ? ` (${previousSession.stop_reason})`
                      : ''}
                  </span>
                </span>
              )}
            </div>
          )}
        </div>

        {/* Right: Employee Attribution & Safe Refresh when OFF/Unavailable */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 bg-card px-2.5 py-1 rounded-lg border border-border text-xs">
            <UserCheck className="w-3.5 h-3.5 text-brand shrink-0" />
            <label
              htmlFor="pos-cashier-select"
              className="text-[11px] font-bold text-muted-foreground whitespace-nowrap"
            >
              Employee:
            </label>
            {activeCashiers.length > 0 && !lockCashierSelection ? (
              <select
                id="pos-cashier-select"
                aria-label="Selected Employee"
                value={selectedStaffMemberId}
                onChange={(e) => onSelectStaffMember(e.target.value)}
                disabled={isLoading}
                className="text-xs font-bold text-foreground bg-card rounded px-1 py-0.5 focus:outline-none cursor-pointer pr-1"
              >
                {activeCashiers.map((emp) => (
                  <option key={emp.id} value={emp.id} className="bg-card text-foreground">
                    {emp.full_name} ({emp.cashier_code})
                  </option>
                ))}
              </select>
            ) : (
              <span
                id="pos-cashier-select"
                className="text-xs font-bold text-foreground"
              >
                {displayedEmployeeLabel}
              </span>
            )}
          </div>

          {!isActive && onRefreshStatus && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void onRefreshStatus()}
              disabled={isLoading}
              aria-label="Refresh Billing Status"
              className="h-8 px-3 rounded-lg bg-card hover:bg-amber-100 dark:hover:bg-amber-950/75 border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw
                className={`size-3.5 ${isLoading ? 'animate-spin' : ''}`}
              />
              <span>Refresh Status</span>
            </Button>
          )}
        </div>
      </div>

      {/* Login Activation Warning Banner */}
      {activationWarning && !isActive && (
        <div
          role="alert"
          aria-label="Billing Activation Warning"
          className="mt-2 px-3 py-1.5 rounded-lg border bg-amber-100 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-xs font-bold flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 text-amber-800 dark:text-amber-300 shrink-0" />
            <span>{activationWarning}</span>
          </div>
          <a
            href="/owner/login?mode=staff"
            className="text-[11px] font-black underline hover:no-underline"
          >
            Sign In Again
          </a>
        </div>
      )}

      {/* Confirmed Server Feedback Banner */}
      {feedback && (
        <div
          role={feedback.type === 'error' ? 'alert' : 'status'}
          className={`mt-2 px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center justify-between gap-2 ${feedback.type === 'error'
            ? 'bg-rose-100 dark:bg-rose-950/60 border-rose-300 dark:border-rose-800/70 text-rose-900 dark:text-rose-200'
            : 'bg-emerald-100 dark:bg-emerald-950/60 border-emerald-300 dark:border-emerald-800/70 text-emerald-900 dark:text-emerald-200'
            }`}
        >
          <div className="flex items-center gap-1.5">
            {feedback.type === 'error' ? (
              <AlertCircle className="w-3.5 h-3.5 text-rose-700 dark:text-rose-300 shrink-0" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-300 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={onClearFeedback}
            className="text-[11px] font-black underline hover:no-underline cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}
    </section>
  );
}
