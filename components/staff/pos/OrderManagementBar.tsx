'use client';

import React from 'react';
import { PosOrder } from '@/lib/pos/order';
import { formatPaise } from '@/lib/pos/calculations';

interface OrderManagementBarProps {
  orders: PosOrder[];
  activeOrderId: string;
  onSelectOrder: (orderId: string) => void;
  onRefreshCompleted?: () => void;
}

function formatOrderTime(isoString: string): string {
  if (!isoString) return '--:--';
  try {
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return '--:--';
    let hours = d.getHours();
    const minutes = d.getMinutes().toString().padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    return `${hours}:${minutes} ${ampm}`;
  } catch {
    return '--:--';
  }
}

interface OrderCardProps {
  order: PosOrder;
  isActive: boolean;
  onSelect: () => void;
}

function OrderCard({ order, isActive, onSelect }: OrderCardProps) {
  const statusStyles = {
    PROCESSING:
      'bg-amber-100/90 dark:bg-amber-950/65 text-amber-900 dark:text-amber-200 border-amber-300/90 dark:border-amber-700/70',
    COMPLETED:
      'bg-emerald-100/90 dark:bg-emerald-950/65 text-emerald-900 dark:text-emerald-200 border-emerald-300/90 dark:border-emerald-800/70',
  }[order.status] ||
    'bg-amber-100/90 dark:bg-amber-950/65 text-amber-900 dark:text-amber-200 border-amber-300/90 dark:border-amber-700/70';

  const statusDot = order.status === 'COMPLETED' ? 'bg-emerald-500' : 'bg-amber-500';

  const isPaid = order.paymentStatus === 'PAID';
  const paymentLabel = order.paymentMethod
    ? isPaid
      ? `PAID · ${order.paymentMethod}`
      : `${order.paymentMethod} · UNPAID`
    : order.paymentStatus;

  const paymentStyles = isPaid
    ? 'bg-emerald-50 dark:bg-emerald-950/45 text-emerald-800 dark:text-emerald-300 border-emerald-300/80 dark:border-emerald-800/70'
    : 'bg-subtle/80 dark:bg-elevated text-muted-foreground border-border';

  const shortSeq = order.token.startsWith('#')
    ? order.token
    : '#' + (order.token.split('-')[1] || order.token);

  const itemCountLabel = `${order.totalQuantity} ${order.totalQuantity === 1 ? 'item' : 'items'}`;

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-label={`Order ${order.token} ${shortSeq} ${order.status} ${paymentLabel} ${itemCountLabel} ${formatPaise(order.totalPaise)}`}
      aria-pressed={isActive}
      className={`group relative w-full text-left pl-3.5 pr-3 py-2 rounded-xl border transition-all cursor-pointer select-none min-h-[58px] active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 overflow-hidden ${
        isActive
          ? 'bg-elevated border-primary shadow-xs ring-2 ring-primary/20'
          : 'bg-card border-border/90 hover:border-primary/45 hover:bg-elevated/55 hover:shadow-2xs'
      }`}
    >
      {/* Left accent stripe for active/selected order */}
      <span
        aria-hidden="true"
        className={`absolute inset-y-0 left-0 w-1 transition-colors ${
          isActive ? 'bg-primary' : 'bg-transparent group-hover:bg-primary/30'
        }`}
      />

      {/* Top row: Order number, active state, and lifecycle status */}
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="font-mono font-black text-sm text-foreground tracking-tight leading-none shrink-0">
            {order.token}
          </span>
          {isActive && (
            <span className="text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-md bg-primary text-primary-foreground leading-none shrink-0">
              ACTIVE
            </span>
          )}
        </div>
        <span
          className={`inline-flex items-center gap-1 text-[9px] font-extrabold uppercase tracking-wide px-1.5 py-0.5 rounded-md border leading-none shrink-0 ${statusStyles}`}
        >
          <span className={`size-1.5 rounded-full ${statusDot}`} aria-hidden="true" />
          <span>{order.status}</span>
        </span>
      </div>

      {/* Bottom row: Item count, order total, payment status, and created time */}
      <div className="flex items-center justify-between gap-2 text-xs leading-none">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[11px] font-semibold text-muted-foreground tabular-nums whitespace-nowrap">
            {itemCountLabel}
          </span>
          <span className="text-muted-foreground/60" aria-hidden="true">
            ·
          </span>
          <span
            className={`font-black tabular-nums whitespace-nowrap ${
              isActive ? 'text-brand' : 'text-foreground'
            }`}
          >
            {formatPaise(order.totalPaise)}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className={`text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded-md border leading-none ${paymentStyles}`}
          >
            {paymentLabel}
          </span>
          <span className="text-[10px] font-medium text-muted-foreground tabular-nums">
            {formatOrderTime(order.createdAt)}
          </span>
        </div>
      </div>
    </button>
  );
}

export function OrderManagementBar({
  orders,
  activeOrderId,
  onSelectOrder,
}: OrderManagementBarProps) {
  const processingOrders = orders.filter((o) => o.status === 'PROCESSING');

  return (
    <section
      aria-label="Active Customer Orders Queue"
      className="bg-card rounded-2xl border border-border shadow-2xs shrink-0 overflow-hidden"
    >
      <div className="flex flex-col md:flex-row md:items-stretch min-w-0">
        {/* Left Summary Header Rail */}
        <div className="flex md:flex-col items-center md:items-start justify-between md:justify-center gap-2 md:gap-1.5 px-3.5 py-2 md:py-2.5 bg-elevated/65 border-b md:border-b-0 md:border-r border-border/80 md:w-[192px] lg:w-[206px] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-[11px] font-black uppercase tracking-[0.08em] text-foreground whitespace-nowrap">
              ACTIVE ORDERS
            </h2>
            <span
              aria-label={`${processingOrders.length} active ${processingOrders.length === 1 ? 'order' : 'orders'}`}
              className="inline-flex items-center justify-center min-w-[22px] h-5 px-1.5 rounded-full bg-primary text-primary-foreground text-[11px] font-black tabular-nums shadow-2xs"
            >
              {processingOrders.length}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-amber-100/90 dark:bg-amber-950/65 border border-amber-300/90 dark:border-amber-700/70 text-amber-900 dark:text-amber-200 text-[10px] font-extrabold uppercase tracking-wider leading-none">
              <span className="size-1.5 rounded-full bg-amber-500 animate-pulse" aria-hidden="true" />
              <span>Processing</span>
            </span>
            {processingOrders.length > 1 && (
              <span className="hidden xl:inline text-[10px] font-medium text-muted-foreground whitespace-nowrap">
                Tap to switch
              </span>
            )}
          </div>
        </div>

        {/* Right Active Order Cards Area */}
        <div className="flex-1 min-w-0 px-2.5 py-2 bg-card">
          {processingOrders.length === 0 ? (
            <div className="flex items-center min-h-[58px] px-2">
              <span className="text-xs font-medium text-muted-foreground">
                No active orders
              </span>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-2 max-h-[132px] overflow-y-auto pr-0.5">
              {processingOrders.map((order) => (
                <OrderCard
                  key={order.id}
                  order={order}
                  isActive={order.id === activeOrderId}
                  onSelect={() => onSelectOrder(order.id)}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
