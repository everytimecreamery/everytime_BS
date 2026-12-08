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
    PROCESSING: 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700/70',
    COMPLETED: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800/70',
  }[order.status] || 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700/70';

  const paymentStyles =
    order.paymentStatus === 'PAID'
      ? 'bg-emerald-50 dark:bg-emerald-950/45 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
      : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700';

  const shortSeq = order.token.startsWith('#')
    ? order.token
    : '#' + (order.token.split('-')[1] || order.token);

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-label={`Order ${order.token} ${shortSeq} ${order.status} ${order.totalQuantity} items ${formatPaise(order.totalPaise)}`}
      aria-pressed={isActive}
      className={`relative shrink-0 text-left px-2.5 py-1.5 rounded-xl border transition-all cursor-pointer select-none min-w-[170px] ${
        isActive
          ? 'bg-elevated border-primary shadow-xs ring-2 ring-ring/30'
          : 'bg-card border-border hover:border-primary/40 hover:bg-elevated/60'
      }`}
    >
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="flex items-center gap-1.5">
          <span className="font-black text-xs text-foreground tracking-tight">
            {order.token}
          </span>
          {isActive && (
            <span className="text-[9px] font-black uppercase px-1.5 py-0.2 rounded bg-primary text-white">
              ACTIVE
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <span className={`text-[8.5px] font-bold uppercase px-1.5 py-0.2 rounded border ${statusStyles}`}>
            {order.status}
          </span>
          <span className={`text-[8.5px] font-bold uppercase px-1 py-0.2 rounded border ${paymentStyles}`}>
            {order.paymentStatus}
          </span>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 text-[10.5px]">
        <span className="font-bold text-foreground tabular-nums">
          {order.totalQuantity} {order.totalQuantity === 1 ? 'item' : 'items'} · {formatPaise(order.totalPaise)}
        </span>
        <span className="text-[10px] text-muted-foreground tabular-nums">
          {formatOrderTime(order.createdAt)}
        </span>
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
      className="bg-card rounded-2xl border border-border p-2 sm:px-3 sm:py-2 shadow-2xs shrink-0 max-h-[86px] overflow-hidden"
    >
      {/* PROCESSING QUEUE */}
      <div className="flex flex-col gap-1 min-w-0">
        <div className="flex items-center gap-1.5 px-0.5">
          <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
          <span className="text-[11px] font-extrabold uppercase tracking-wide text-foreground">
            Processing
          </span>
          <span className="text-[10px] font-bold px-1.5 py-0.2 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200">
            {processingOrders.length}
          </span>
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-thin">
          {processingOrders.length === 0 ? (
            <span className="text-[11px] text-muted-foreground italic py-1 px-1">
              No active orders
            </span>
          ) : (
            processingOrders.map((order) => (
              <OrderCard
                key={order.id}
                order={order}
                isActive={order.id === activeOrderId}
                onSelect={() => onSelectOrder(order.id)}
              />
            ))
          )}
        </div>
      </div>
    </section>
  );
}
