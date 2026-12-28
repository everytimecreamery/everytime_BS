'use client';

import React, { useState, useEffect } from 'react';
import { PosOrder, PaymentMethod } from '@/lib/pos/order';
import {
  formatPaise,
  formatPaiseToRupeeInput,
  validateCashTenderInput,
  parseRupeeAmountInputToPaise,
  calculateTaxComponentsPaise,
  formatTaxRatePercent,
  DEFAULT_TAX_CONFIG,
} from '@/lib/pos/calculations';
import type {
  CartCatalogReconciliation,
  FormattedCheckoutError,
} from '@/lib/pos/checkout';
import type { ConnectivityState } from '@/lib/offline/connectivity';
import type { SplitPaymentTenderInput } from '@/app/actions/orders';
import {
  normalizeUpiUtr,
  normalizeAndValidatePayments,
} from '@/lib/pos/payments';
import {
  CreditCard,
  Banknote,
  QrCode,
  CheckCircle2,
  AlertCircle,
  Loader2,
  RefreshCw,
  WifiOff,
  Split,
  X,
} from 'lucide-react';

export interface PaymentConfirmationDetails {
  payments?: SplitPaymentTenderInput[];
  upiUtr?: string | null;
}

interface PaymentPreviewDialogProps {
  isOpen: boolean;
  order: PosOrder;
  onClose: () => void;
  onConfirmPayment: (
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number,
    paymentDetails?: PaymentConfirmationDetails
  ) => void | Promise<void>;
  isSubmitting?: boolean;
  checkoutError?: FormattedCheckoutError | null;
  catalogReconciliation?: CartCatalogReconciliation | null;
  onAcceptPriceChanges?: () => void;
  onRemoveUnavailableItems?: () => void;
  onQueueOffline?: (
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number,
    paymentDetails?: PaymentConfirmationDetails
  ) => void;
  onPaymentDetailsChanged?: () => void;
  connectivityStatus?: ConnectivityState;
}

function PaymentPreviewModal({
  order,
  onClose,
  onConfirmPayment,
  isSubmitting = false,
  checkoutError = null,
  catalogReconciliation = null,
  onAcceptPriceChanges,
  onRemoveUnavailableItems,
  onQueueOffline,
  onPaymentDetailsChanged,
  connectivityStatus = 'ONLINE',
}: Omit<PaymentPreviewDialogProps, 'isOpen'>) {
  const [selectedMethod, setSelectedMethod] = useState<PaymentMethod>(() =>
    order.paymentMethod ? order.paymentMethod : 'CASH'
  );
  const [tenderedInput, setTenderedInput] = useState<string>(() =>
    formatPaiseToRupeeInput(order.totalPaise)
  );
  const [upiUtrInput, setUpiUtrInput] = useState<string>(() => order.upiUtr || '');
  const [isSplitMode, setIsSplitMode] = useState<boolean>(false);
  const [splitPrimaryMethod, setSplitPrimaryMethod] = useState<PaymentMethod>('CASH');
  const [splitSecondaryMethod, setSplitSecondaryMethod] = useState<PaymentMethod>('UPI');
  const [splitPrimaryInput, setSplitPrimaryInput] = useState<string>(() =>
    formatPaiseToRupeeInput(Math.floor(order.totalPaise / 2))
  );
  const [splitUpiUtrInput, setSplitUpiUtrInput] = useState<string>('');
  const [splitCashTenderOverride, setSplitCashTenderOverride] = useState<string | null>(null);

  // Sync tendered input when order total is explicitly updated (e.g. cashier accepts price update)
  useEffect(() => {
    setTenderedInput(formatPaiseToRupeeInput(order.totalPaise));
    setSplitPrimaryInput(formatPaiseToRupeeInput(Math.floor(order.totalPaise / 2)));
    setSplitCashTenderOverride(null);
  }, [order.totalPaise]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, isSubmitting]);

  const totalPaise = order.totalPaise;
  const hasInvalidDiscountOrZeroTotal =
    totalPaise <= 0 || (order.discount?.percent ?? 0) >= 100;
  const cashValidation = validateCashTenderInput(tenderedInput, totalPaise);

  const singleUpiUtrValidation =
    !isSplitMode && selectedMethod === 'UPI'
      ? normalizeUpiUtr(upiUtrInput)
      : { valid: true as const, value: null };

  const splitPrimaryParse = parseRupeeAmountInputToPaise(splitPrimaryInput);
  const splitPrimaryPaise = splitPrimaryParse.isValid ? splitPrimaryParse.paise : null;
  const splitSecondaryPaise =
    splitPrimaryPaise !== null ? totalPaise - splitPrimaryPaise : null;
  const taxRatePercent = order.taxConfig?.ratePercent ?? DEFAULT_TAX_CONFIG.ratePercent;
  const taxComponents = calculateTaxComponentsPaise(order.taxPreviewPaise ?? 0, taxRatePercent);
  const cgstLabel = `CGST (${formatTaxRatePercent(taxComponents.cgstRatePercent)}%)`;
  const sgstLabel = `SGST (${formatTaxRatePercent(taxComponents.sgstRatePercent)}%)`;
  const splitHasUpi =
    isSplitMode && (splitPrimaryMethod === 'UPI' || splitSecondaryMethod === 'UPI');

  let splitValidationError: string | null = null;
  let builtSplitPayments: SplitPaymentTenderInput[] | null = null;

  if (isSplitMode) {
    if (splitPrimaryMethod === splitSecondaryMethod) {
      splitValidationError = 'Select two different payment methods for split payment.';
    } else if (splitPrimaryPaise === null || splitPrimaryPaise <= 0) {
      splitValidationError =
        splitPrimaryParse.error || 'First split amount must be greater than ₹0.';
    } else if (splitSecondaryPaise === null || splitSecondaryPaise <= 0) {
      splitValidationError = 'Second split amount must be greater than ₹0.';
    } else {
      const candidateSplit: SplitPaymentTenderInput[] = [
        {
          method: splitPrimaryMethod,
          amountPaise: splitPrimaryPaise,
          upiUtr: splitPrimaryMethod === 'UPI' ? splitUpiUtrInput || null : null,
        },
        {
          method: splitSecondaryMethod,
          amountPaise: splitSecondaryPaise,
          upiUtr: splitSecondaryMethod === 'UPI' ? splitUpiUtrInput || null : null,
        },
      ];
      const check = normalizeAndValidatePayments(candidateSplit, undefined, totalPaise);
      if (!check.valid) {
        splitValidationError = check.error || 'Invalid split payment configuration.';
      } else {
        builtSplitPayments = check.payments.map((p) => ({
          method: p.method.toUpperCase() as PaymentMethod,
          amountPaise: p.amount_paise,
          upiUtr: p.upi_utr,
        }));
      }
    }
  }

  const splitCashLegPaise =
    isSplitMode && builtSplitPayments
      ? builtSplitPayments
        .filter((p) => String(p.method).toUpperCase() === 'CASH')
        .reduce((sum, p) => sum + p.amountPaise, 0)
      : 0;
  const effectiveSplitCashInput =
    splitCashTenderOverride ?? formatPaiseToRupeeInput(splitCashLegPaise);
  const splitCashValidation = validateCashTenderInput(
    effectiveSplitCashInput,
    splitCashLegPaise
  );
  const isCashInvalid =
    (!isSplitMode && selectedMethod === 'CASH' && !cashValidation.isValid) ||
    (isSplitMode && splitCashLegPaise > 0 && !splitCashValidation.isValid);
  const isUtrInvalid = !isSplitMode && selectedMethod === 'UPI' && !singleUpiUtrValidation.valid;
  const isSplitInvalid = isSplitMode && Boolean(splitValidationError || !builtSplitPayments);
  const hasBlockingCatalogDiff = Boolean(catalogReconciliation?.hasBlockingIssues);
  const isBlockedByStoppedBilling = Boolean(checkoutError?.isBillingStopped);
  const isQueueOfflineDisabled =
    isSubmitting ||
    hasInvalidDiscountOrZeroTotal ||
    isCashInvalid ||
    isUtrInvalid ||
    isSplitInvalid;
  const isConfirmDisabled =
    isQueueOfflineDisabled ||
    hasBlockingCatalogDiff ||
    isBlockedByStoppedBilling;
  const changePaise = cashValidation.changePaise;
  const isNetworkRetryable = checkoutError?.kind === 'network';
  const isProactiveOffline = connectivityStatus !== 'ONLINE';

  const handleMethodSelect = (nextMethod: PaymentMethod) => {
    setSelectedMethod(nextMethod);
    onPaymentDetailsChanged?.();
  };

  const handleToggleSplitMode = () => {
    setIsSplitMode((prev) => !prev);
    setSplitCashTenderOverride(null);
    onPaymentDetailsChanged?.();
  };

  const handleConfirm = () => {
    if (isConfirmDisabled) {
      return;
    }
    if (isSplitMode && builtSplitPayments) {
      const hasSplitCash = splitCashLegPaise > 0;
      if (
        hasSplitCash &&
        (!splitCashValidation.isValid || splitCashValidation.tenderedPaise === null)
      ) {
        return;
      }
      void onConfirmPayment(
        splitPrimaryMethod,
        hasSplitCash ? splitCashValidation.tenderedPaise! : undefined,
        hasSplitCash ? splitCashValidation.changePaise : undefined,
        { payments: builtSplitPayments }
      );
      return;
    }
    if (selectedMethod === 'CASH') {
      if (!cashValidation.isValid || cashValidation.tenderedPaise === null) {
        return;
      }
      void onConfirmPayment('CASH', cashValidation.tenderedPaise, cashValidation.changePaise);
    } else if (selectedMethod === 'UPI') {
      const normalizedUtr = singleUpiUtrValidation.valid ? singleUpiUtrValidation.value : null;
      if (normalizedUtr) {
        void onConfirmPayment('UPI', undefined, undefined, { upiUtr: normalizedUtr });
      } else {
        void onConfirmPayment('UPI');
      }
    } else {
      void onConfirmPayment(selectedMethod);
    }
  };

  const handleQueueOfflineClick = () => {
    if (!onQueueOffline || isQueueOfflineDisabled) {
      return;
    }
    if (isSplitMode && builtSplitPayments) {
      const hasSplitCash = splitCashLegPaise > 0;
      if (
        hasSplitCash &&
        (!splitCashValidation.isValid || splitCashValidation.tenderedPaise === null)
      ) {
        return;
      }
      onQueueOffline(
        splitPrimaryMethod,
        hasSplitCash ? splitCashValidation.tenderedPaise! : undefined,
        hasSplitCash ? splitCashValidation.changePaise : undefined,
        { payments: builtSplitPayments }
      );
      return;
    }
    if (selectedMethod === 'CASH') {
      if (!cashValidation.isValid || cashValidation.tenderedPaise === null) {
        return;
      }
      onQueueOffline('CASH', cashValidation.tenderedPaise, cashValidation.changePaise);
    } else if (selectedMethod === 'UPI') {
      const normalizedUtr = singleUpiUtrValidation.valid ? singleUpiUtrValidation.value : null;
      if (normalizedUtr) {
        onQueueOffline('UPI', undefined, undefined, { upiUtr: normalizedUtr });
      } else {
        onQueueOffline('UPI');
      }
    } else {
      onQueueOffline(selectedMethod);
    }
  };

  const quickAmounts = [
    {
      label: 'Exact',
      inputValue: formatPaiseToRupeeInput(totalPaise),
      paise: totalPaise,
    },
    { label: '₹200', inputValue: '200', paise: 20000 },
    { label: '₹500', inputValue: '500', paise: 50000 },
    { label: '₹1000', inputValue: '1000', paise: 100000 },
    { label: '₹2000', inputValue: '2000', paise: 200000 },
  ].filter((btn) => btn.label === 'Exact' || btn.paise >= totalPaise);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="payment-dialog-title"
      aria-busy={isSubmitting}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-2xs animate-in fade-in duration-150 overflow-y-auto"
    >
      <div className="bg-card rounded-2xl border border-border w-full max-w-lg shadow-2xl overflow-hidden p-5 sm:p-6 animate-in zoom-in-95 duration-150 my-6 text-left">
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-border/70">
          <div>
            <div className="flex items-center gap-2">
              <h3 id="payment-dialog-title" className="text-base sm:text-lg font-bold text-foreground">
                Payment Preview — Order {order.token}
              </h3>
              <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700/70">
                Order Payment
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              Review order items and select payment method
            </p>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close Payment Dialog"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-elevated cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Prototype Disclaimer */}
        <div className="mt-3 mb-3.5 flex items-center gap-2 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-700/70 text-xs text-amber-900 dark:text-amber-200">
          <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
          <span>
            <strong>Prototype Simulation:</strong> No actual payment gateway or real card terminal is connected.
          </span>
        </div>

        {/* Pre-payment Catalog Reconciliation Alert (Price Changes / Sold-Out Items) */}
        {catalogReconciliation?.hasBlockingIssues && (
          <div
            role="alert"
            aria-label="Catalog Price or Availability Change"
            className="mb-3.5 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/45 border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-xs space-y-2"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" />
              <div className="space-y-1 flex-1">
                <p className="font-extrabold">
                  {catalogReconciliation.hasUnresolvedItems && catalogReconciliation.hasPriceChanges
                    ? 'Menu Prices & Availability Changed — Checkout Paused'
                    : catalogReconciliation.hasUnresolvedItems
                      ? 'Unavailable Item Detected — Checkout Paused'
                      : 'Menu Price Changed — Checkout Paused'}
                </p>
                <p className="text-[11px] text-amber-900 dark:text-amber-200">
                  Authoritative menu details changed before payment confirmation. Review the difference below before collecting payment.
                </p>
              </div>
            </div>

            {catalogReconciliation.unresolvedItems.length > 0 && (
              <div className="bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 rounded-lg p-2 space-y-1 text-[11px] text-red-900 dark:text-red-200">
                {catalogReconciliation.unresolvedItems.map((issue) => (
                  <p key={issue.item.lineId} className="font-semibold">
                    • {issue.reason}
                  </p>
                ))}
              </div>
            )}

            {catalogReconciliation.priceChanges.length > 0 && (
              <div className="bg-card border border-amber-200 dark:border-amber-700/70 rounded-lg p-2 space-y-1 text-[11px]">
                {catalogReconciliation.priceChanges.map((change) => (
                  <div key={change.lineId} className="flex justify-between items-center gap-2">
                    <span className="font-semibold text-foreground">
                      {change.quantity}x {change.productName}
                      {change.variantLabel ? ` (${change.variantLabel})` : ''}
                    </span>
                    <span className="tabular-nums font-bold text-brand">
                      {formatPaise(change.previousUnitPricePaise)} → {formatPaise(change.currentUnitPricePaise)}
                    </span>
                  </div>
                ))}
                {!catalogReconciliation.hasUnresolvedItems && (
                  <div className="pt-1.5 mt-1 border-t border-amber-200 dark:border-amber-700/70 flex justify-between items-center font-extrabold text-foreground">
                    <span>Updated Payable Total:</span>
                    <span className="tabular-nums text-brand">
                      {formatPaise(catalogReconciliation.previousTotalPaise)} →{' '}
                      {formatPaise(catalogReconciliation.updatedTotalPaise)}
                    </span>
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {catalogReconciliation.hasPriceChanges &&
                !catalogReconciliation.hasUnresolvedItems &&
                onAcceptPriceChanges && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={onAcceptPriceChanges}
                    className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-hover text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                  >
                    Accept Updated Prices ({formatPaise(catalogReconciliation.updatedTotalPaise)})
                  </button>
                )}
              {catalogReconciliation.hasUnresolvedItems && onRemoveUnavailableItems && (
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={onRemoveUnavailableItems}
                  className="px-3 py-1.5 rounded-lg bg-red-700 hover:bg-red-800 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                >
                  Remove Unavailable Items
                </button>
              )}
              <button
                type="button"
                disabled={isSubmitting}
                onClick={onClose}
                className="px-3 py-1.5 rounded-lg bg-card border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 hover:bg-amber-100 dark:hover:bg-amber-950/75 text-[11px] font-bold cursor-pointer disabled:opacity-50"
              >
                Back to Cart
              </button>
            </div>
          </div>
        )}

        {/* Proactive Offline / Backend Unavailable Notice */}
        {isProactiveOffline && !checkoutError && !hasBlockingCatalogDiff && (
          <div
            role="status"
            aria-label="Offline Mode Checkout Notice"
            className="mb-3.5 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/45 border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-xs space-y-1.5"
          >
            <div className="flex items-start gap-2">
              <WifiOff className="w-4 h-4 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" />
              <div className="space-y-0.5 flex-1">
                <p className="font-extrabold">
                  {connectivityStatus === 'OFFLINE'
                    ? 'Offline Mode — Saving Locally'
                    : 'Backend Unavailable — Saving Locally'}
                </p>
                <p className="text-[11px] leading-relaxed">
                  Order will be stored durably in local IndexedDB and queued for synchronization when connectivity returns.
                  {selectedMethod === 'CASH' && !isSplitMode
                    ? ' Cash collection is recorded as staff-reported (unconfirmed until synced).'
                    : ' UPI/Card payments remain unconfirmed until verified and synchronized with the server.'}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Server Rejection / Auth / Network Error Banner */}
        {checkoutError && !hasBlockingCatalogDiff && (
          <div
            role="alert"
            aria-label="Checkout Error"
            className={`mb-3.5 p-3 rounded-xl border text-xs space-y-2 ${checkoutError.kind === 'network'
              ? 'bg-amber-50 dark:bg-amber-950/45 border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100'
              : 'bg-red-50 dark:bg-red-950/45 border-red-200 dark:border-red-800/70 text-red-900 dark:text-red-200'
              }`}
          >
            <div className="flex items-start gap-2">
              {checkoutError.kind === 'network' ? (
                <WifiOff className="w-4 h-4 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
              )}
              <div className="space-y-0.5 flex-1">
                <p className="font-extrabold">{checkoutError.title}</p>
                <p className="text-[11px] leading-relaxed">{checkoutError.message}</p>
                {checkoutError.kind === 'auth_expired' && (
                  <a
                    href="/owner/login?redirect=/staff&error=session_expired"
                    className="inline-block mt-1 underline font-bold text-red-800 dark:text-red-200"
                  >
                    Sign In Again
                  </a>
                )}
              </div>
            </div>

            {isNetworkRetryable && onQueueOffline && (
              <div className="pt-1 flex flex-wrap items-center gap-2 border-t border-amber-200 dark:border-amber-700/70">
                <button
                  type="button"
                  disabled={isQueueOfflineDisabled}
                  onClick={handleQueueOfflineClick}
                  className="px-3 py-1.5 rounded-lg bg-card border border-amber-400 dark:border-amber-700/80 hover:bg-amber-100 dark:hover:bg-amber-950/75 text-amber-950 dark:text-amber-100 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                >
                  Queue Offline &amp; Continue
                </button>
                <span className="text-[10.5px] text-amber-800 dark:text-amber-300">
                  Saves locally as unconfirmed until internet returns.
                </span>
              </div>
            )}
          </div>
        )}

        {/* Order Items Preview */}
        <div className="mb-3.5 bg-elevated rounded-xl border border-border p-3 max-h-36 overflow-y-auto space-y-1.5">
          <span className="text-[10.5px] font-bold uppercase tracking-wider text-muted-foreground block mb-1">
            Order Items ({order.totalQuantity} {order.totalQuantity === 1 ? 'item' : 'items'})
          </span>
          {order.items.map((item) => (
            <div key={item.lineId} className="flex justify-between items-center text-xs">
              <span className="text-foreground">
                <strong className="font-bold">{item.quantity}x</strong> {item.productName}
                {item.variantLabel ? ` · ${item.variantLabel}` : ''}
                {item.addOnLabel ? ` (+${item.addOnLabel})` : ''}
              </span>
              <span className="font-bold tabular-nums text-foreground">
                {formatPaise(item.lineTotalPaise)}
              </span>
            </div>
          ))}
        </div>

        {/* Pricing Summary Breakdown */}
        <div className="space-y-1.5 text-xs text-muted-foreground mb-3.5 pb-2.5 border-b border-border/70">
          <div className="flex justify-between">
            <span>Subtotal</span>
            <span className="font-semibold text-foreground tabular-nums">
              {formatPaise(order.subtotalPaise)}
            </span>
          </div>
          {order.discountPaise > 0 && (
            <div className="flex justify-between text-brand">
              <span>Discount ({order.discount.percent}%)</span>
              <span className="font-semibold tabular-nums">
                -{formatPaise(order.discountPaise)}
              </span>
            </div>
          )}
          <div className="flex justify-between">
            <span>{cgstLabel}</span>
            <span className="font-semibold text-foreground tabular-nums">
              {formatPaise(taxComponents.cgstPaise)}
            </span>
          </div>
          <div className="flex justify-between">
            <span>{sgstLabel}</span>
            <span className="font-semibold text-foreground tabular-nums">
              {formatPaise(taxComponents.sgstPaise)}
            </span>
          </div>
          <div className="pt-2 border-t border-border flex justify-between items-baseline text-base font-extrabold text-foreground">
            <span>Final Payable</span>
            <span className="text-xl text-brand tabular-nums">
              {formatPaise(order.totalPaise)}
            </span>
          </div>
        </div>

        {/* Payment Method Selector */}
        <div className="mb-3.5">
          <div className="flex items-center justify-between mb-1.5">
            <label className="block text-xs font-bold text-foreground">
              Select Payment Method:
            </label>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={handleToggleSplitMode}
              aria-pressed={isSplitMode}
              className={`px-2 py-0.5 rounded-lg border text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50 ${isSplitMode
                ? 'bg-primary text-white border-primary'
                : 'bg-card text-muted-foreground border-border hover:bg-elevated'
                }`}
            >
              <Split className="w-3 h-3" />
              <span>{isSplitMode ? 'Single Payment' : 'Split Payment'}</span>
            </button>
          </div>
          {!isSplitMode && (
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleMethodSelect('CASH')}
                aria-pressed={selectedMethod === 'CASH'}
                className={`h-11 rounded-xl border flex items-center justify-center gap-2 text-xs font-bold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${selectedMethod === 'CASH'
                  ? 'bg-primary text-white border-primary shadow-2xs'
                  : 'bg-card text-foreground border-border hover:bg-elevated'
                  }`}
              >
                <Banknote className="w-4 h-4" />
                <span>Cash</span>
              </button>

              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleMethodSelect('UPI')}
                aria-pressed={selectedMethod === 'UPI'}
                className={`h-11 rounded-xl border flex items-center justify-center gap-2 text-xs font-bold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${selectedMethod === 'UPI'
                  ? 'bg-primary text-white border-primary shadow-2xs'
                  : 'bg-card text-foreground border-border hover:bg-elevated'
                  }`}
              >
                <QrCode className="w-4 h-4" />
                <span>UPI</span>
              </button>

              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleMethodSelect('CARD')}
                aria-pressed={selectedMethod === 'CARD'}
                className={`h-11 rounded-xl border flex items-center justify-center gap-2 text-xs font-bold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${selectedMethod === 'CARD'
                  ? 'bg-primary text-white border-primary shadow-2xs'
                  : 'bg-card text-foreground border-border hover:bg-elevated'
                  }`}
              >
                <CreditCard className="w-4 h-4" />
                <span>Card</span>
              </button>
            </div>
          )}
        </div>

        {/* Split Payment Allocation Controls */}
        {isSplitMode && (
          <div className="p-3 bg-elevated rounded-xl border border-border mb-3.5 space-y-2.5 text-xs">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="split-primary-method" className="text-[11px] font-bold text-foreground block mb-1">
                  First Tender
                </label>
                <select
                  id="split-primary-method"
                  disabled={isSubmitting}
                  value={splitPrimaryMethod}
                  onChange={(e) => {
                    setSplitPrimaryMethod(e.target.value as PaymentMethod);
                    setSplitCashTenderOverride(null);
                    onPaymentDetailsChanged?.();
                  }}
                  className="w-full h-8 px-2 rounded-lg border border-border bg-card text-foreground text-xs font-bold"
                >
                  <option value="CASH">Cash</option>
                  <option value="UPI">UPI</option>
                  <option value="CARD">Card</option>
                </select>
              </div>
              <div>
                <label htmlFor="split-primary-amount" className="text-[11px] font-bold text-foreground block mb-1">
                  First Amount (₹)
                </label>
                <input
                  id="split-primary-amount"
                  type="text"
                  inputMode="decimal"
                  disabled={isSubmitting}
                  value={splitPrimaryInput}
                  onChange={(e) => {
                    setSplitPrimaryInput(e.target.value);
                    setSplitCashTenderOverride(null);
                    onPaymentDetailsChanged?.();
                  }}
                  className="w-full h-8 px-2 text-right rounded-lg border border-border bg-card text-foreground text-xs font-bold"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="split-secondary-method" className="text-[11px] font-bold text-foreground block mb-1">
                  Second Tender
                </label>
                <select
                  id="split-secondary-method"
                  disabled={isSubmitting}
                  value={splitSecondaryMethod}
                  onChange={(e) => {
                    setSplitSecondaryMethod(e.target.value as PaymentMethod);
                    setSplitCashTenderOverride(null);
                    onPaymentDetailsChanged?.();
                  }}
                  className="w-full h-8 px-2 rounded-lg border border-border bg-card text-foreground text-xs font-bold"
                >
                  <option value="UPI">UPI</option>
                  <option value="CARD">Card</option>
                  <option value="CASH">Cash</option>
                </select>
              </div>
              <div>
                <span className="text-[11px] font-bold text-muted-foreground block mb-1">
                  Remaining Balance
                </span>
                <div className="h-8 px-2 rounded-lg border border-border bg-card/80 flex items-center justify-end font-extrabold tabular-nums text-foreground">
                  {splitSecondaryPaise !== null && splitSecondaryPaise >= 0
                    ? formatPaise(splitSecondaryPaise)
                    : 'Invalid'}
                </div>
              </div>
            </div>

            {splitHasUpi && (
              <div>
                <label htmlFor="split-upi-utr-input" className="text-[11px] font-bold text-foreground block mb-1">
                  UPI UTR / Reference (Optional)
                </label>
                <input
                  id="split-upi-utr-input"
                  type="text"
                  disabled={isSubmitting}
                  value={splitUpiUtrInput}
                  onChange={(e) => {
                    setSplitUpiUtrInput(e.target.value);
                    onPaymentDetailsChanged?.();
                  }}
                  placeholder="e.g. 412345678901"
                  className="w-full h-8 px-2 rounded-lg border border-border bg-card text-foreground text-xs font-mono"
                />
              </div>
            )}

            {splitCashLegPaise > 0 && (
              <div className="pt-2 border-t border-border space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="split-cash-tendered-input" className="text-[11px] font-bold text-foreground">
                    Cash Tendered (₹):
                  </label>
                  <input
                    id="split-cash-tendered-input"
                    type="text"
                    inputMode="decimal"
                    disabled={isSubmitting}
                    aria-invalid={!splitCashValidation.isValid}
                    value={effectiveSplitCashInput}
                    onChange={(e) => {
                      setSplitCashTenderOverride(e.target.value);
                      onPaymentDetailsChanged?.();
                    }}
                    className={`w-28 h-8 px-2 text-right text-xs font-bold rounded-lg border bg-card focus:outline-none disabled:opacity-60 ${!splitCashValidation.isValid
                      ? 'border-red-500 text-red-700 dark:text-red-300 focus:border-red-600'
                      : 'border-border focus:border-primary'
                      }`}
                  />
                </div>
                {!splitCashValidation.isValid && (
                  <div
                    role="alert"
                    className="p-2 rounded-lg bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-800 dark:text-red-200 text-[11px] font-semibold"
                  >
                    {splitCashValidation.error}
                  </div>
                )}
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-bold text-muted-foreground">Change to return:</span>
                  <span className="font-extrabold text-foreground tabular-nums">
                    {formatPaise(splitCashValidation.changePaise)}
                  </span>
                </div>
              </div>
            )}

            {splitValidationError && (
              <div role="alert" className="p-2 rounded-lg bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-800 dark:text-red-200 text-[11px] font-semibold">
                {splitValidationError}
              </div>
            )}
          </div>
        )}

        {/* Cash Tendered Calculator (if Cash is selected) */}
        {!isSplitMode && selectedMethod === 'CASH' && (
          <div className="p-3 bg-elevated rounded-xl border border-border mb-3.5 space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="tendered-cash-input" className="text-xs font-bold text-foreground">
                Tendered Cash Amount (₹):
              </label>
              <input
                id="tendered-cash-input"
                type="text"
                inputMode="decimal"
                disabled={isSubmitting}
                aria-invalid={isCashInvalid}
                value={tenderedInput}
                onChange={(e) => setTenderedInput(e.target.value)}
                className={`w-28 h-8 px-2 text-right text-xs font-bold rounded-lg border bg-card focus:outline-none disabled:opacity-60 ${isCashInvalid && !hasInvalidDiscountOrZeroTotal
                  ? 'border-red-500 text-red-700 dark:text-red-300 focus:border-red-600'
                  : 'border-border focus:border-primary'
                  }`}
              />
            </div>

            {/* Quick cash amounts */}
            <div className="flex items-center gap-1.5 flex-wrap">
              {quickAmounts.map((q) => (
                <button
                  key={q.label}
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setTenderedInput(q.inputValue)}
                  className="px-2.5 py-1 rounded-lg bg-card border border-border text-[11px] font-bold text-foreground hover:bg-primary hover:text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {q.label}
                </button>
              ))}
            </div>

            {/* Insufficient / Invalid Cash Alert */}
            {!hasInvalidDiscountOrZeroTotal && isCashInvalid && (
              <div
                role="alert"
                className="p-2 rounded-lg bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-800 dark:text-red-200 text-xs flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <p className="font-semibold">{cashValidation.error}</p>
                  {cashValidation.shortfallPaise > 0 && (
                    <p className="text-[11px] text-red-700 dark:text-red-300 tabular-nums">
                      Outstanding: <strong>{formatPaise(cashValidation.shortfallPaise)}</strong>
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Change Due */}
            <div className="pt-2 border-t border-border flex justify-between items-center text-xs">
              <span className="font-bold text-muted-foreground">Change to return:</span>
              <span className="font-extrabold text-base text-foreground tabular-nums">
                {formatPaise(changePaise)}
              </span>
            </div>
          </div>
        )}

        {/* UPI / Card notice & optional UPI UTR input */}
        {!isSplitMode && selectedMethod !== 'CASH' && (
          <div className="p-2.5 bg-elevated rounded-xl border border-border mb-3.5 text-xs text-muted-foreground space-y-2">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>
                Selected Mode: <strong>{selectedMethod}</strong>. Confirm below after verifying customer payment.
              </span>
            </div>
            {selectedMethod === 'UPI' && (
              <div className="pt-1 border-t border-border space-y-1">
                <label htmlFor="upi-utr-input" className="text-[11px] font-bold text-foreground block">
                  UPI UTR / Reference (Optional)
                </label>
                <input
                  id="upi-utr-input"
                  type="text"
                  disabled={isSubmitting}
                  value={upiUtrInput}
                  onChange={(e) => {
                    setUpiUtrInput(e.target.value);
                    onPaymentDetailsChanged?.();
                  }}
                  placeholder="Enter 12-digit UTR / reference if available"
                  className="w-full h-8 px-2.5 rounded-lg border border-border bg-card text-xs font-mono text-foreground focus:outline-none focus:border-primary"
                />
                {!singleUpiUtrValidation.valid && (
                  <p role="alert" className="text-[11px] font-semibold text-red-700 dark:text-red-300">
                    {singleUpiUtrValidation.error}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {hasInvalidDiscountOrZeroTotal && (
          <div
            role="alert"
            className="mb-3.5 p-3 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-800 dark:text-red-200 text-xs flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
            <span>
              Complimentary (₹0) orders and 100% discounts are not currently supported. Please reduce the discount below 100% before completing payment.
            </span>
          </div>
        )}

        {/* Action Buttons: Cancel or Explicit Payment Confirmation */}
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="flex-1 h-11 rounded-xl border border-border bg-card hover:bg-elevated text-xs font-bold text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          {isProactiveOffline && onQueueOffline && !isNetworkRetryable ? (
            <button
              type="button"
              disabled={isQueueOfflineDisabled || isBlockedByStoppedBilling || hasBlockingCatalogDiff}
              onClick={handleQueueOfflineClick}
              className="flex-2 h-11 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold transition-colors shadow-xs flex items-center justify-center gap-2 cursor-pointer active:scale-98 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <WifiOff className="w-4 h-4" />
              <span>Save Offline Order &amp; Continue</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={isConfirmDisabled}
              aria-busy={isSubmitting}
              onClick={handleConfirm}
              className="flex-2 h-11 rounded-xl bg-primary hover:bg-primary-hover text-white text-xs font-bold transition-colors shadow-xs flex items-center justify-center gap-2 cursor-pointer active:scale-98 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Confirming Payment...</span>
                </>
              ) : isNetworkRetryable ? (
                <>
                  <RefreshCw className="w-4 h-4" />
                  <span>Retry Confirmation</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Confirm Payment Received</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function PaymentPreviewDialog({
  isOpen,
  order,
  onClose,
  onConfirmPayment,
  isSubmitting,
  checkoutError,
  catalogReconciliation,
  onAcceptPriceChanges,
  onRemoveUnavailableItems,
  onQueueOffline,
  onPaymentDetailsChanged,
  connectivityStatus,
}: PaymentPreviewDialogProps) {
  if (!isOpen) return null;
  return (
    <PaymentPreviewModal
      key={order.id}
      order={order}
      onClose={onClose}
      onConfirmPayment={onConfirmPayment}
      isSubmitting={isSubmitting}
      checkoutError={checkoutError}
      catalogReconciliation={catalogReconciliation}
      onAcceptPriceChanges={onAcceptPriceChanges}
      onRemoveUnavailableItems={onRemoveUnavailableItems}
      onQueueOffline={onQueueOffline}
      onPaymentDetailsChanged={onPaymentDetailsChanged}
      connectivityStatus={connectivityStatus}
    />
  );
}
