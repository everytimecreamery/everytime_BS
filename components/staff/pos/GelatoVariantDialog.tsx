'use client';

import React from 'react';
import { MenuItem } from '@/lib/mock/menu';
import { ProductVariantDialog } from './ProductVariantDialog';

interface GelatoVariantDialogProps {
  isOpen: boolean;
  item: MenuItem | null;
  onClose: () => void;
  onSelectVariant: (item: MenuItem, variantId: string, variantLabel: string, pricePaise: number) => void;
}

export function GelatoVariantDialog({
  isOpen,
  item,
  onClose,
  onSelectVariant,
}: GelatoVariantDialogProps) {
  return (
    <ProductVariantDialog
      isOpen={isOpen}
      item={item}
      activeCategoryId="tubs"
      onClose={onClose}
      onSelectVariant={onSelectVariant}
    />
  );
}
