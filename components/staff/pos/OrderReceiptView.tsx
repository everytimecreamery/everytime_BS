'use client';

import React from 'react';
import { PosOrder } from '@/lib/pos/order';
import {
  formatPaise,
  calculateTaxComponentsPaise,
  formatTaxRatePercent,
  DEFAULT_TAX_CONFIG,
} from '@/lib/pos/calculations';
import { getOrderPaymentSummary } from '@/lib/pos/payments';
import {
  calculatePaymentDifference,
  classifyLocalOrderSyncStatus,
} from '@/lib/pos/orderHistory';
import { mapOrderToLifecycleState } from '@/lib/offline/stateMachine';
import {
  CheckCircle2,
  ArrowLeft,
  X,
  CreditCard,
  Banknote,
  QrCode,
  Calendar,
  Clock,
  Printer,
  AlertCircle,
} from 'lucide-react';
import { BrandLogo } from '@/components/shared/BrandLogo';
import { Button } from '@/components/ui/button';

interface OrderReceiptViewProps {
  order: PosOrder;
  onBack?: () => void;
  onClose?: () => void;
  onRetrySync?: () => Promise<void> | void;
  retryLabel?: string;
  retryBlockedReason?: string;
  isRetryingSync?: boolean;
}

function formatFullDateTime(isoString?: string | null): { dateStr: string; timeStr: string } {
  if (!isoString) return { dateStr: '--', timeStr: '--:--' };
  try {
    const d = new Date(isoString);
    const dateStr = d.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
    let hours = d.getHours();
    const minutes = d.getMinutes().toString().padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    const timeStr = `${hours}:${minutes} ${ampm}`;
    return { dateStr, timeStr };
  } catch {
    return { dateStr: '--', timeStr: '--:--' };
  }
}

export function OrderReceiptView({
  order,
  onBack,
  onClose,
  onRetrySync,
  retryLabel = 'Retry Sync',
  retryBlockedReason,
  isRetryingSync,
}: OrderReceiptViewProps) {
  const { dateStr, timeStr } = formatFullDateTime(order.completedAt || order.createdAt);
  const paymentDiff = calculatePaymentDifference(order);
  const hasPaymentDiscrepancy = paymentDiff.differencePaise !== 0;
  const effectiveSyncStatus = classifyLocalOrderSyncStatus(order);
  const effectiveLifecycleState = mapOrderToLifecycleState(order);
  const paymentSummary = getOrderPaymentSummary(order);

  // Invoice/receipt identification: only server-confirmed orders carry an official
  // invoice number (terminal-business-date sequence). Offline, pending-sync, pending
  // Owner review, rejected and legacy local orders stay explicitly unnumbered.
  const hasOfficialInvoice = effectiveSyncStatus === 'SYNCED';
  const invoiceNumberDisplay = hasOfficialInvoice ? order.token : 'Pending server confirmation';

  // Tax presentation: reuse the single authoritative tax figure and only split it
  // into CGST/SGST (adopt server-confirmed components when available).
  const taxRatePercent = order.taxConfig?.ratePercent ?? DEFAULT_TAX_CONFIG.ratePercent;
  const taxComponents = calculateTaxComponentsPaise(order.taxPreviewPaise ?? 0, taxRatePercent);
  const cgstPaise =
    typeof order.cgstPaise === 'number' && Number.isFinite(order.cgstPaise)
      ? order.cgstPaise
      : taxComponents.cgstPaise;
  const sgstPaise =
    typeof order.sgstPaise === 'number' && Number.isFinite(order.sgstPaise)
      ? order.sgstPaise
      : taxComponents.sgstPaise;
  const cgstLabel = `CGST (${formatTaxRatePercent(taxComponents.cgstRatePercent)}%)`;
  const sgstLabel = `SGST (${formatTaxRatePercent(taxComponents.sgstRatePercent)}%)`;

  const paymentIcon = paymentSummary.isSplit ? (
    <CreditCard className="w-3.5 h-3.5" />
  ) : (
    {
      CASH: <Banknote className="w-3.5 h-3.5" />,
      UPI: <QrCode className="w-3.5 h-3.5" />,
      CARD: <CreditCard className="w-3.5 h-3.5" />,
    }[paymentSummary.tenders[0]?.label || 'CASH']
  );

  return (
    <div
      aria-label={`Historical Receipt Order ${order.token}`}
      data-order-id={order.id}
      className="flex flex-col h-full bg-card rounded-2xl overflow-hidden select-none"
    >
      {/* 1. Header Bar with Back, Print, and Close */}
      <div className="px-4 sm:px-5 py-3 border-b border-border bg-elevated flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2.5">
          {onBack && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onBack}
              aria-label="Back to Order History"
              className="h-9 px-3 rounded-xl border-border bg-card hover:bg-elevated text-xs font-bold text-foreground flex items-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="size-3.5" />
              <span>Back to History</span>
            </Button>
          )}
          <span className="text-xs font-bold text-muted-foreground hidden sm:inline">
            Official Receipt Preview (Read-Only)
          </span>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => window.print()}
            aria-label="Print Receipt"
            data-print-hide="true"
            className="no-print h-9 px-3 rounded-xl border-border bg-card hover:bg-elevated text-xs font-bold text-foreground flex items-center gap-1.5 cursor-pointer"
          >
            <Printer className="size-3.5 text-brand" />
            <span className="hidden sm:inline">Print</span>
          </Button>
          {onClose && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={onClose}
              aria-label="Close Receipt View"
              className="size-9 rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
            >
              <X className="size-4" />
            </Button>
          )}
        </div>
      </div>

      {/* 2. Scrollable Receipt Paper Body */}
      <div
        data-receipt-paper="true"
        className="receipt-print-area flex-1 overflow-y-auto p-5 sm:p-7 max-w-xl mx-auto w-full space-y-5"
      >
        {/* Brand & Store Stamp */}
        <div className="text-center pb-4 border-b border-dashed border-border space-y-1">
          <div className="flex justify-center mb-1">
            <BrandLogo size="md" href="" />
          </div>
          <p className="text-[11px] font-semibold text-muted-foreground tracking-wider uppercase">
            Artisan Handcrafted Gelato & Desserts
          </p>
          <div className="pt-2 flex flex-col items-center justify-center gap-2">
            {effectiveSyncStatus === 'SYNCED' ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/45 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800/70 text-xs font-black tracking-wide uppercase">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>ORDER CONFIRMED & PAID</span>
              </span>
            ) : effectiveSyncStatus === 'LEGACY_LOCAL_ONLY' ? (
              <div className="flex flex-col items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-100 dark:bg-slate-800/80 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs font-black tracking-wide uppercase">
                  <Clock className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" />
                  <span>LEGACY LOCAL RECORD (PRE-CLOUD — READ ONLY)</span>
                </span>
                <p className="text-[11px] text-slate-700 dark:text-slate-300 font-medium max-w-md">
                  This pre-cloud local record predates Supabase synchronization, cannot be pushed to the database, and is excluded from finalized sales reporting.
                </p>
              </div>
            ) : effectiveSyncStatus === 'PENDING_OWNER_REVIEW' ? (
              <div className="flex flex-col items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700/70 text-xs font-black tracking-wide uppercase">
                  <Clock className="w-3.5 h-3.5 text-amber-700 dark:text-amber-300" />
                  <span>DELAYED SYNC — AWAITING OWNER REVIEW</span>
                </span>
                <p className="text-[11px] text-amber-900 dark:text-amber-200 font-medium max-w-md">
                  {order.syncError ||
                    'Original billing session was already stopped when this order synchronized. Requires explicit Owner approval before finalizing.'}
                </p>
              </div>
            ) : effectiveSyncStatus === 'REJECTED' ? (
              <div className="flex flex-col items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-100 dark:bg-red-950/60 text-red-900 dark:text-red-200 border border-red-300 dark:border-red-800/70 text-xs font-black tracking-wide uppercase">
                  <AlertCircle className="w-3.5 h-3.5 text-red-700 dark:text-red-300" />
                  <span>DELAYED ORDER REJECTED BY OWNER</span>
                </span>
                <p className="text-[11px] text-red-800 dark:text-red-200 font-semibold max-w-md">
                  {order.rejectionReason
                    ? `Rejection reason: ${order.rejectionReason}`
                    : order.syncError || 'Excluded from finalized sales.'}
                </p>
              </div>
            ) : effectiveSyncStatus === 'PENDING_SYNC' ? (
              <div className="flex flex-col items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-50 dark:bg-amber-950/45 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-700/70 text-xs font-black tracking-wide uppercase">
                  <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span>
                    {order.lifecycleState === 'SYNCING'
                      ? 'SYNCHRONIZATION IN PROGRESS'
                      : 'SAVED LOCALLY — WAITING FOR SYNC'}
                  </span>
                </span>
                <p className="text-[11px] text-amber-900 dark:text-amber-200 font-medium max-w-md">
                  {paymentSummary.hasCash && !paymentSummary.isSplit
                    ? 'Staff-reported cash collection — unconfirmed until synchronized with server.'
                    : 'Payment is locally recorded and unconfirmed until verified by server synchronization.'}
                </p>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-50 dark:bg-red-950/45 text-red-800 dark:text-red-200 border border-red-200 dark:border-red-800/70 text-xs font-black tracking-wide uppercase">
                  <AlertCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400" />
                  <span>
                    {effectiveLifecycleState === 'MANUAL_REVIEW'
                      ? 'LOCAL RECEIPT — REQUIRES MANUAL ATTENTION'
                      : 'LOCAL RECEIPT — NOT YET CONFIRMED IN DATABASE'}
                  </span>
                </span>
                <p className="text-[11px] text-muted-foreground font-medium max-w-md">
                  {paymentSummary.hasCash && !paymentSummary.isSplit
                    ? 'Staff-reported cash collection — not yet confirmed on server.'
                    : 'Payment not yet server-confirmed.'}
                </p>
                {order.syncError && (
                  <p className="text-[11px] text-red-700 dark:text-red-300 font-medium">{order.syncError}</p>
                )}
                {retryBlockedReason && (
                  <p
                    role="note"
                    className="text-[11px] text-amber-700 dark:text-amber-300 font-semibold"
                  >
                    {retryBlockedReason}
                  </p>
                )}
                {onRetrySync && (
                  <button
                    type="button"
                    disabled={isRetryingSync}
                    onClick={() => void onRetrySync()}
                    data-print-hide="true"
                    className="no-print px-3 py-1 rounded-lg bg-primary text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {isRetryingSync ? 'Syncing...' : retryLabel}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Invoice Number, Token, Date, Time & Payment Method Metadata */}
        <div className="grid grid-cols-2 gap-3 p-3.5 bg-elevated rounded-xl border border-border text-xs">
          <div>
            <span className="text-[10.5px] uppercase font-bold text-muted-foreground block">
              Invoice No.
            </span>
            <span
              data-testid="receipt-invoice-number"
              className={`font-black text-foreground tracking-tight ${hasOfficialInvoice ? 'text-xl' : 'text-sm'}`}
            >
              {invoiceNumberDisplay}
            </span>
            {!hasOfficialInvoice && (
              <span className="hidden print:block text-[10px] text-muted-foreground mt-0.5">
                No official invoice number is assigned until the server confirms this order.
              </span>
            )}
          </div>
          <div className="text-right">
            <span className="text-[10.5px] uppercase font-bold text-muted-foreground block">Payment Method</span>
            <span className="inline-flex items-center gap-1 font-extrabold text-brand uppercase mt-1">
              {paymentIcon}
              <span>{paymentSummary.label}</span>
            </span>
          </div>

          <div className="pt-2 border-t border-border flex items-center gap-1 text-muted-foreground">
            <Calendar className="w-3 h-3 text-brand" />
            <span className="font-semibold text-foreground">{dateStr}</span>
          </div>
          <div className="pt-2 border-t border-border text-right flex items-center justify-end gap-1 text-muted-foreground">
            <Clock className="w-3 h-3 text-brand" />
            <span className="font-semibold text-foreground tabular-nums">{timeStr}</span>
          </div>

          <div className="col-span-2 pt-2 border-t border-border grid grid-cols-2 gap-2 text-[11px]">
            <div>
              <span className="text-[10px] uppercase font-bold text-muted-foreground block">Order Token</span>
              <span className="font-bold text-foreground">{order.token}</span>
            </div>
            <div className="text-right min-w-0">
              <span className="text-[10px] uppercase font-bold text-muted-foreground block">
                Transaction ID
              </span>
              <span className="font-mono text-[10px] font-semibold text-foreground break-all">
                {order.id}
              </span>
            </div>
            {order.businessDate && (
              <div className="col-span-2 text-[11px] text-muted-foreground">
                Business Date: <span className="font-semibold text-foreground">{order.businessDate}</span>
              </div>
            )}
          </div>
        </div>

        {/* Items Breakdown */}
        <div>
          <div className="flex justify-between items-center mb-2 px-1">
            <span className="text-xs font-extrabold text-foreground uppercase tracking-wider">
              Items Ordered ({order.totalQuantity})
            </span>
            <span className="text-[11px] font-bold text-muted-foreground">Price</span>
          </div>

          <div className="divide-y divide-border/70 border border-border rounded-xl overflow-hidden bg-card">
            {order.items.map((item) => (
              <div key={item.lineId} className="p-3 flex items-start justify-between gap-3 text-xs">
                <div className="flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold text-foreground">{item.productName}</span>
                    {item.variantLabel && (
                      <span className="text-[9.5px] font-bold px-1.5 py-0.2 rounded bg-elevated text-brand border border-border">
                        {item.variantLabel}
                      </span>
                    )}
                    {item.addOnLabel && (
                      <span className="text-[9.5px] font-semibold px-1.5 py-0.2 rounded bg-amber-50 dark:bg-amber-950/45 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-700/70">
                        + {item.addOnLabel}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5">
                    {item.quantity} × {formatPaise(item.unitPricePaise)}
                  </div>
                </div>

                <span className="font-extrabold text-foreground tabular-nums pt-0.5">
                  {formatPaise(item.lineTotalPaise)}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Financial Summary */}
        <div className="p-4 bg-elevated rounded-xl border border-border space-y-2 text-xs">
          <div className="flex justify-between text-muted-foreground">
            <span>Subtotal</span>
            <span className="font-bold text-foreground tabular-nums">{formatPaise(order.subtotalPaise)}</span>
          </div>

          {order.discountPaise > 0 && (
            <div className="flex justify-between text-brand">
              <span>Discount ({order.discount.percent}%)</span>
              <span className="font-bold tabular-nums">-{formatPaise(order.discountPaise)}</span>
            </div>
          )}

          <div className="flex justify-between text-muted-foreground">
            <span>{cgstLabel}</span>
            <span className="font-bold text-foreground tabular-nums">{formatPaise(cgstPaise)}</span>
          </div>
          <div className="flex justify-between text-muted-foreground">
            <span>{sgstLabel}</span>
            <span className="font-bold text-foreground tabular-nums">{formatPaise(sgstPaise)}</span>
          </div>

          <div className="pt-2 border-t border-border flex justify-between items-baseline">
            <span className="text-sm font-black text-foreground">
              {effectiveSyncStatus === 'SYNCED' ? 'Total Paid' : 'Recorded Total (Unconfirmed)'}
            </span>
            <span className="text-2xl font-black text-brand tabular-nums">
              {formatPaise(order.totalPaise)}
            </span>
          </div>

          {/* Individual Tender Breakdown (Split Payments & UPI UTRs) */}
          {(paymentSummary.isSplit || paymentSummary.primaryUpiUtr) && (
            <div className="pt-2 mt-2 border-t border-dashed border-border text-[11.5px] space-y-1 text-muted-foreground">
              {paymentSummary.isSplit && (
                <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground block">
                  Payment Breakdown
                </span>
              )}
              {paymentSummary.isSplit ? (
                paymentSummary.tenders.map((tender, idx) => (
                  <div key={`${tender.method}-${idx}`} className="flex justify-between gap-2">
                    <span className="min-w-0 truncate">
                      <span className="font-semibold text-foreground">{tender.label}</span>
                      {tender.upiUtr ? (
                        <span className="ml-1.5 font-mono text-[10.5px] text-muted-foreground">
                          (UTR: {tender.upiUtr})
                        </span>
                      ) : null}
                    </span>
                    <span className="font-bold text-foreground tabular-nums shrink-0">
                      {formatPaise(tender.amountPaise)}
                    </span>
                  </div>
                ))
              ) : (
                paymentSummary.primaryUpiUtr && (
                  <div className="flex justify-between gap-2">
                    <span>UPI UTR</span>
                    <span className="font-mono font-bold text-foreground break-all">
                      {paymentSummary.primaryUpiUtr}
                    </span>
                  </div>
                )
              )}
            </div>
          )}

          {/* Cash Payment Tendered / Change Returned (When Cash is used standalone or in split) */}
          {paymentSummary.hasCash && (
            <div className="pt-2 mt-2 border-t border-dashed border-border text-[11.5px] space-y-1 text-muted-foreground">
              <div className="flex justify-between">
                <span>Cash Tendered</span>
                <span className="font-bold text-foreground tabular-nums">
                  {order.tenderedPaise !== undefined && order.tenderedPaise > 0
                    ? formatPaise(order.tenderedPaise)
                    : formatPaise(paymentSummary.cashAllocatedPaise || order.totalPaise)}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Change Returned</span>
                <span className="font-extrabold text-emerald-700 dark:text-emerald-300 tabular-nums">
                  {order.changePaise ? formatPaise(order.changePaise) : '₹0.00'}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Payment Discrepancy Reporting Banner (No Refunds Workflow) */}
        {hasPaymentDiscrepancy && (
          <div
            aria-label="Payment Discrepancy Notice"
            className="p-3.5 rounded-xl border border-amber-200 dark:border-amber-700/70 bg-amber-50 dark:bg-amber-950/45 text-xs space-y-2"
          >
            <div className="flex items-center gap-1.5 font-bold text-amber-950 dark:text-amber-100">
              <AlertCircle className="w-4 h-4 text-amber-700 dark:text-amber-300 shrink-0" />
              <span>Payment Discrepancy Notice</span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-[11.5px]">
              <div>
                <span className="text-muted-foreground block">Recorded Payment Amount:</span>
                <span className="font-bold text-foreground tabular-nums">
                  {formatPaise(paymentDiff.originalTotalPaise)}
                </span>
              </div>
              <div className="text-right">
                <span className="text-muted-foreground block">Authoritative Order Total:</span>
                <span className="font-bold text-foreground tabular-nums">
                  {formatPaise(paymentDiff.currentTotalPaise)}
                </span>
              </div>
            </div>
            <div className="pt-2 border-t border-amber-200 dark:border-amber-700/70 flex items-center justify-between text-xs font-black">
              <span>Discrepancy:</span>
              <span
                className={
                  paymentDiff.differencePaise > 0
                    ? 'text-brand'
                    : 'text-amber-900 dark:text-amber-200'
                }
              >
                {paymentDiff.differencePaise > 0
                  ? `+${formatPaise(paymentDiff.differencePaise)} (Underpaid Discrepancy)`
                  : `-${formatPaise(Math.abs(paymentDiff.differencePaise))} (Overpayment Discrepancy)`}
              </span>
            </div>
            <p className="text-[10px] text-amber-900 dark:text-amber-200 italic pt-0.5">
              Completed orders are immutable and no refunds are permitted. Original payment method ({paymentSummary.label}) and transaction record remain preserved.
            </p>
          </div>
        )}

        {/* Read-Only & Compliance Notice */}
        <div className="text-center text-[10.5px] text-muted-foreground italic pb-2 space-y-1">
          <p>Sales receipt — not a statutory GST tax invoice.</p>
          <p>Historical records are permanently locked and immutable. No refunds are permitted.</p>
        </div>
      </div>
    </div>
  );
}

