'use client';

import React from 'react';
import { CategoryId, MenuItem } from '@/lib/mock/menu';
import { formatPaise } from '@/lib/pos/calculations';
import { getSelectableVariantsForProduct } from '@/lib/pos/menuCatalog';
import { Plus, SlidersHorizontal, Star } from 'lucide-react';

interface ProductCardProps {
  item: MenuItem;
  onSelect: (item: MenuItem) => void;
  activeCategoryId?: CategoryId;
}

export function ProductCard({ item, onSelect, activeCategoryId }: ProductCardProps) {
  const selectableVariants = getSelectableVariantsForProduct(item, activeCategoryId);
  const hasVariants = selectableVariants.length > 0;
  const isTubContext = item.categoryId === 'tubs' || activeCategoryId === 'tubs';
  const isSingleScoopGelato = item.categoryId === 'gelato' && !hasVariants;
  const hasWaffleAddOns =
    item.interactionType === 'waffle_scoop' ||
    (item.categoryId === 'waffle' && (item.addOns?.length ?? 0) > 0);

  // Format price preview dynamically from valid product variants or base price
  const renderPriceInfo = () => {
    if (hasVariants) {
      if (selectableVariants.length === 1) {
        const only = selectableVariants[0];
        return (
          <div>
            <span className="text-[11px] text-[#777777] block font-medium">{only.label}</span>
            <span className="text-base font-extrabold text-[#222222] tabular-nums">
              {formatPaise(only.pricePaise)}
            </span>
          </div>
        );
      }

      if (selectableVariants.length === 2) {
        const [first, second] = selectableVariants;
        return (
          <div>
            <span className="text-[11px] text-[#777777] block font-medium">
              {first.label} / {second.label}
            </span>
            <span className="text-base font-extrabold text-[#222222] tabular-nums">
              {formatPaise(first.pricePaise)} / {formatPaise(second.pricePaise)}
            </span>
          </div>
        );
      }

      const prices = selectableVariants.map((v) => v.pricePaise);
      const minPrice = Math.min(...prices);
      const maxPrice = Math.max(...prices);
      return (
        <div>
          <span className="text-[11px] text-[#777777] block font-medium">
            {selectableVariants.length} Options
          </span>
          <span className="text-base font-extrabold text-[#222222] tabular-nums">
            {minPrice === maxPrice
              ? formatPaise(minPrice)
              : `${formatPaise(minPrice)} – ${formatPaise(maxPrice)}`}
          </span>
        </div>
      );
    }

    if (isSingleScoopGelato) {
      return (
        <div>
          <span className="text-[11px] text-[#777777] block font-medium">85ml</span>
          <span className="text-base font-extrabold text-[#222222] tabular-nums">
            {formatPaise(item.basePricePaise)}
          </span>
        </div>
      );
    }

    if (hasWaffleAddOns) {
      return (
        <div>
          <span className="text-[11px] text-[#777777] block font-medium">Add-on scoop available</span>
          <span className="text-base font-extrabold text-[#222222] tabular-nums">
            {formatPaise(item.basePricePaise)}
          </span>
        </div>
      );
    }

    // Direct items with no variants
    return (
      <div>
        <span className="text-[11px] text-[#777777] block font-medium">Price</span>
        <span className="text-base font-extrabold text-[#222222] tabular-nums">
          {formatPaise(item.basePricePaise)}
        </span>
      </div>
    );
  };

  const isConfigurable = hasVariants || hasWaffleAddOns;

  const badgeLabel = hasVariants
    ? isTubContext
      ? 'Sizes'
      : 'Options'
    : isSingleScoopGelato
      ? '85ml'
      : hasWaffleAddOns
        ? 'Waffle'
        : 'Direct';

  return (
    <div
      role="article"
      aria-label={item.name}
      onClick={() => onSelect(item)}
      className="bg-white rounded-2xl border border-[#E8E3C3] p-4 flex flex-col justify-between shadow-2xs hover:shadow-md hover:border-[#C43C1E]/50 transition-all cursor-pointer select-none group min-h-[148px]"
    >
      <div>
        {/* Top Badges */}
        <div className="flex items-center justify-between gap-1 mb-2">
          {item.isPremium ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
              <Star className="w-3 h-3 fill-amber-500 text-amber-500" />
              <span>Premium</span>
            </span>
          ) : (
            <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-[#FAF8E8] text-[#777777] border border-[#E8E3C3]">
              {badgeLabel}
            </span>
          )}

          {isConfigurable && (
            <span className="text-[10px] font-semibold text-[#777777]">
              Options
            </span>
          )}
        </div>

        {/* Product Name */}
        <h4 className="text-base font-bold text-[#222222] group-hover:text-[#C43C1E] transition-colors leading-snug">
          {item.name}
        </h4>
      </div>

      {/* Pricing & Add Action */}
      <div className="pt-3 mt-3 border-t border-[#FAF8E8] flex items-center justify-between gap-2">
        {renderPriceInfo()}

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelect(item);
          }}
          aria-label={`Add ${item.name}`}
          className={`h-9 px-3 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-all shadow-2xs shrink-0 cursor-pointer ${
            isConfigurable
              ? 'bg-[#FAF8E8] text-[#C43C1E] border border-[#E8E3C3] hover:bg-[#C43C1E] hover:text-white'
              : 'bg-[#C43C1E] text-white hover:bg-[#AB3419]'
          }`}
        >
          {isConfigurable ? (
            <>
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Select</span>
            </>
          ) : (
            <>
              <Plus className="w-3.5 h-3.5" />
              <span>Add</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}

