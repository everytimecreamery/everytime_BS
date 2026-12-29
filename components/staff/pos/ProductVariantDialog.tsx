'use client';

import React, { useEffect } from 'react';
import { CategoryId, MenuItem } from '@/lib/mock/menu';
import { formatPaise } from '@/lib/pos/calculations';
import { getSelectableVariantsForProduct } from '@/lib/pos/menuCatalog';
import { Button } from '@/components/ui/button';
import { Coffee, IceCream, SlidersHorizontal } from 'lucide-react';

export interface ProductVariantDialogProps {
  isOpen: boolean;
  item: MenuItem | null;
  activeCategoryId?: CategoryId | string;
  onClose: () => void;
  onSelectVariant: (
    item: MenuItem,
    variantId: string,
    variantLabel: string,
    pricePaise: number
  ) => void;
}

export function ProductVariantDialog({
  isOpen,
  item,
  activeCategoryId,
  onClose,
  onSelectVariant,
}: ProductVariantDialogProps) {
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !item) return null;

  const variants = getSelectableVariantsForProduct(item, activeCategoryId);
  const isTubContext = item.categoryId === 'tubs' || activeCategoryId === 'tubs';
  const isHotChocolate = item.categoryId === 'hot_chocolate';

  const subtitle = isTubContext ? 'Choose your size' : 'Choose a variant';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="product-variant-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-2xs animate-in fade-in duration-150"
    >
      <div className="bg-card rounded-2xl border border-border w-full max-w-sm shadow-2xl overflow-hidden p-6 text-center animate-in zoom-in-95 duration-150">
        <div className="w-12 h-12 rounded-full bg-elevated text-brand border border-border flex items-center justify-center mx-auto mb-3">
          {isTubContext ? (
            <IceCream className="w-6 h-6" />
          ) : isHotChocolate ? (
            <Coffee className="w-6 h-6" />
          ) : (
            <SlidersHorizontal className="w-6 h-6" />
          )}
        </div>

        <h3 id="product-variant-dialog-title" className="text-lg font-bold text-foreground">
          {item.name}
        </h3>
        <p className="text-xs text-muted-foreground mt-1 mb-4">
          {subtitle}
        </p>

        {variants.length === 0 ? (
          <div
            role="alert"
            className="p-3 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-xs text-red-800 dark:text-red-200 font-semibold"
          >
            No valid variants are currently available for this product.
          </div>
        ) : (
          <div className="space-y-3">
            {variants.map((v) => (
              <button
                key={v.id}
                type="button"
                onClick={() => {
                  onSelectVariant(item, v.id, v.label, v.pricePaise);
                  onClose();
                }}
                className="w-full h-14 rounded-xl border border-border bg-card hover:border-primary hover:bg-elevated transition-all flex items-center justify-between px-5 font-bold text-sm text-foreground shadow-2xs group cursor-pointer"
              >
                <span className="group-hover:text-brand transition-colors">{v.label}</span>
                <span className="text-brand tabular-nums font-extrabold">
                  {formatPaise(v.pricePaise)}
                </span>
              </button>
            ))}
          </div>
        )}

        <Button
          type="button"
          variant="outline"
          size="touch"
          onClick={onClose}
          className="w-full mt-4 rounded-xl border-border bg-card hover:bg-elevated text-xs font-bold text-muted-foreground hover:text-foreground cursor-pointer"
        >
          CANCEL
        </Button>
      </div>
    </div>
  );
}
