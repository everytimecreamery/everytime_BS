'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { formatPaise } from '@/lib/pos/calculations';
import {
  formatBusinessDateLabel,
  parseRupeesToPaise,
  resolveBusinessDate,
} from '@/lib/business-day';
import {
  getBusinessDayOverviewAction,
  listBusinessDaysAction,
  openBusinessDayAction,
  recordCashReconciliationAction,
  closeBusinessDayWithBillingStopAction,
  type BusinessDayOverviewPayload,
} from '@/app/actions/billing-sessions';
import {
  FileSpreadsheet,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  ShieldCheck,
  Lock,
  Banknote,
  QrCode,
  CreditCard,
  Loader2,
  AlertTriangle,
} from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { DatePicker } from '@/components/ui/date-picker';
import { Alert, AlertDescription } from '@/components/ui/alert';

interface OwnerDailyClosureViewProps {
  storeId?: string | null;
}

export function OwnerDailyClosureView({ storeId }: OwnerDailyClosureViewProps) {
  const [selectedDate, setSelectedDate] = useState<string>(() =>
    resolveBusinessDate()
  );
  const [overview, setOverview] = useState<BusinessDayOverviewPayload | null>(
    null
  );
  const [recentDays, setRecentDays] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Open Business Day form state
  const [openingFloatInput, setOpeningFloatInput] = useState('0');
  const [openingNotes, setOpeningNotes] = useState('');
  const [isOpeningDay, setIsOpeningDay] = useState(false);

  // Cash Reconciliation form state
  const [countedCashInput, setCountedCashInput] = useState('');
  const [reconNotes, setReconNotes] = useState('');
  const [isRecordingCash, setIsRecordingCash] = useState(false);

  // Authorized Business Day Closure form state
  const [closingNotes, setClosingNotes] = useState('');
  const [stopReason, setStopReason] = useState('Authorized business closing');
  const [acknowledgeUnresolved, setAcknowledgeUnresolved] = useState(false);
  const [confirmClosure, setConfirmClosure] = useState(false);
  const [isClosingDay, setIsClosingDay] = useState(false);

  const loadRequestIdRef = useRef(0);

  const loadClosureData = useCallback(
    async (dateOverride?: string | null) => {
      const requestId = ++loadRequestIdRef.current;
      setLoading(true);
      setError(null);
      try {
        const targetDate = dateOverride ?? selectedDate;
        const [ovRes, listRes] = await Promise.all([
          getBusinessDayOverviewAction({ businessDate: targetDate }),
          listBusinessDaysAction(14),
        ]);

        if (loadRequestIdRef.current !== requestId) {
          return;
        }

        if (!ovRes.success || !ovRes.data) {
          setError(ovRes.error || 'Failed to load business day overview.');
          setOverview(null);
        } else {
          setOverview(ovRes.data);
          if (ovRes.data.business_date && !dateOverride) {
            setSelectedDate(ovRes.data.business_date);
          }
        }

        if (listRes.success && Array.isArray(listRes.data)) {
          setRecentDays(listRes.data);
        }
      } catch (err: unknown) {
        if (loadRequestIdRef.current === requestId) {
          setError(
            err instanceof Error
              ? err.message
              : 'Unexpected error loading daily closure data.'
          );
        }
      } finally {
        if (loadRequestIdRef.current === requestId) {
          setLoading(false);
        }
      }
    },
    [selectedDate]
  );

  const prevSelectedDateRef = useRef<string>(selectedDate);
  const prevStoreIdRef = useRef<string | undefined>(storeId);

  useEffect(() => {
    const dateChanged = prevSelectedDateRef.current !== selectedDate;
    const storeChanged = prevStoreIdRef.current !== storeId;
    if (!dateChanged && !storeChanged) {
      return;
    }
    prevSelectedDateRef.current = selectedDate;
    prevStoreIdRef.current = storeId;

    setConfirmClosure(false);
    setAcknowledgeUnresolved(false);
    setCountedCashInput('');
    setReconNotes('');
    setClosingNotes('');
    setStopReason('Authorized business closing');
    setOpeningFloatInput('0');
    setOpeningNotes('');
    setFeedback(null);
  }, [selectedDate, storeId]);

  useEffect(() => {
    void loadClosureData(selectedDate);
  }, [selectedDate, storeId, loadClosureData]);

  const handleOpenBusinessDay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isOpeningDay) return;
    setFeedback(null);

    const parsed = parseRupeesToPaise(openingFloatInput || '0');
    if (!parsed.valid) {
      setFeedback({
        type: 'error',
        message: parsed.error || 'Invalid opening cash float.',
      });
      return;
    }

    setIsOpeningDay(true);
    try {
      const res = await openBusinessDayAction({
        businessDate: selectedDate,
        openingFloatPaise: parsed.paise,
        notes: openingNotes.trim() || null,
      });

      if (!res.success) {
        setFeedback({
          type: 'error',
          message: res.error || 'Failed to open business day.',
        });
        return;
      }

      setOpeningNotes('');
      setFeedback({
        type: 'success',
        message: `Business day ${selectedDate} opened successfully.`,
      });
      await loadClosureData(selectedDate);
    } finally {
      setIsOpeningDay(false);
    }
  };

  const handleRecordCashCount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isRecordingCash || !overview?.business_day?.id) return;
    setFeedback(null);

    const parsed = parseRupeesToPaise(countedCashInput);
    if (!parsed.valid) {
      setFeedback({
        type: 'error',
        message: parsed.error || 'Enter a valid counted cash amount.',
      });
      return;
    }

    setIsRecordingCash(true);
    try {
      const res = await recordCashReconciliationAction({
        businessDayId: overview.business_day.id,
        countedCashPaise: parsed.paise,
        notes: reconNotes.trim() || null,
      });

      if (!res.success) {
        setFeedback({
          type: 'error',
          message: res.error || 'Failed to record cash count.',
        });
        return;
      }

      setCountedCashInput('');
      setReconNotes('');
      setFeedback({
        type: 'success',
        message: 'Cash reconciliation recorded and linked to this business day.',
      });
      await loadClosureData(selectedDate);
    } finally {
      setIsRecordingCash(false);
    }
  };

  const handleAuthorizeDailyClosure = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isClosingDay || !overview?.business_day?.id) return;
    setFeedback(null);

    if (!confirmClosure) {
      setFeedback({
        type: 'error',
        message:
          'Please confirm authorization to stop active billing sessions and close this business day.',
      });
      return;
    }

    setIsClosingDay(true);
    try {
      const res = await closeBusinessDayWithBillingStopAction({
        businessDayId: overview.business_day.id,
        closingNotes: closingNotes.trim() || null,
        acknowledgeUnresolved,
        stopReason: stopReason.trim() || 'Authorized business closing',
      });

      if (!res.success) {
        setFeedback({
          type: 'error',
          message:
            res.error ||
            'Business day closure failed. No billing sessions were stopped.',
        });
        await loadClosureData(selectedDate);
        return;
      }

      const stoppedCount = Number(res.data?.stopped_billing_session_count ?? 0);
      setClosingNotes('');
      setAcknowledgeUnresolved(false);
      setConfirmClosure(false);
      setFeedback({
        type: 'success',
        message: `Business day ${overview.business_day.business_date} closed and Original Z-Report generated. ${stoppedCount} active billing session(s) stopped atomically.`,
      });
      await loadClosureData(selectedDate);
    } finally {
      setIsClosingDay(false);
    }
  };

  const businessDay = overview?.business_day ?? null;
  const unresolvedItems = overview?.unresolved_items ?? [];
  const activeSessionNotice = unresolvedItems.find(
    (item) => item.code === 'ACTIVE_BILLING_SESSIONS'
  );
  const hardBlockingItems = unresolvedItems.filter(
    (item) =>
      item.severity === 'BLOCKING' && item.code !== 'ACTIVE_BILLING_SESSIONS'
  );
  const acknowledgeItems = unresolvedItems.filter(
    (item) => item.severity === 'ACKNOWLEDGE'
  );

  const canExecuteClosure =
    businessDay?.status === 'OPEN' &&
    hardBlockingItems.length === 0 &&
    (acknowledgeItems.length === 0 || acknowledgeUnresolved) &&
    confirmClosure &&
    !isClosingDay;

  return (
    <div className="space-y-6" aria-label="Owner Daily Closure and Z-Report">
      {/* Header Controls */}
      <Card className="rounded-2xl border-border/90 shadow-xs py-0">
        <CardContent className="p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="size-11 rounded-xl bg-elevated border border-border flex items-center justify-center text-brand shrink-0">
              <FileSpreadsheet className="size-5" />
            </div>
            <div>
              <h3 className="text-base font-black text-foreground">
                Reports, Z-Report &amp; Authorized Daily Closure
              </h3>
              <p className="text-xs text-muted-foreground">
                Business dates roll over at 12:00 AM IST. Billing remains active
                until authorized Owner Daily Closure stops active sessions.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor="closure-business-date"
              className="text-xs font-bold text-muted-foreground"
            >
              Business Date (IST):
            </label>
            <input
              id="closure-business-date"
              type="date"
              value={selectedDate}
              onChange={(e) => {
                if (e.target.value) setSelectedDate(e.target.value);
              }}
              className="h-9 px-2.5 rounded-lg border border-border bg-elevated text-xs font-bold text-foreground tabular-nums"
            />
            <DatePicker
              value={selectedDate}
              onChange={(next) => {
                if (next) setSelectedDate(next);
              }}
              ariaLabel="Open closure calendar picker"
              className="h-9 text-xs"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void loadClosureData(selectedDate)}
              disabled={loading}
              aria-label="Refresh Daily Closure Overview"
              className="h-9 px-3 rounded-lg bg-card hover:bg-elevated text-xs font-bold cursor-pointer"
            >
              <RefreshCw
                className={`size-3.5 ${loading ? 'animate-spin text-brand' : ''}`}
              />
              <span>Refresh</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {error && (
        <Alert variant="destructive" role="alert" className="rounded-xl">
          <AlertCircle className="size-4 shrink-0" />
          <AlertDescription className="text-xs font-semibold">{error}</AlertDescription>
        </Alert>
      )}

      {feedback && (
        <div
          role={feedback.type === 'error' ? 'alert' : 'status'}
          className={`p-3.5 rounded-xl border text-xs font-semibold flex items-center justify-between gap-2 ${
            feedback.type === 'error'
              ? 'bg-red-50 dark:bg-red-950/45 border-red-200 dark:border-red-800/60 text-red-800 dark:text-red-200'
              : 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-200 dark:border-emerald-800/60 text-emerald-900 dark:text-emerald-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'error' ? (
              <AlertCircle className="size-4 text-red-600 dark:text-red-400 shrink-0" />
            ) : (
              <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setFeedback(null)}
            className="underline text-[11px] font-bold cursor-pointer"
          >
            Dismiss
          </Button>
        </div>
      )}

      {loading && !overview ? (
        <Card className="rounded-2xl border-border/90 py-0">
          <CardContent className="p-8 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
            <Loader2 className="size-4 animate-spin text-brand" />
            <span>Loading authoritative business day snapshot...</span>
          </CardContent>
        </Card>
      ) : overview ? (
        <>
          {/* Summary KPI Row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <Card className="rounded-2xl border-border/90 shadow-xs py-0">
              <CardContent className="p-4">
                <div className="text-[11px] font-bold text-muted-foreground uppercase tracking-wide">
                  Business Day Status
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="text-sm font-black text-foreground">
                    {formatBusinessDateLabel(overview.business_date)}
                  </span>
                  <Badge
                    variant={
                      businessDay?.status === 'OPEN'
                        ? 'success'
                        : businessDay?.status === 'CLOSED'
                          ? 'subtle'
                          : 'warning'
                    }
                    className={`text-[10px] font-black uppercase ${
                      businessDay?.status === 'CLOSED'
                        ? 'bg-zinc-900 dark:bg-zinc-700 text-white border-zinc-900 dark:border-zinc-600'
                        : businessDay?.status === 'OPEN'
                          ? 'bg-emerald-600 text-white border-emerald-700 dark:bg-emerald-600 dark:text-white'
                          : ''
                    }`}
                  >
                    {businessDay?.status || 'NOT OPENED'}
                  </Badge>
                </div>
                <div className="mt-1.5 text-[11px] text-muted-foreground">
                  Active Terminal Sessions:{' '}
                  <strong className="text-foreground">
                    {overview.financials.active_billing_sessions}
                  </strong>
                </div>
              </CardContent>
            </Card>

            <div className="bg-card p-4 rounded-xl border border-border">
              <div className="text-[11px] font-bold text-muted-foreground uppercase">
                Finalized Net Sales
              </div>
              <div className="mt-2 text-xl font-black text-foreground tabular-nums">
                {formatPaise(overview.financials.sales.net_sales_paise)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {overview.financials.sales.order_count} completed orders · GST{' '}
                {formatPaise(overview.financials.sales.tax_paise)}
              </div>
            </div>

            <div className="bg-card p-4 rounded-xl border border-border">
              <div className="text-[11px] font-bold text-muted-foreground uppercase">
                Payment Breakdown
              </div>
              <div className="mt-2 space-y-1 text-xs">
                <div className="flex justify-between">
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <Banknote className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" /> Cash
                  </span>
                  <span className="font-bold tabular-nums text-foreground">
                    {formatPaise(overview.financials.payments.cash_paise)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <QrCode className="w-3.5 h-3.5 text-blue-700 dark:text-blue-400" /> UPI
                  </span>
                  <span className="font-bold tabular-nums text-foreground">
                    {formatPaise(overview.financials.payments.upi_paise)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <CreditCard className="w-3.5 h-3.5 text-purple-700 dark:text-purple-400" /> Card
                  </span>
                  <span className="font-bold tabular-nums text-foreground">
                    {formatPaise(overview.financials.payments.card_paise)}
                  </span>
                </div>
              </div>
            </div>

            <div className="bg-card p-4 rounded-xl border border-border">
              <div className="text-[11px] font-bold text-muted-foreground uppercase">
                Cash Drawer Position
              </div>
              <div className="mt-2 text-lg font-black text-foreground tabular-nums">
                {formatPaise(overview.cash_position.expected_closing_cash_paise)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Status:{' '}
                <strong className="text-foreground">
                  {overview.cash_position.status}
                </strong>
                {overview.cash_position.counted_cash_paise != null && (
                  <>
                    {' '}
                    · Counted{' '}
                    {formatPaise(overview.cash_position.counted_cash_paise)}
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Open Business Day Section (when not yet opened) */}
          {!businessDay && (
            <div className="bg-card rounded-xl border border-border p-5 shadow-xs space-y-4">
              <div>
                <h4 className="text-sm font-black text-foreground">
                  Open Business Day ({overview.business_date})
                </h4>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Open this business day to track cash reconciliation and perform
                  authorized Daily Closure.
                </p>
              </div>
              {overview.has_open_day && overview.open_business_date && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-700/60 text-amber-900 dark:text-amber-200 text-xs font-semibold">
                  Business day {overview.open_business_date} is currently OPEN.
                  Close it before opening another business day.
                </div>
              )}
              <form
                onSubmit={handleOpenBusinessDay}
                className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end"
              >
                <div>
                  <label
                    htmlFor="opening-float-input"
                    className="block text-xs font-bold text-foreground mb-1"
                  >
                    Opening Cash Float (₹)
                  </label>
                  <input
                    id="opening-float-input"
                    type="text"
                    value={openingFloatInput}
                    onChange={(e) => setOpeningFloatInput(e.target.value)}
                    disabled={isOpeningDay || overview.has_open_day}
                    className="w-full h-9 px-3 rounded-lg border border-border bg-elevated text-foreground placeholder:text-muted-foreground text-xs font-semibold"
                    placeholder="0"
                  />
                </div>
                <div>
                  <label
                    htmlFor="opening-notes-input"
                    className="block text-xs font-bold text-foreground mb-1"
                  >
                    Opening Notes (optional)
                  </label>
                  <input
                    id="opening-notes-input"
                    type="text"
                    value={openingNotes}
                    onChange={(e) => setOpeningNotes(e.target.value)}
                    disabled={isOpeningDay || overview.has_open_day}
                    maxLength={500}
                    className="w-full h-9 px-3 rounded-lg border border-border bg-elevated text-foreground placeholder:text-muted-foreground text-xs"
                    placeholder="Counter opening float verified"
                  />
                </div>
                <button
                  type="submit"
                  disabled={isOpeningDay || overview.has_open_day}
                  className="h-9 px-4 rounded-lg bg-[#222222] dark:bg-primary hover:bg-[#333333] dark:hover:bg-primary-hover disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                >
                  {isOpeningDay ? 'Opening...' : 'Open Business Day'}
                </button>
              </form>
            </div>
          )}

          {/* OPEN Business Day: Cash Count + Authorized Daily Closure */}
          {businessDay?.status === 'OPEN' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* Cash Reconciliation */}
              <div className="bg-card rounded-xl border border-border p-5 shadow-xs space-y-4">
                <h4 className="text-sm font-black text-foreground">
                  1. Record Cash Drawer Count
                </h4>
                <p className="text-xs text-muted-foreground">
                  Expected Closing Cash:{' '}
                  <strong className="text-foreground">
                    {formatPaise(
                      overview.cash_position.expected_closing_cash_paise
                    )}
                  </strong>{' '}
                  (Float{' '}
                  {formatPaise(overview.cash_position.opening_float_paise)} +
                  Cash Sales{' '}
                  {formatPaise(overview.cash_position.cash_sales_paise)})
                </p>

                <form onSubmit={handleRecordCashCount} className="space-y-3">
                  <div>
                    <label
                      htmlFor="counted-cash-input"
                      className="block text-xs font-bold text-foreground mb-1"
                    >
                      Actual Counted Cash (₹)
                    </label>
                    <input
                      id="counted-cash-input"
                      type="text"
                      value={countedCashInput}
                      onChange={(e) => setCountedCashInput(e.target.value)}
                      disabled={isRecordingCash}
                      placeholder="e.g. 4500.00"
                      className="w-full h-9 px-3 rounded-lg border border-border bg-elevated text-foreground placeholder:text-muted-foreground text-xs font-semibold"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="recon-notes-input"
                      className="block text-xs font-bold text-foreground mb-1"
                    >
                      Reconciliation Notes (optional)
                    </label>
                    <input
                      id="recon-notes-input"
                      type="text"
                      value={reconNotes}
                      onChange={(e) => setReconNotes(e.target.value)}
                      disabled={isRecordingCash}
                      maxLength={500}
                      placeholder="Drawer counted by owner"
                      className="w-full h-9 px-3 rounded-lg border border-border bg-elevated text-foreground placeholder:text-muted-foreground text-xs"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={isRecordingCash || !countedCashInput.trim()}
                    className="h-9 px-4 rounded-lg bg-[#222222] dark:bg-elevated dark:border dark:border-border hover:bg-[#333333] dark:hover:bg-[#2F353C] disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                  >
                    {isRecordingCash ? 'Saving Count...' : 'Save Cash Count'}
                  </button>
                </form>
              </div>

              {/* Authorized Daily Closure (Stops Billing Atomically) */}
              <div className="bg-card rounded-xl border border-border p-5 shadow-xs space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-sm font-black text-foreground flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-brand" />
                    <span>2. Authorized Daily Closure</span>
                  </h4>
                  <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded bg-elevated border border-border text-brand">
                    Owner Only
                  </span>
                </div>

                {activeSessionNotice && (
                  <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/60 text-emerald-950 dark:text-emerald-200 text-xs">
                    <strong>Active Billing Notice:</strong>{' '}
                    {overview.financials.active_billing_sessions} active billing
                    session(s) will be stopped atomically with an audit event
                    when Daily Closure succeeds. If closure fails, billing stays
                    active.
                  </div>
                )}

                {hardBlockingItems.length > 0 && (
                  <div
                    role="alert"
                    className="p-3 rounded-lg bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/60 text-red-900 dark:text-red-200 text-xs space-y-1"
                  >
                    <div className="font-bold flex items-center gap-1.5">
                      <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                      <span>Blocking Integrity Issues (Must Resolve First)</span>
                    </div>
                    {hardBlockingItems.map((item) => (
                      <p key={item.code}>{item.message}</p>
                    ))}
                  </div>
                )}

                {acknowledgeItems.length > 0 && (
                  <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-700/60 text-amber-950 dark:text-amber-200 text-xs space-y-2">
                    <div className="font-bold flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" />
                      <span>Unresolved Items Requiring Acknowledgement</span>
                    </div>
                    <ul className="list-disc pl-4 space-y-1">
                      {acknowledgeItems.map((item) => (
                        <li key={item.code}>{item.message}</li>
                      ))}
                    </ul>
                    <label className="flex items-start gap-2 pt-1 cursor-pointer font-semibold">
                      <input
                        type="checkbox"
                        checked={acknowledgeUnresolved}
                        onChange={(e) =>
                          setAcknowledgeUnresolved(e.target.checked)
                        }
                        className="mt-0.5 accent-primary"
                      />
                      <span>
                        I acknowledge the unresolved financial item(s) above and
                        want to proceed with Daily Closure.
                      </span>
                    </label>
                  </div>
                )}

                <form
                  onSubmit={handleAuthorizeDailyClosure}
                  className="space-y-3"
                >
                  <div>
                    <label
                      htmlFor="closure-stop-reason"
                      className="block text-xs font-bold text-foreground mb-1"
                    >
                      Billing Stop Audit Reason
                    </label>
                    <input
                      id="closure-stop-reason"
                      type="text"
                      value={stopReason}
                      onChange={(e) => setStopReason(e.target.value)}
                      disabled={isClosingDay}
                      maxLength={300}
                      className="w-full h-9 px-3 rounded-lg border border-border bg-elevated text-foreground text-xs"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="closure-notes"
                      className="block text-xs font-bold text-foreground mb-1"
                    >
                      Closing Notes (optional)
                    </label>
                    <input
                      id="closure-notes"
                      type="text"
                      value={closingNotes}
                      onChange={(e) => setClosingNotes(e.target.value)}
                      disabled={isClosingDay}
                      maxLength={500}
                      placeholder="End-of-day register verified"
                      className="w-full h-9 px-3 rounded-lg border border-border bg-elevated text-foreground placeholder:text-muted-foreground text-xs"
                    />
                  </div>

                  <label className="flex items-start gap-2 text-xs font-semibold text-foreground bg-elevated p-2.5 rounded-lg border border-border cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmClosure}
                      onChange={(e) => setConfirmClosure(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      Authorize Daily Closure: atomically stop active billing
                      sessions, lock business day {businessDay.business_date},
                      and issue the immutable Z-Report.
                    </span>
                  </label>

                  <button
                    type="submit"
                    disabled={!canExecuteClosure}
                    className="w-full h-10 px-4 rounded-xl bg-primary hover:bg-primary-hover disabled:opacity-50 text-primary-foreground text-xs font-black tracking-wide inline-flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isClosingDay ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Closing Business Day...</span>
                      </>
                    ) : (
                      <>
                        <Lock className="w-4 h-4" />
                        <span>Authorize &amp; Close Business Day</span>
                      </>
                    )}
                  </button>
                </form>
              </div>
            </div>
          )}

          {/* Immutable Z-Reports for Selected Day */}
          <div className="bg-card rounded-xl border border-border p-5 shadow-xs space-y-3">
            <h4 className="text-sm font-black text-foreground">
              Immutable Z-Reports ({overview.business_date})
            </h4>
            {overview.z_reports.length === 0 ? (
              <p className="text-xs text-muted-foreground italic">
                No Z-report generated yet for {overview.business_date}. An
                Original Z-report is generated atomically upon Daily Closure.
              </p>
            ) : (
              <div className="divide-y divide-border">
                {overview.z_reports.map((zr) => (
                  <div
                    key={zr.id}
                    className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                  >
                    <div>
                      <span className="font-black text-foreground">
                        Version v{zr.version} · {zr.report_type}
                      </span>
                      <span className="block text-[11px] text-muted-foreground">
                        {zr.total_orders} orders · Cash{' '}
                        {formatPaise(zr.cash_collected_paise)} · UPI{' '}
                        {formatPaise(zr.upi_collected_paise)} · Card{' '}
                        {formatPaise(zr.card_collected_paise)}
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="font-black text-brand text-sm tabular-nums">
                        {formatPaise(zr.net_sales_paise)}
                      </span>
                      <span className="block text-[10px] font-bold uppercase text-muted-foreground">
                        {zr.status}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Recent Business Days History */}
          {recentDays.length > 0 && (
            <div className="bg-card rounded-xl border border-border p-5 shadow-xs space-y-3">
              <h4 className="text-sm font-black text-foreground">
                Recent Business Days
              </h4>
              <div className="divide-y divide-border/60">
                {recentDays.map((day) => (
                  <div
                    key={day.id || day.business_date}
                    className="py-2.5 flex items-center justify-between text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedDate(day.business_date)}
                      className="font-bold text-foreground hover:text-brand underline cursor-pointer"
                    >
                      {day.business_date}
                    </button>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-black uppercase ${
                        day.status === 'CLOSED'
                          ? 'bg-zinc-900 dark:bg-zinc-700 text-white'
                          : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200'
                      }`}
                    >
                      {day.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
