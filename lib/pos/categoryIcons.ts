import {
  Flame,
  Layers,
  IceCream,
  Cherry,
  UtensilsCrossed,
  CupSoda,
  Milk,
  Package,
  Coffee,
  Sparkles,
  Tag,
  Box,
  Heart,
  Smile,
  Star,
  type LucideIcon,
} from 'lucide-react';
import {
  resolveCategoryIconName,
  type ApprovedLucideIcon,
} from '@/lib/supabase/menu-shared';

/**
 * Deterministic shared mapping from approved icon names to Lucide icon components.
 * Static module-level constant so server and client renders resolve identical components.
 */
export const CATEGORY_ICON_COMPONENTS: Readonly<Record<ApprovedLucideIcon, LucideIcon>> = {
  Flame,
  Layers,
  IceCream,
  Cherry,
  UtensilsCrossed,
  CupSoda,
  Milk,
  Package,
  Coffee,
  Sparkles,
  Tag,
  Box,
  Heart,
  Smile,
  Star,
};

export function getCategoryIconComponent(category: {
  id?: string | null;
  iconName?: string | null;
}): LucideIcon {
  const resolvedName = resolveCategoryIconName(category.id, category.iconName);
  return CATEGORY_ICON_COMPONENTS[resolvedName];
}
