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
import { CartItem } from './CartItem';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import {
  ShoppingBag,
  Trash2,
  Tag,
  CheckCircle2,
  PlusCircle,
  CreditCard,
  AlertCircle,
  Loader2,
} from 'lucide-react';

interface CartPanelProps {
  order: PosOrder;
  onIncrease: (lineId: string) => void;
  onDecrease: (lineId: string) => void;
  onRemove: (lineId: string) => void;
  onRequestClearCart: () => void;
  onOpenDiscountDialog: () => void;
  onMoveToAwaitingPayment?: () => void;
  onOpenPaymentPreview: () => void;
  onStartNextOrder: () => void;
  isBillingActive?: boolean;
  isBillingLoading?: boolean;
  billingStatusLoaded?: boolean;
  billingStatusError?: string | null;
}

export function CartPanel({
  order,
  onIncrease,
  onDecrease,
  onRemove,
  onRequestClearCart,
  onOpenDiscountDialog,
  onOpenPaymentPreview,
  onStartNextOrder,
  isBillingActive = true,
  isBillingLoading = false,
  billingStatusLoaded = true,
  billingStatusError = null,
}: CartPanelProps) {
  const isCartEmpty = order.items.length === 0;
  const isCompleted = order.status === 'COMPLETED';
  const isCheckoutBlockedByBilling = !isBillingActive;
  const paymentSummary = getOrderPaymentSummary(order);
  const taxRatePercent = order.taxConfig?.ratePercent ?? DEFAULT_TAX_CONFIG.ratePercent;
  const taxComponents = calculateTaxComponentsPaise(order.taxPreviewPaise ?? 0, taxRatePercent);
  const cgstLabel = `CGST (${formatTaxRatePercent(taxComponents.cgstRatePercent)}%)`;
  const sgstLabel = `SGST (${formatTaxRatePercent(taxComponents.sgstRatePercent)}%)`;

  const discountLabel =
  order.discount.type === 'none'
    ? 'Add Discount'
      : order.discount.type === 'percent_5'
    ? '5% applied'
      : order.discount.type === 'percent_10'
    ? '10% applied'
      : `${order.discount.percent}% applied`;

  const statusConfig = {
    PROCESSING: {
      label: 'PROCESSING',
      classes: 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700/70',
    },
    COMPLETED: {
      label: 'COMPLETED',
      classes: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800/70',
    },
  }[order.status] || {
    label: 'PROCESSING',
    classes: 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700/70',
  };

  return (
    <div
      aria-label="Order Cart"
      className="flex flex-col h-full bg-card rounded-2xl border border-border shadow-xs overflow-hidden select-none"
    >
        {/* 1. Cart Top Header (Fixed) */}
        <div className="p-3 sm:p-3.5 border-b border-border flex items-center justify-between bg-elevated shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-primary/10 dark:bg-primary/20 flex items-center justify-center text-brand">
              <ShoppingBag className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-foreground">
                  Order {order.token}
                </h3>
                {!isCartEmpty && (
                  <Badge className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-primary text-primary-foreground">
                    {order.totalQuantity} {order.totalQuantity === 1 ? 'item' : 'items'}
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span
                  className={`text-[9.5px] font-extrabold uppercase px-1.5 py-0.2 rounded border ${statusConfig.classes}`}
                >
                  {statusConfig.label}
                </span>
                {order.paymentStatus === 'PAID' && (
                  <span className="text-[9.5px] font-bold uppercase px-1.5 py-0.2 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800/70">
                    PAID ({paymentSummary.label})
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Clear Cart Button (Disabled if empty or completed) */}
          {!isCompleted && (
            <Button
              type="button"
              variant="outline"
              size="icon"
              disabled={isCartEmpty}
              onClick={onRequestClearCart}
              className="size-9 rounded-xl text-brand bg-card border-border hover:bg-primary/10 dark:hover:bg-primary/20 cursor-pointer"
              title="Clear Cart"
              aria-label="Clear Cart"
            >
              <Trash2 className="size-4" />
            </Button>
          )}
        </div>

          {/* 2. Cart Items Scrollable Area */}
          <div className="flex-1 min-h-0 p-3 overflow-y-auto space-y-2">
            {isCompleted && (
              <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70 text-xs text-emerald-900 dark:text-emerald-200 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <div>
                  <span className="font-bold">ORDER CONFIRMED & PAID</span>
                  <p className="text-[11px] text-emerald-800 dark:text-emerald-200">
                    Method: {paymentSummary.label} · Read-only view
                  </p>
                </div>
              </div>
            )}

            {isCartEmpty ? (
                  <div className="h-full min-h-[180px] flex flex-col items-center justify-center text-center p-4">
                    <div className="w-12 h-12 rounded-full bg-elevated border border-border flex items-center justify-center text-muted-foreground mb-2 shadow-2xs">
                      <ShoppingBag className="w-5 h-5 text-brand" />
                    </div>
                      <h4 className="text-sm font-bold text-foreground">Your cart is empty</h4>
                      <p className="text-[11px] text-muted-foreground max-w-[200px] mt-1 leading-relaxed">
                        Select products from the menu to start an order.
                      </p>
                  </div>
                  ) : (
                    <div role="list" className="space-y-1.5">
                      {order.items.map((item) =>
                        isCompleted ? (
                          // Read-only item card for completed orders
                          <div
                            key={item.lineId}
                            role="listitem"
                            className="p-2 rounded-xl border border-border bg-elevated flex items-center justify-between text-xs"
                          >
                            <div className="flex flex-col">
                              <span className="font-bold text-foreground">
                                {item.quantity}x {item.productName}
                              </span>
                              {(item.variantLabel || item.addOnLabel) && (
                                <span className="text-[11px] text-muted-foreground">
                                  {item.variantLabel ? item.variantLabel : ''}
                                  {item.addOnLabel ? ` (+${item.addOnLabel})` : ''}
                                </span>
                              )}
                            </div>
                            <span className="font-bold tabular-nums text-foreground">
                              {formatPaise(item.lineTotalPaise)}
                            </span>
                          </div>
                        ) : (
                          <CartItem
                            key={item.lineId}
                            item={item}
                            onIncrease={onIncrease}
                            onDecrease={onDecrease}
                            onRemove={onRemove}
                          />
                        )
                      )}
                    </div>
        )}
                  </div>

                    {/* 3. Cart Summary & Action Area (Fixed at bottom) */}
                    <div className="p-3 sm:p-3.5 bg-elevated border-t border-border space-y-2 shrink-0">
                      {/* Subtotal */}
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>Subtotal</span>
                        <span className="font-semibold text-foreground tabular-nums">
                          {formatPaise(order.subtotalPaise)}
                        </span>
                      </div>

                      {/* Discount Row */}
                      <div className="flex justify-between items-center text-xs text-muted-foreground">
                        {isCompleted ? (
                          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                            <Tag className="w-3.5 h-3.5" />
                            <span>Discount ({discountLabel})</span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={onOpenDiscountDialog}
                            disabled={isCartEmpty}
                            className="flex items-center gap-1.5 text-xs font-semibold text-brand hover:underline disabled:opacity-50 disabled:no-underline cursor-pointer"
                          >
                            <Tag className="w-3.5 h-3.5" />
                            <span>Discount ({discountLabel})</span>
                          </button>
                        )}
                        <span className="font-semibold text-foreground tabular-nums">
                          {order.discountPaise > 0 ? `-${formatPaise(order.discountPaise)}` : '₹0.00'}
                        </span>
                      </div>

                      {/* GST split (CGST + SGST) */}
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>{cgstLabel}</span>
                        <span className="font-semibold text-foreground tabular-nums">
                          {formatPaise(taxComponents.cgstPaise)}
                        </span>
                      </div>
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>{sgstLabel}</span>
                        <span className="font-semibold text-foreground tabular-nums">
                          {formatPaise(taxComponents.sgstPaise)}
                        </span>
                      </div>

                      <Separator className="my-1" />

                      {/* Total Payable */}
                      <div className="pt-1 flex justify-between items-baseline">
                        <div>
                          <span className="text-sm font-bold text-foreground">
                            {isCompleted ? 'Total Paid' : 'Total'}
                          </span>
                          <span className="text-[10px] text-muted-foreground block font-normal">
                            ({order.totalQuantity} {order.totalQuantity === 1 ? 'item' : 'items'})
                          </span>
                        </div>
                          <span className="text-xl sm:text-2xl font-black text-brand tabular-nums">
                            {formatPaise(order.totalPaise)}
                          </span>
                      </div>

                        {/* Action Buttons: State-dependent */}
                        {isCompleted ? (
                          <Button
                            type="button"
                            size="touch-lg"
                            onClick={onStartNextOrder}
                            aria-label="START NEW ORDER"
                            className="w-full rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-bold shadow-xs flex items-center justify-center gap-2 cursor-pointer active:scale-[0.98]"
                          >
                            <PlusCircle className="size-4" />
                            <span>START NEW ORDER</span>
                          </Button>
                        ) : (
                          <div className="space-y-1.5 pt-1">
                            {isCheckoutBlockedByBilling && (
                              <div
                                role="status"
                                aria-label="Checkout blocked until billing is active"
                                className="px-2.5 py-1.5 rounded-lg bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700/70 text-amber-950 dark:text-amber-100 text-[11px] font-extrabold flex items-center justify-center gap-1.5 text-center"
                              >
                                {isBillingLoading ? (
                                  <>
                                    <Loader2 className="size-3.5 text-amber-800 dark:text-amber-300 animate-spin shrink-0" />
                                    <span>VERIFYING BILLING STATUS...</span>
                                  </>
                                ) : !billingStatusLoaded && billingStatusError ? (
                                  <>
                                    <AlertCircle className="size-3.5 text-rose-700 dark:text-rose-300 shrink-0" />
                                    <span>BILLING STATUS UNAVAILABLE — CHECKOUT BLOCKED</span>
                                  </>
                                ) : (
                                  <>
                                    <AlertCircle className="size-3.5 text-amber-800 dark:text-amber-300 shrink-0" />
                                    <span>BILLING CLOSED — CHECKOUT BLOCKED</span>
                                  </>
                                )}
                              </div>
                            )}
                            <div className="flex items-center gap-2">
                              <Button
                                type="button"
                                variant="outline"
                                disabled={isCartEmpty}
                                onClick={onRequestClearCart}
                                className="h-11 px-2.5 rounded-xl border-border bg-card hover:bg-elevated text-brand text-[11px] font-bold shrink-0 cursor-pointer"
                              >
                                CLEAR CART
                              </Button>
                              <Button
                                type="button"
                                disabled={isCartEmpty || isCheckoutBlockedByBilling}
                                onClick={onOpenPaymentPreview}
                                aria-label="PROCEED TO PAYMENT / CONTINUE"
                                className="flex-1 min-w-0 h-11 px-3 rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-[11px] font-bold shadow-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                              >
                                <CreditCard className="size-3.5 shrink-0" />
                                <span className="truncate">PROCEED TO PAYMENT</span>
                              </Button>
                            </div>
                          </div>
                        )}
                    </div>
                  </div>
                  );
}
