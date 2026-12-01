'use client';

import React, { useEffect } from 'react';
import { CategoryId, MenuItem } from '@/lib/mock/menu';
import { formatPaise } from '@/lib/pos/calculations';
import { getSelectableVariantsForProduct } from '@/lib/pos/menuCatalog';
import { AlertCircle, Coffee, IceCream, SlidersHorizontal } from 'lucide-react';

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
  const hasPlaceholderOptionLabels =
    isHotChocolate &&
    variants.some((v) => /^option\s*\d+$/i.test(v.label.trim()));

  const subtitle = isTubContext
    ? 'Choose your size'
    : isHotChocolate
      ? 'Select price option'
      : 'Choose a variant';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="product-variant-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-2xs animate-in fade-in duration-150"
    >
      <div className="bg-white rounded-2xl border border-[#E8E3C3] w-full max-w-sm shadow-2xl overflow-hidden p-6 text-center animate-in zoom-in-95 duration-150">
        <div className="w-12 h-12 rounded-full bg-[#FAF8E8] text-[#C43C1E] border border-[#E8E3C3] flex items-center justify-center mx-auto mb-3">
          {isTubContext ? (
            <IceCream className="w-6 h-6" />
          ) : isHotChocolate ? (
            <Coffee className="w-6 h-6" />
          ) : (
            <SlidersHorizontal className="w-6 h-6" />
          )}
        </div>

        <h3 id="product-variant-dialog-title" className="text-lg font-bold text-[#222222]">
          {item.name}
        </h3>
        <p className="text-xs text-[#777777] mt-1 mb-4">
          {subtitle}
        </p>

        {hasPlaceholderOptionLabels && (
          <div className="mb-4 flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FAF8E8] border border-[#E8E3C3] text-[11px] text-[#777777] text-left">
            <AlertCircle className="w-3.5 h-3.5 text-[#C43C1E] shrink-0" />
            <span>Awaiting owner confirmation on exact option meanings.</span>
          </div>
        )}

        {variants.length === 0 ? (
          <div
            role="alert"
            className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 font-semibold"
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
                className="w-full h-14 rounded-xl border border-[#E8E3C3] bg-white hover:border-[#C43C1E] hover:bg-[#FAF8E8] transition-all flex items-center justify-between px-5 font-bold text-sm text-[#222222] shadow-2xs group cursor-pointer"
              >
                <span className="group-hover:text-[#C43C1E] transition-colors">{v.label}</span>
                <span className="text-[#C43C1E] tabular-nums font-extrabold">
                  {formatPaise(v.pricePaise)}
                </span>
              </button>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={onClose}
          className="w-full mt-4 h-11 rounded-xl border border-[#E8E3C3] bg-white hover:bg-[#FAF8E8] text-xs font-bold text-[#777777] hover:text-[#222222] transition-colors cursor-pointer"
        >
          CANCEL
        </button>
      </div>
    </div>
  );
}
