'use client';

import React from 'react';
import { MenuItem } from '@/lib/mock/menu';
import { ProductVariantDialog } from './ProductVariantDialog';

interface HotChocolateDialogProps {
  isOpen: boolean;
  item: MenuItem | null;
  onClose: () => void;
  onSelectOption: (
    item: MenuItem,
    variantId: string,
    variantLabel: string,
    pricePaise: number
  ) => void;
}

export function HotChocolateDialog({
  isOpen,
  item,
  onClose,
  onSelectOption,
}: HotChocolateDialogProps) {
  return (
    <ProductVariantDialog
      isOpen={isOpen}
      item={item}
      activeCategoryId="hot_chocolate"
      onClose={onClose}
      onSelectVariant={onSelectOption}
    />
  );
}

