'use client';

import React from 'react';
import { CategoryId, MenuItem } from '@/lib/mock/menu';
import { ProductCard } from './ProductCard';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { SearchX } from 'lucide-react';

interface ProductGridProps {
  items: MenuItem[];
  onSelect: (item: MenuItem) => void;
  activeCategoryId?: CategoryId;
  searchQuery?: string;
  onClearSearch?: () => void;
}

export function ProductGrid({
  items,
  onSelect,
  activeCategoryId,
  searchQuery,
  onClearSearch,
}: ProductGridProps) {
  if (items.length === 0) {
    return (
      <Empty className="flex-1 p-8 bg-card/80 border border-dashed border-border rounded-2xl min-h-[300px]">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SearchX className="size-5 text-brand" />
          </EmptyMedia>
          <EmptyTitle className="text-base font-bold text-foreground">
            No Menu Products Found
          </EmptyTitle>
          <EmptyDescription className="text-xs max-w-xs leading-relaxed">
            {searchQuery
              ? `No products match "${searchQuery}". Check the spelling or search another flavor.`
              : 'No products are currently available in this category.'}
          </EmptyDescription>
        </EmptyHeader>

        {searchQuery && onClearSearch && (
          <Button
            type="button"
            variant="outline"
            onClick={onClearSearch}
            className="mt-2 h-10 px-4 rounded-xl bg-elevated border-border text-xs font-bold text-brand hover:bg-primary hover:text-primary-foreground cursor-pointer"
          >
            Clear Search
          </Button>
        )}
      </Empty>
    );
  }

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-2 xl:grid-cols-3 gap-3.5 auto-rows-fr">
      {items.map((item) => (
        <ProductCard
          key={item.id}
          item={item}
          onSelect={onSelect}
          activeCategoryId={activeCategoryId}
        />
      ))}
    </div>
  );
}

