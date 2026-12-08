/**
 * Everytime Creamery — Server-Confirmed Checkout Helpers
 *
 * Pure utilities for:
 * 1. Reconciling a cart against the authoritative catalog before payment confirmation
 *    and surfacing exact price changes or unavailable items without silent price mutation.
 * 2. Translating raw PostgreSQL RPC / network / auth errors into clear, actionable
 *    cashier messages.
 */

import { MenuItem } from '@/lib/mock/menu';
import { POSCartItem } from '@/lib/pos/cart';
import { formatPaise } from '@/lib/pos/calculations';
import {
  PosOrder,
  OrderSyncErrorKind,
  recalculateOrderTotals,
} from '@/lib/pos/order';
import {
  reconcileCartItemsWithCatalog,
  type ReconciledItemIssue,
} from '@/lib/pos/menuCatalog';

export interface CartPriceChange {
  lineId: string;
  reconciledLineId: string;
  productId: string;
  productName: string;
  variantLabel?: string;
  addOnLabel?: string;
  quantity: number;
  previousUnitPricePaise: number;
  currentUnitPricePaise: number;
  previousLineTotalPaise: number;
  currentLineTotalPaise: number;
  deltaUnitPricePaise: number;
  deltaLineTotalPaise: number;
}

export interface CartCatalogReconciliation {
  reconciledItems: POSCartItem[];
  unresolvedItems: ReconciledItemIssue[];
  priceChanges: CartPriceChange[];
  previousSubtotalPaise: number;
  updatedSubtotalPaise: number;
  previousTotalPaise: number;
  updatedTotalPaise: number;
  totalDeltaPaise: number;
  hasPriceChanges: boolean;
  hasUnresolvedItems: boolean;
  hasBlockingIssues: boolean;
  changed: boolean;
}

/**
 * Compares the active order cart against the authoritative catalog before accepting payment.
 *
 * - Never silently alters prices: records every unit-price change and total delta explicitly.
 * - Flags unavailable, archived, deleted, or invalid variant/add-on items as unresolved.
 * - Distinguishes pure legacy-ID alias mapping (no price change) from blocking price/availability changes.
 */
export function analyzeCartCatalogReconciliation(
  order: PosOrder,
  authoritativeItems: MenuItem[]
): CartCatalogReconciliation {
  const priceChanges: CartPriceChange[] = [];

  for (const item of order.items) {
    const singleResult = reconcileCartItemsWithCatalog([item], authoritativeItems);
    if (singleResult.unresolvedItems.length === 0 && singleResult.reconciledItems.length === 1) {
      const resolved = singleResult.reconciledItems[0];
      if (resolved.unitPricePaise !== item.unitPricePaise) {
        priceChanges.push({
          lineId: item.lineId,
          reconciledLineId: resolved.lineId,
          productId: resolved.productId,
          productName: resolved.productName,
          variantLabel: resolved.variantLabel,
          addOnLabel: resolved.addOnLabel,
          quantity: item.quantity,
          previousUnitPricePaise: item.unitPricePaise,
          currentUnitPricePaise: resolved.unitPricePaise,
          previousLineTotalPaise: item.lineTotalPaise,
          currentLineTotalPaise: resolved.lineTotalPaise,
          deltaUnitPricePaise: resolved.unitPricePaise - item.unitPricePaise,
          deltaLineTotalPaise: resolved.lineTotalPaise - item.lineTotalPaise,
        });
      }
    }
  }

  const fullResult = reconcileCartItemsWithCatalog(order.items, authoritativeItems);
  const updatedTotals = recalculateOrderTotals(
    fullResult.reconciledItems,
    order.discount,
    order.taxConfig
  );

  const hasPriceChanges = priceChanges.length > 0;
  const hasUnresolvedItems = fullResult.unresolvedItems.length > 0;

  return {
    reconciledItems: fullResult.reconciledItems,
    unresolvedItems: fullResult.unresolvedItems,
    priceChanges,
    previousSubtotalPaise: order.subtotalPaise,
    updatedSubtotalPaise: updatedTotals.subtotalPaise,
    previousTotalPaise: order.totalPaise,
    updatedTotalPaise: updatedTotals.totalPaise,
    totalDeltaPaise: updatedTotals.totalPaise - order.totalPaise,
    hasPriceChanges,
    hasUnresolvedItems,
    hasBlockingIssues: hasPriceChanges || hasUnresolvedItems,
    changed: fullResult.changed,
  };
}

export interface FormattedCheckoutError {
  title: string;
  message: string;
  kind: OrderSyncErrorKind;
  isPriceMismatch?: boolean;
  isAvailabilityIssue?: boolean;
  isBillingStopped?: boolean;
  isAuthorizationInvalid?: boolean;
}

/**
 * Formats raw server RPC, validation, authentication, or network errors into clear,
 * cashier-friendly messages while preserving key product/price context.
 */
export function formatCheckoutError(
  rawError: string | undefined | null,
  kind: OrderSyncErrorKind
): FormattedCheckoutError {
  const raw = (rawError || '').trim();
  const lower = raw.toLowerCase();

  // 1. Billing session stopped / inactive / mismatch
  if (
    lower.includes('billing session inactive') ||
    lower.includes('billing is currently stopped') ||
    lower.includes('billing session attribution')
  ) {
    return {
      title: 'Billing Session Stopped',
      message:
        'Billing is currently stopped for this terminal. Your cart has been preserved — close this window and start a billing session before completing payment.',
      kind: 'validation',
      isBillingStopped: true,
    };
  }

  // 1b. Live checkout authorization expired / tampered / replayed
  if (
    lower.includes('live checkout authorization') ||
    lower.includes('checkout authorization token')
  ) {
    const isExpired = lower.includes('expired');
    return {
      title: isExpired ? 'Checkout Authorization Expired' : 'Checkout Authorization Invalidated',
      message: isExpired
        ? 'Your live checkout authorization expired before payment was confirmed. Your cart has been preserved — click Confirm Payment again to authorize and complete the order.'
        : 'Order or payment details changed since checkout was authorized, or the token was already used. Your cart has been preserved — review payment details and confirm again.',
      kind: 'validation',
      isAuthorizationInvalid: true,
    };
  }

  // 2. Price mismatch / manipulation rejection from server RPC
  const priceMatch = raw.match(
    /client price\s+(\d+)\s+paise\s+does not match catalog price\s+(\d+)\s+paise\s+for\s+"([^"]+)"/i
  );
  if (priceMatch) {
    const oldPaise = Number.parseInt(priceMatch[1], 10);
    const newPaise = Number.parseInt(priceMatch[2], 10);
    const productName = priceMatch[3];
    return {
      title: 'Menu Price Changed',
      message: `Price for "${productName}" changed from ${formatPaise(oldPaise)} to ${formatPaise(newPaise)}. Your cart has been preserved — review the updated price before accepting payment.`,
      kind: 'validation',
      isPriceMismatch: true,
    };
  }

  if (
    lower.includes('price manipulation') ||
    lower.includes('total manipulation') ||
    lower.includes('price mismatch') ||
    lower.includes('price changed')
  ) {
    return {
      title: 'Order Total Changed',
      message:
        'One or more item prices changed on the menu before payment was confirmed. Your cart has been preserved — review the updated prices before collecting payment.',
      kind: 'validation',
      isPriceMismatch: true,
    };
  }

  // 3. Sold-out / unavailable / archived product or add-on
  const unavailableMatch = raw.match(/(?:menu item|add-on)\s+"([^"]+)"\s+is currently unavailable/i);
  if (unavailableMatch) {
    return {
      title: 'Item Sold Out / Unavailable',
      message: `"${unavailableMatch[1]}" is currently sold out and unavailable. Your cart has been preserved — remove or replace it before completing payment.`,
      kind: 'validation',
      isAvailabilityIssue: true,
    };
  }

  const archivedMatch = raw.match(/(?:menu item|variant|add-on)\s+"([^"]+)"\s+is archived/i);
  if (archivedMatch) {
    return {
      title: 'Item No Longer on Menu',
      message: `"${archivedMatch[1]}" has been removed from the active menu. Your cart has been preserved — remove or replace it before completing payment.`,
      kind: 'validation',
      isAvailabilityIssue: true,
    };
  }

  if (
    lower.includes('currently unavailable') ||
    lower.includes('sold out') ||
    lower.includes('archived') ||
    lower.includes('does not exist') ||
    lower.includes('not found or archived')
  ) {
    const cleaned = raw.replace(/^validation error:\s*/i, '');
    return {
      title: 'Item Unavailable',
      message: `${cleaned} Your cart has been preserved — please update the cart and try again.`,
      kind: 'validation',
      isAvailabilityIssue: true,
    };
  }

  // 4. Authentication / session expired
  if (kind === 'auth_expired') {
    return {
      title: 'Session Expired',
      message:
        'Your staff session has expired. Your cart has been preserved — please sign in again to complete this order.',
      kind: 'auth_expired',
    };
  }

  // 5. Genuine network / timeout / lost response
  if (kind === 'network') {
    return {
      title: 'Connection Interrupted',
      message:
        'Could not reach the server to confirm payment. Your cart has been preserved. Click "Retry Confirmation" to safely retry with the same Order ID (no duplicate order will be created), or queue offline if internet is unavailable.',
      kind: 'network',
    };
  }

  // 6. Payment / discount / other validation rejections
  if (kind === 'validation') {
    const cleaned = raw.replace(/^(?:validation error|payment validation failed):\s*/i, '');
    return {
      title: 'Checkout Validation Error',
      message: cleaned
        ? `${cleaned} Your cart has been preserved.`
        : 'The server could not validate this order. Your cart has been preserved — please review the cart and try again.',
      kind: 'validation',
    };
  }

  // 7. Generic fallback
  return {
    title: 'Checkout Failed',
    message: raw
      ? `${raw} Your cart has been preserved.`
      : 'The server could not confirm this order. Your cart has been preserved — please try again.',
    kind,
  };
}
