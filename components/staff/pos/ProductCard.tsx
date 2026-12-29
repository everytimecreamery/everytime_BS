'use client';

import React from 'react';
import { CategoryId, MenuItem } from '@/lib/mock/menu';
import { formatPaise } from '@/lib/pos/calculations';
import { getSelectableVariantsForProduct } from '@/lib/pos/menuCatalog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
            <span className="text-[11px] text-muted-foreground block font-medium">{only.label}</span>
            <span className="text-base font-extrabold text-foreground tabular-nums">
              {formatPaise(only.pricePaise)}
            </span>
          </div>
        );
      }

      if (selectableVariants.length === 2) {
        const [first, second] = selectableVariants;
        return (
          <div>
            <span className="text-[11px] text-muted-foreground block font-medium">
              {first.label} / {second.label}
            </span>
            <span className="text-base font-extrabold text-foreground tabular-nums">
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
          <span className="text-[11px] text-muted-foreground block font-medium">
            {selectableVariants.length} Options
          </span>
          <span className="text-base font-extrabold text-foreground tabular-nums">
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
          <span className="text-[11px] text-muted-foreground block font-medium">85ml</span>
          <span className="text-base font-extrabold text-foreground tabular-nums">
            {formatPaise(item.basePricePaise)}
          </span>
        </div>
      );
    }

    if (hasWaffleAddOns) {
      return (
        <div>
          <span className="text-[11px] text-muted-foreground block font-medium">Add-on scoop available</span>
          <span className="text-base font-extrabold text-foreground tabular-nums">
            {formatPaise(item.basePricePaise)}
          </span>
        </div>
      );
    }

    // Direct items with no variants
    return (
      <div>
        <span className="text-[11px] text-muted-foreground block font-medium">Price</span>
        <span className="text-base font-extrabold text-foreground tabular-nums">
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
      className="bg-card rounded-2xl border border-border/90 p-4 flex flex-col justify-between shadow-2xs hover:shadow-md hover:-translate-y-0.5 hover:border-primary/45 active:translate-y-0 active:scale-[0.985] transition-all duration-150 cursor-pointer select-none group min-h-[154px]"
    >
      <div>
        {/* Top Badges */}
        <div className="flex items-center justify-between gap-1.5 mb-2.5">
          {item.isPremium ? (
            <Badge variant="warning" className="gap-1 text-[11px] font-bold px-2 py-0.5">
              <Star className="size-3 fill-amber-500 text-amber-500" />
              <span>Premium</span>
            </Badge>
          ) : (
            <Badge variant="subtle" className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5">
              {badgeLabel}
            </Badge>
          )}

          {isConfigurable && (
            <span className="text-[10px] font-semibold text-muted-foreground">
              Options
            </span>
          )}
        </div>

        {/* Product Name */}
        <h4 className="text-base font-bold text-foreground group-hover:text-brand transition-colors leading-snug">
          {item.name}
        </h4>
      </div>

      {/* Pricing & Add Action */}
      <div className="pt-3 mt-3 border-t border-border/70 flex items-center justify-between gap-2">
        {renderPriceInfo()}

        <Button
          type="button"
          variant={isConfigurable ? 'outline' : 'default'}
          onClick={(e) => {
            e.stopPropagation();
            onSelect(item);
          }}
          aria-label={`Add ${item.name}`}
          className={`h-10 px-3.5 rounded-xl font-bold text-xs flex items-center gap-1.5 shadow-2xs shrink-0 cursor-pointer ${
            isConfigurable
              ? 'bg-elevated text-brand border-border hover:bg-primary hover:text-primary-foreground hover:border-primary'
              : 'bg-primary text-primary-foreground hover:bg-primary-hover'
          }`}
        >
          {isConfigurable ? (
            <>
              <SlidersHorizontal className="size-3.5" />
              <span>Select</span>
            </>
          ) : (
            <>
              <Plus className="size-3.5" />
              <span>Add</span>
            </>
          )}
        </Button>
      </div>
    </div>
  );
}

