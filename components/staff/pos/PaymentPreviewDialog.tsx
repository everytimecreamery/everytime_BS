'use client';

import React, { useState, useEffect } from 'react';
import { PosOrder, PaymentMethod } from '@/lib/pos/order';
import {
  formatPaise,
  formatPaiseToRupeeInput,
  validateCashTenderInput,
} from '@/lib/pos/calculations';
import type {
  CartCatalogReconciliation,
  FormattedCheckoutError,
} from '@/lib/pos/checkout';
import {
  CreditCard,
  Banknote,
  QrCode,
  CheckCircle2,
  AlertCircle,
  Loader2,
  RefreshCw,
  WifiOff,
  X,
} from 'lucide-react';

interface PaymentPreviewDialogProps {
  isOpen: boolean;
  order: PosOrder;
  onClose: () => void;
  onConfirmPayment: (
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number
  ) => void | Promise<void>;
  isSubmitting?: boolean;
  checkoutError?: FormattedCheckoutError | null;
  catalogReconciliation?: CartCatalogReconciliation | null;
  onAcceptPriceChanges?: () => void;
  onRemoveUnavailableItems?: () => void;
  onQueueOffline?: (
    method: PaymentMethod,
    tenderedPaise?: number,
    changePaise?: number
  ) => void;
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
}: Omit<PaymentPreviewDialogProps, 'isOpen'>) {
  const [selectedMethod, setSelectedMethod] = useState<PaymentMethod>(() =>
    order.paymentMethod ? order.paymentMethod : 'CASH'
  );
  const [tenderedInput, setTenderedInput] = useState<string>(() =>
    formatPaiseToRupeeInput(order.totalPaise)
  );

  // Sync tendered input when order total is explicitly updated (e.g. cashier accepts price update)
  useEffect(() => {
    setTenderedInput(formatPaiseToRupeeInput(order.totalPaise));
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
  const isCashInvalid = selectedMethod === 'CASH' && !cashValidation.isValid;
  const hasBlockingCatalogDiff = Boolean(catalogReconciliation?.hasBlockingIssues);
  const isBlockedByStoppedBilling = Boolean(checkoutError?.isBillingStopped);
  const isConfirmDisabled =
    isSubmitting ||
    hasInvalidDiscountOrZeroTotal ||
    isCashInvalid ||
    hasBlockingCatalogDiff ||
    isBlockedByStoppedBilling;
  const changePaise = cashValidation.changePaise;
  const isNetworkRetryable = checkoutError?.kind === 'network';

  const handleConfirm = () => {
    if (isConfirmDisabled) {
      return;
    }
    if (selectedMethod === 'CASH') {
      if (!cashValidation.isValid || cashValidation.tenderedPaise === null) {
        return;
      }
      void onConfirmPayment('CASH', cashValidation.tenderedPaise, cashValidation.changePaise);
    } else {
      void onConfirmPayment(selectedMethod);
    }
  };

  const handleQueueOfflineClick = () => {
    if (!onQueueOffline || isSubmitting || hasInvalidDiscountOrZeroTotal || isCashInvalid) {
      return;
    }
    if (selectedMethod === 'CASH') {
      if (!cashValidation.isValid || cashValidation.tenderedPaise === null) {
        return;
      }
      onQueueOffline('CASH', cashValidation.tenderedPaise, cashValidation.changePaise);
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
      <div className="bg-white rounded-2xl border border-[#E8E3C3] w-full max-w-lg shadow-2xl overflow-hidden p-5 sm:p-6 animate-in zoom-in-95 duration-150 my-6 text-left">
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-[#FAF8E8]">
          <div>
            <div className="flex items-center gap-2">
              <h3 id="payment-dialog-title" className="text-base sm:text-lg font-bold text-[#222222]">
                Payment Preview — Order {order.token}
              </h3>
              <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                Order Payment
              </span>
            </div>
            <p className="text-xs text-[#777777] mt-0.5">
              Review order items and select payment method (Prototype)
            </p>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close Payment Dialog"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[#777777] hover:text-[#222222] hover:bg-[#FAF8E8] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Prototype Disclaimer */}
        <div className="mt-3 mb-3.5 flex items-center gap-2 p-2.5 rounded-xl bg-amber-50/80 border border-amber-200 text-xs text-amber-900">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
          <span>
            <strong>Prototype Simulation:</strong> No actual payment gateway or real card terminal is connected.
          </span>
        </div>

        {/* Pre-payment Catalog Reconciliation Alert (Price Changes / Sold-Out Items) */}
        {catalogReconciliation?.hasBlockingIssues && (
          <div
            role="alert"
            aria-label="Catalog Price or Availability Change"
            className="mb-3.5 p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-2"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div className="space-y-1 flex-1">
                <p className="font-extrabold">
                  {catalogReconciliation.hasUnresolvedItems && catalogReconciliation.hasPriceChanges
                    ? 'Menu Prices & Availability Changed — Checkout Paused'
                    : catalogReconciliation.hasUnresolvedItems
                      ? 'Unavailable Item Detected — Checkout Paused'
                      : 'Menu Price Changed — Checkout Paused'}
                </p>
                <p className="text-[11px] text-amber-900">
                  Authoritative menu details changed before payment confirmation. Review the difference below before collecting payment.
                </p>
              </div>
            </div>

            {catalogReconciliation.unresolvedItems.length > 0 && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-2 space-y-1 text-[11px] text-red-900">
                {catalogReconciliation.unresolvedItems.map((issue) => (
                  <p key={issue.item.lineId} className="font-semibold">
                    • {issue.reason}
                  </p>
                ))}
              </div>
            )}

            {catalogReconciliation.priceChanges.length > 0 && (
              <div className="bg-white border border-amber-200 rounded-lg p-2 space-y-1 text-[11px]">
                {catalogReconciliation.priceChanges.map((change) => (
                  <div key={change.lineId} className="flex justify-between items-center gap-2">
                    <span className="font-semibold text-[#222222]">
                      {change.quantity}x {change.productName}
                      {change.variantLabel ? ` (${change.variantLabel})` : ''}
                    </span>
                    <span className="tabular-nums font-bold text-[#C43C1E]">
                      {formatPaise(change.previousUnitPricePaise)} → {formatPaise(change.currentUnitPricePaise)}
                    </span>
                  </div>
                ))}
                {!catalogReconciliation.hasUnresolvedItems && (
                  <div className="pt-1.5 mt-1 border-t border-amber-200 flex justify-between items-center font-extrabold text-[#222222]">
                    <span>Updated Payable Total:</span>
                    <span className="tabular-nums text-[#C43C1E]">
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
                    className="px-3 py-1.5 rounded-lg bg-[#C43C1E] hover:bg-[#AB3419] text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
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
                className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-950 hover:bg-amber-100 text-[11px] font-bold cursor-pointer disabled:opacity-50"
              >
                Back to Cart
              </button>
            </div>
          </div>
        )}

        {/* Server Rejection / Auth / Network Error Banner */}
        {checkoutError && !hasBlockingCatalogDiff && (
          <div
            role="alert"
            aria-label="Checkout Error"
            className={`mb-3.5 p-3 rounded-xl border text-xs space-y-2 ${
              checkoutError.kind === 'network'
                ? 'bg-amber-50 border-amber-300 text-amber-950'
                : 'bg-red-50 border-red-200 text-red-900'
            }`}
          >
            <div className="flex items-start gap-2">
              {checkoutError.kind === 'network' ? (
                <WifiOff className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              )}
              <div className="space-y-0.5 flex-1">
                <p className="font-extrabold">{checkoutError.title}</p>
                <p className="text-[11px] leading-relaxed">{checkoutError.message}</p>
                {checkoutError.kind === 'auth_expired' && (
                  <a
                    href="/owner/login?redirect=/staff&error=session_expired"
                    className="inline-block mt-1 underline font-bold text-red-800"
                  >
                    Sign In Again
                  </a>
                )}
              </div>
            </div>

            {isNetworkRetryable && onQueueOffline && (
              <div className="pt-1 flex flex-wrap items-center gap-2 border-t border-amber-200/80">
                <button
                  type="button"
                  disabled={isSubmitting || hasInvalidDiscountOrZeroTotal || isCashInvalid}
                  onClick={handleQueueOfflineClick}
                  className="px-3 py-1.5 rounded-lg bg-white border border-amber-400 hover:bg-amber-100 text-amber-950 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                >
                  Queue Offline &amp; Continue
                </button>
                <span className="text-[10.5px] text-amber-800">
                  Saves locally as unconfirmed until internet returns.
                </span>
              </div>
            )}
          </div>
        )}

        {/* Order Items Preview */}
        <div className="mb-3.5 bg-[#FAF8E8]/50 rounded-xl border border-[#E8E3C3] p-3 max-h-36 overflow-y-auto space-y-1.5">
          <span className="text-[10.5px] font-bold uppercase tracking-wider text-[#777777] block mb-1">
            Order Items ({order.totalQuantity} {order.totalQuantity === 1 ? 'item' : 'items'})
          </span>
          {order.items.map((item) => (
            <div key={item.lineId} className="flex justify-between items-center text-xs">
              <span className="text-[#222222]">
                <strong className="font-bold">{item.quantity}x</strong> {item.productName}
                {item.variantLabel ? ` · ${item.variantLabel}` : ''}
                {item.addOnLabel ? ` (+${item.addOnLabel})` : ''}
              </span>
              <span className="font-bold tabular-nums text-[#222222]">
                {formatPaise(item.lineTotalPaise)}
              </span>
            </div>
          ))}
        </div>

        {/* Pricing Summary Breakdown */}
        <div className="space-y-1.5 text-xs text-[#777777] mb-3.5 pb-2.5 border-b border-[#FAF8E8]">
          <div className="flex justify-between">
            <span>Subtotal</span>
            <span className="font-semibold text-[#222222] tabular-nums">
              {formatPaise(order.subtotalPaise)}
            </span>
          </div>
          {order.discountPaise > 0 && (
            <div className="flex justify-between text-[#C43C1E]">
              <span>Discount ({order.discount.percent}%)</span>
              <span className="font-semibold tabular-nums">
                -{formatPaise(order.discountPaise)}
              </span>
            </div>
          )}
          <div className="flex justify-between">
            <span>Tax preview (5% GST prototype)</span>
            <span className="font-semibold text-[#222222] tabular-nums">
              {formatPaise(order.taxPreviewPaise)}
            </span>
          </div>
          <div className="pt-2 border-t border-[#E8E3C3] flex justify-between items-baseline text-base font-extrabold text-[#222222]">
            <span>Final Payable</span>
            <span className="text-xl text-[#C43C1E] tabular-nums">
              {formatPaise(order.totalPaise)}
            </span>
          </div>
        </div>

        {/* Payment Method Selector */}
        <div className="mb-3.5">
          <label className="block text-xs font-bold text-[#222222] mb-1.5">
            Select Payment Method:
          </label>
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => setSelectedMethod('CASH')}
              aria-pressed={selectedMethod === 'CASH'}
              className={`h-11 rounded-xl border flex items-center justify-center gap-2 text-xs font-bold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                selectedMethod === 'CASH'
                  ? 'bg-[#C43C1E] text-white border-[#C43C1E] shadow-2xs'
                  : 'bg-white text-[#222222] border-[#E8E3C3] hover:bg-[#FAF8E8]'
              }`}
            >
              <Banknote className="w-4 h-4" />
              <span>Cash</span>
            </button>

            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => setSelectedMethod('UPI')}
              aria-pressed={selectedMethod === 'UPI'}
              className={`h-11 rounded-xl border flex items-center justify-center gap-2 text-xs font-bold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                selectedMethod === 'UPI'
                  ? 'bg-[#C43C1E] text-white border-[#C43C1E] shadow-2xs'
                  : 'bg-white text-[#222222] border-[#E8E3C3] hover:bg-[#FAF8E8]'
              }`}
            >
              <QrCode className="w-4 h-4" />
              <span>UPI</span>
            </button>

            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => setSelectedMethod('CARD')}
              aria-pressed={selectedMethod === 'CARD'}
              className={`h-11 rounded-xl border flex items-center justify-center gap-2 text-xs font-bold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                selectedMethod === 'CARD'
                  ? 'bg-[#C43C1E] text-white border-[#C43C1E] shadow-2xs'
                  : 'bg-white text-[#222222] border-[#E8E3C3] hover:bg-[#FAF8E8]'
              }`}
            >
              <CreditCard className="w-4 h-4" />
              <span>Card</span>
            </button>
          </div>
        </div>

        {/* Cash Tendered Calculator (if Cash is selected) */}
        {selectedMethod === 'CASH' && (
          <div className="p-3 bg-[#FAF8E8] rounded-xl border border-[#E8E3C3] mb-3.5 space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="tendered-cash-input" className="text-xs font-bold text-[#222222]">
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
                className={`w-28 h-8 px-2 text-right text-xs font-bold rounded-lg border bg-white focus:outline-none disabled:opacity-60 ${
                  isCashInvalid && !hasInvalidDiscountOrZeroTotal
                    ? 'border-red-500 text-red-700 focus:border-red-600'
                    : 'border-[#E8E3C3] focus:border-[#C43C1E]'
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
                  className="px-2.5 py-1 rounded-lg bg-white border border-[#E8E3C3] text-[11px] font-bold text-[#222222] hover:bg-[#C43C1E] hover:text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {q.label}
                </button>
              ))}
            </div>

            {/* Insufficient / Invalid Cash Alert */}
            {!hasInvalidDiscountOrZeroTotal && isCashInvalid && (
              <div
                role="alert"
                className="p-2 rounded-lg bg-red-50 border border-red-200 text-red-800 text-xs flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <p className="font-semibold">{cashValidation.error}</p>
                  {cashValidation.shortfallPaise > 0 && (
                    <p className="text-[11px] text-red-700 tabular-nums">
                      Outstanding: <strong>{formatPaise(cashValidation.shortfallPaise)}</strong>
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Change Due */}
            <div className="pt-2 border-t border-[#E8E3C3]/60 flex justify-between items-center text-xs">
              <span className="font-bold text-[#777777]">Change to return:</span>
              <span className="font-extrabold text-base text-[#222222] tabular-nums">
                {formatPaise(changePaise)}
              </span>
            </div>
          </div>
        )}

        {/* UPI / Card notice */}
        {selectedMethod !== 'CASH' && (
          <div className="p-2.5 bg-[#FAF8E8] rounded-xl border border-[#E8E3C3] mb-3.5 text-xs text-[#777777] flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              Selected Mode: <strong>{selectedMethod}</strong>. Confirm below after verifying customer payment.
            </span>
          </div>
        )}

        {hasInvalidDiscountOrZeroTotal && (
          <div
            role="alert"
            className="mb-3.5 p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-xs flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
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
            className="flex-1 h-11 rounded-xl border border-[#E8E3C3] bg-white hover:bg-[#FAF8E8] text-xs font-bold text-[#777777] hover:text-[#222222] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isConfirmDisabled}
            aria-busy={isSubmitting}
            onClick={handleConfirm}
            className="flex-2 h-11 rounded-xl bg-[#C43C1E] hover:bg-[#AB3419] text-white text-xs font-bold transition-colors shadow-xs flex items-center justify-center gap-2 cursor-pointer active:scale-98 disabled:opacity-50 disabled:cursor-not-allowed"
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
    />
  );
}
