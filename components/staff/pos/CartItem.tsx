'use client';

import React from 'react';
import { POSCartItem } from '@/lib/pos/cart';
import { formatPaise } from '@/lib/pos/calculations';
import { CartItemEntrance } from '@/components/shared/MotionPrimitives';
import { Plus, Minus, Trash2 } from 'lucide-react';

interface CartItemProps {
  item: POSCartItem;
  onIncrease: (lineId: string) => void;
  onDecrease: (lineId: string) => void;
  onRemove: (lineId: string) => void;
}

export function CartItem({ item, onIncrease, onDecrease, onRemove }: CartItemProps) {
  return (
    <CartItemEntrance>
    <div
      role="listitem"
      aria-label={`${item.quantity}x ${item.productName}`}
      className="p-3.5 bg-card rounded-xl border border-border shadow-2xs hover:border-muted-foreground/40 transition-colors duration-150 space-y-2.5"
    >
      {/* Top row: Name, variant badges & Remove */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h5 className="text-sm font-bold text-foreground leading-snug">
              {item.productName}
            </h5>
            {item.variantLabel && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-elevated text-brand border border-border">
                {item.variantLabel}
              </span>
            )}
            {item.addOnLabel && (
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/45 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-700/70">
                + {item.addOnLabel}
              </span>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => onRemove(item.lineId)}
          aria-label={`Remove ${item.productName} from cart`}
          className="w-7 h-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-brand hover:bg-elevated transition-colors shrink-0 cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Bottom row: Unit price, Stepper controls, and Line total */}
      <div className="pt-2 border-t border-border/70 flex items-center justify-between">
        <div className="text-xs text-muted-foreground">
          <span className="tabular-nums font-semibold text-foreground">
            {formatPaise(item.unitPricePaise)}
          </span>
          <span className="text-[10px] text-muted-foreground block">per item</span>
        </div>

        <div className="flex items-center gap-3">
          {/* Stepper */}
          <div className="flex items-center gap-1 bg-elevated border border-border rounded-xl p-0.5">
            <button
              type="button"
              onClick={() => onDecrease(item.lineId)}
              aria-label={`Decrease quantity of ${item.productName}`}
              className="size-8 rounded-lg bg-card border border-border flex items-center justify-center text-foreground hover:bg-elevated active:scale-95 transition-all cursor-pointer"
            >
              <Minus className="size-3.5" />
            </button>

            <span className="w-7 text-center text-xs font-extrabold tabular-nums text-foreground">
              {item.quantity}
            </span>

            <button
              type="button"
              onClick={() => onIncrease(item.lineId)}
              aria-label={`Increase quantity of ${item.productName}`}
              className="size-8 rounded-lg bg-card border border-border flex items-center justify-center text-foreground hover:bg-elevated active:scale-95 transition-all cursor-pointer"
            >
              <Plus className="size-3.5" />
            </button>
          </div>

          {/* Line Total */}
          <span className="text-sm font-extrabold text-foreground tabular-nums min-w-[65px] text-right">
            {formatPaise(item.lineTotalPaise)}
          </span>
        </div>
      </div>
    </div>
    </CartItemEntrance>
  );
}

