'use client';

import React, { useEffect, useState } from 'react';
import { CategoryId, MenuItem, MenuItemVariant } from '@/lib/mock/menu';
import { formatPaise } from '@/lib/pos/calculations';
import { getSelectableVariantsForProduct } from '@/lib/pos/menuCatalog';
import { Button } from '@/components/ui/button';
import { UtensilsCrossed } from 'lucide-react';

interface WaffleOptionsDialogProps {
  isOpen: boolean;
  item: MenuItem | null;
  activeCategoryId?: CategoryId | string;
  onClose: () => void;
  onSelectOption: (
    item: MenuItem,
    addOnId: string,
    addOnLabel: string,
    totalPricePaise: number,
    selectedVariant?: MenuItemVariant
  ) => void;
}

export function WaffleOptionsDialog({
  isOpen,
  item,
  activeCategoryId,
  onClose,
  onSelectOption,
}: WaffleOptionsDialogProps) {
  const [selectedVariantId, setSelectedVariantId] = useState<string>('');

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen || !item) {
      setSelectedVariantId('');
      return;
    }
    const validVariants = getSelectableVariantsForProduct(item, activeCategoryId);
    setSelectedVariantId(validVariants[0]?.id ?? '');
  }, [isOpen, item?.id, activeCategoryId]);

  if (!isOpen || !item) return null;

  const selectableVariants = getSelectableVariantsForProduct(item, activeCategoryId);
  const activeVariant =
    selectableVariants.length > 0
      ? selectableVariants.find((v) => v.id === selectedVariantId) ?? selectableVariants[0]
      : undefined;
  const effectiveBasePricePaise = activeVariant ? activeVariant.pricePaise : item.basePricePaise;

  const options = item.addOns || [
    { id: 'scoop-none', label: 'No Scoop', pricePaise: 0 },
    { id: 'scoop-vanilla', label: 'Vanilla Scoop', pricePaise: 6000 },
    { id: 'scoop-chocolate', label: 'Chocolate Scoop', pricePaise: 6000 },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="waffle-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-2xs animate-in fade-in duration-150"
    >
      <div className="bg-card rounded-2xl border border-border w-full max-w-sm shadow-2xl overflow-hidden p-6 text-center animate-in zoom-in-95 duration-150">
        <div className="w-12 h-12 rounded-full bg-elevated text-brand border border-border flex items-center justify-center mx-auto mb-3">
          <UtensilsCrossed className="w-6 h-6" />
        </div>

        <h3 id="waffle-dialog-title" className="text-lg font-bold text-foreground">
          {item.name}
        </h3>
        <p className="text-xs text-muted-foreground mt-1 mb-4">
          {selectableVariants.length > 0 ? 'Choose variant & optional scoop' : 'Add a scoop?'}
        </p>

        {/* Optional Variant Selector (Only when waffle has configured variants) */}
        {selectableVariants.length > 0 && (
          <div className="mb-4 text-left">
            <span className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">
              Select Variant
            </span>
            <div role="group" aria-label="Select Variant" className="grid grid-cols-2 gap-2">
              {selectableVariants.map((variant) => {
                const isSelected = activeVariant?.id === variant.id;
                return (
                  <button
                    key={variant.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => setSelectedVariantId(variant.id)}
                    className={`px-3 py-2 rounded-xl border text-xs font-bold transition-all flex items-center justify-between gap-1.5 cursor-pointer ${
                      isSelected
                        ? 'bg-primary text-white border-primary shadow-2xs'
                        : 'bg-card text-foreground border-border hover:border-primary hover:bg-elevated'
                    }`}
                  >
                    <span className="truncate">{variant.label}</span>
                    <span className="tabular-nums shrink-0">{formatPaise(variant.pricePaise)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Options List */}
        <div className="space-y-3">
          {options.map((opt) => {
            const finalPrice = effectiveBasePricePaise + opt.pricePaise;
            const isNoScoop = opt.pricePaise === 0;

            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  onSelectOption(item, opt.id, opt.label, finalPrice, activeVariant);
                  onClose();
                }}
                className="w-full h-14 rounded-xl border border-border bg-card hover:border-primary hover:bg-elevated transition-all flex items-center justify-between px-5 font-bold text-sm text-foreground shadow-2xs group cursor-pointer"
              >
                <div className="text-left">
                  <span className="group-hover:text-brand transition-colors block">
                    {opt.label}
                  </span>
                  {!isNoScoop && (
                    <span className="text-[11px] text-muted-foreground font-normal">
                      +{formatPaise(opt.pricePaise)} add-on
                    </span>
                  )}
                </div>
                <span className="text-brand tabular-nums font-extrabold">
                  {formatPaise(finalPrice)}
                </span>
              </button>
            );
          })}
        </div>

        {/* Cancel Button */}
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

