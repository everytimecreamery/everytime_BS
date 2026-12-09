/**
 * Everytime Creamery — Staff POS Order & Token Simulation
 * Phase 1.1: Refined Order Workflow & Multiple Customer Orders
 *
 * Implements strongly typed PosOrder domain model, lifecycle statuses
 * (PROCESSING, COMPLETED), unique sequential token generation,
 * order isolation, 1-minute completed phase auto-refresh, and per-order payment tracking.
 */

import {
  POSCartItem,
  AddItemToCartInput,
  generatePOSCartLineId,
  ServiceType,
} from './cart';
import {
  DiscountConfig,
  TaxConfig,
  DEFAULT_TAX_CONFIG,
  calculateLineTotalPaise,
  calculateSubtotalPaise,
  calculateDiscountPaise,
  calculateTaxPreviewPaise,
  calculateFinalPayablePaise,
  calculateTaxSplitPaise,
  calculateCashChangePaise,
  validateDiscountPercent,
} from './calculations';
import { resolveBusinessDate } from '@/lib/business-day';
import { formatOrderToken, formatTerminalToken, generateUUID } from '@/lib/utils';

export type OrderStatus = 'PROCESSING' | 'COMPLETED';

export const COMPLETED_ORDER_RETENTION_MS = 60_000; // 1 minute auto-refresh window

export type PaymentMethod = 'CASH' | 'UPI' | 'CARD';

export type PaymentStatus = 'UNPAID' | 'PAID';

export type OrderSyncStatus =
  | 'LOCAL_ONLY'
  | 'LEGACY_LOCAL_ONLY'
  | 'PENDING_SYNC'
  | 'SYNCED'
  | 'SYNC_FAILED'
  | 'PENDING_OWNER_REVIEW'
  | 'REJECTED';

export type OrderSyncErrorKind =
  | 'network'
  | 'auth_expired'
  | 'validation'
  | 'delayed_review'
  | 'rejected'
  | 'legacy_incompatible'
  | 'unknown';

export interface OriginalPaymentInfo {
  totalPaise: number;
  method: PaymentMethod;
  tenderedPaise?: number;
  changePaise?: number;
  paidAt: string;
}

/**
 * Local diagnostic history entry for manual-review recovery actions.
 * Stored in IndexedDB / localStorage for operator visibility only (not tamper-proof);
 * authoritative audit logs remain append-only in PostgreSQL.
 */
export interface ManualReviewAuditEntry {
  timestamp: string;
  action: 'RECOVERY_ATTEMPT' | 'RECOVERY_RESOLVED' | 'RECOVERY_DENIED';
  actorRole: 'staff' | 'owner' | null;
  actorId: string | null;
  staffMemberId: string | null;
  reasonCode?: string | null;
  previousError?: string | null;
  outcome?: string | null;
}

export interface PosOrder {
  id: string;
  token: string;
  status: OrderStatus;

  items: POSCartItem[];

  subtotalPaise: number;
  discountPaise: number;
  taxPreviewPaise: number;
  cgstPaise?: number;
  sgstPaise?: number;
  totalPaise: number;
  totalPayablePaise: number; // Aliased for cart calculation compatibility
  totalQuantity: number;

  discount: DiscountConfig;
  taxConfig: TaxConfig;

  paymentStatus: PaymentStatus;
  paymentMethod: PaymentMethod | null;
  tenderedPaise?: number;
  changePaise?: number;
  upiUtr?: string | null;
  payments?: Array<{
    method: 'cash' | 'upi' | 'card';
    amountPaise: number;
    upiUtr?: string | null;
  }>;

  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  businessDate?: string;

  // Operational Attribution Captured at Checkout
  storeId?: string | null;
  terminalId?: string | null;
  billingSessionId?: string | null;
  cashierId?: string | null;
  staffMemberId?: string | null;
  staffMemberName?: string | null;
  /**
   * Authoritative authentication mode of the attributed cashier, mirrored from
   * the durable offline record. Optional for legacy orders that predate it.
   */
  cashierAuthType?: 'supabase' | 'staff_pin' | null;

  // Cloud Synchronization Tracking
  syncStatus?: OrderSyncStatus;
  lifecycleState?: string;
  syncRetryCount?: number;
  nextRetryAt?: string | null;
  lastTimeoutUncertain?: boolean;
  requiresCashierSwitch?: boolean;
  manualReviewAudit?: ManualReviewAuditEntry[];
  syncError?: string | null;
  syncErrorKind?: OrderSyncErrorKind;
  syncRequiresAuth?: boolean;
  syncedAt?: string | null;
  lastSyncAttemptAt?: string | null;
  delayedReviewStatus?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
  rejectionReason?: string | null;

  // Immutable Original Payment Snapshot for Discrepancy Reporting
  originalPayment?: OriginalPaymentInfo;
}

/**
 * Backward compatibility interface for Phase 1 code/tests
 */
export interface CompletedOrder {
  tokenNumber: number;
  tokenDisplay: string;
  timestamp: Date;
  items: POSCartItem[];
  subtotalPaise: number;
  discountPaise: number;
  taxPreviewPaise: number;
  totalPayablePaise: number;
  serviceType: ServiceType;
  paymentMethod: 'cash' | 'upi' | 'card';
  tenderedPaise?: number;
  changePaise?: number;
}

/**
 * In-memory token counter for the current browser session.
 * Increments starting from 1.
 */
let sessionTokenCounter = 1;

/**
 * Resets the session token counter (primarily for test isolation).
 */
export function resetSessionTokenCounter(startAt: number = 1): void {
  sessionTokenCounter = startAt;
}

/**
 * Advances the in-memory session token counter past any existing local orders
 * so browser reloads never collide on local token numbers.
 */
export function syncSessionTokenCounterFromOrders(orders: PosOrder[]): void {
  let maxSeq = 0;
  for (const order of orders) {
    const match = (order.token || '').match(/(\d+)$/);
    if (match) {
      const seq = parseInt(match[1], 10);
      if (Number.isFinite(seq) && seq > maxSeq) {
        maxSeq = seq;
      }
    }
  }
  if (maxSeq >= sessionTokenCounter) {
    sessionTokenCounter = maxSeq + 1;
  }
}

/**
 * Returns the next sequential token number and formatted string for the current session.
 */
export function getNextToken(): { tokenNumber: number; tokenDisplay: string } {
  const tokenNumber = sessionTokenCounter;
  sessionTokenCounter += 1;
  return {
    tokenNumber,
    tokenDisplay: formatOrderToken(tokenNumber),
  };
}

/**
 * Generates a unique client-generated UUID suitable for idempotent database upserts.
 */
function generateUniqueOrderId(): string {
  return generateUUID();
}

/**
 * Recalculates all order totals from items and discount configuration.
 */
export function recalculateOrderTotals(
  items: POSCartItem[],
  discount: DiscountConfig,
  taxConfig: TaxConfig = DEFAULT_TAX_CONFIG
): {
  subtotalPaise: number;
  discountPaise: number;
  taxPreviewPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  totalPayablePaise: number;
  totalQuantity: number;
} {
  const subtotalPaise = calculateSubtotalPaise(items);
  const discountPaise = calculateDiscountPaise(subtotalPaise, discount);
  const discountedSubtotalPaise = Math.max(0, subtotalPaise - discountPaise);
  const taxPreviewPaise = calculateTaxPreviewPaise(discountedSubtotalPaise, taxConfig);
  const { cgstPaise, sgstPaise } = calculateTaxSplitPaise(taxPreviewPaise);
  const totalPayablePaise = calculateFinalPayablePaise(subtotalPaise, discountPaise, taxPreviewPaise);
  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);

  return {
    subtotalPaise,
    discountPaise,
    taxPreviewPaise,
    cgstPaise,
    sgstPaise,
    totalPaise: totalPayablePaise,
    totalPayablePaise,
    totalQuantity,
  };
}

/**
 * Creates a brand new empty working order in PROCESSING status.
 * Draft tickets intentionally do NOT carry a businessDate; business date is
 * resolved strictly at actual payment completion time (Midnight Asia/Kolkata rollover).
 */
export function createNewPosOrder(customToken?: string, timestamp?: string): PosOrder {
  const token = customToken ?? getNextToken().tokenDisplay;
  const now = timestamp ?? new Date().toISOString();

  return {
    id: generateUniqueOrderId(),
    token,
    status: 'PROCESSING',
    items: [],
    subtotalPaise: 0,
    discountPaise: 0,
    taxPreviewPaise: 0,
    cgstPaise: 0,
    sgstPaise: 0,
    totalPaise: 0,
    totalPayablePaise: 0,
    totalQuantity: 0,
    discount: { type: 'none', percent: 0 },
    taxConfig: DEFAULT_TAX_CONFIG,
    paymentStatus: 'UNPAID',
    paymentMethod: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    businessDate: undefined,
  };
}

/**
 * Sanitizes restored PROCESSING draft tickets (e.g. from localStorage the next morning)
 * so overnight drafts never preserve a stale businessDate from a previous business day.
 */
export function sanitizeRestoredDraftOrders(tickets: PosOrder[]): PosOrder[] {
  return tickets.map((ticket) => {
    if (ticket.status !== 'PROCESSING') {
      return ticket;
    }
    return {
      ...ticket,
      completedAt: null,
      businessDate: undefined,
    };
  });
}

/**
 * Adds an item to a PosOrder. Merges duplicate lines with incremented quantity.
 * Completed orders cannot be modified.
 */
export function addItemToOrder(
  order: PosOrder,
  input: AddItemToCartInput
): PosOrder {
  if (order.status === 'COMPLETED') {
    return order;
  }

  const quantityToAdd = Math.max(1, input.quantity ?? 1);
  const lineId = generatePOSCartLineId(input.productId, input.variantId, input.addOnId);
  const existingIndex = order.items.findIndex((i) => i.lineId === lineId);

  let updatedItems: POSCartItem[];

  if (existingIndex >= 0) {
    const existing = order.items[existingIndex];
    const newQuantity = existing.quantity + quantityToAdd;
    const updatedItem: POSCartItem = {
      ...existing,
      quantity: newQuantity,
      lineTotalPaise: calculateLineTotalPaise(existing.unitPricePaise, newQuantity),
    };
    updatedItems = [
      ...order.items.slice(0, existingIndex),
      updatedItem,
      ...order.items.slice(existingIndex + 1),
    ];
  } else {
    const newItem: POSCartItem = {
      lineId,
      productId: input.productId,
      productName: input.productName,
      variantId: input.variantId,
      variantLabel: input.variantLabel,
      addOnId: input.addOnId,
      addOnLabel: input.addOnLabel,
      unitPricePaise: input.unitPricePaise,
      quantity: quantityToAdd,
      lineTotalPaise: calculateLineTotalPaise(input.unitPricePaise, quantityToAdd),
    };
    updatedItems = [...order.items, newItem];
  }

  const totals = recalculateOrderTotals(updatedItems, order.discount, order.taxConfig);

  return {
    ...order,
    items: updatedItems,
    ...totals,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Updates an item's quantity in an order.
 * If newQuantity <= 0, the item is removed.
 * Completed orders cannot be modified.
 */
export function updateOrderItemQuantity(
  order: PosOrder,
  lineId: string,
  newQuantity: number
): PosOrder {
  if (order.status === 'COMPLETED') {
    return order;
  }

  if (newQuantity <= 0) {
    return removeOrderItem(order, lineId);
  }

  const updatedItems = order.items.map((item) => {
    if (item.lineId !== lineId) return item;
    return {
      ...item,
      quantity: newQuantity,
      lineTotalPaise: calculateLineTotalPaise(item.unitPricePaise, newQuantity),
    };
  });

  const totals = recalculateOrderTotals(updatedItems, order.discount, order.taxConfig);

  return {
    ...order,
    items: updatedItems,
    ...totals,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Removes an item from an order. Completed orders cannot be modified.
 */
export function removeOrderItem(order: PosOrder, lineId: string): PosOrder {
  if (order.status === 'COMPLETED') {
    return order;
  }

  const updatedItems = order.items.filter((item) => item.lineId !== lineId);
  const totals = recalculateOrderTotals(updatedItems, order.discount, order.taxConfig);

  return {
    ...order,
    items: updatedItems,
    ...totals,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Clears all items from an order. Completed orders cannot be modified.
 */
export function clearOrderItems(order: PosOrder): PosOrder {
  if (order.status === 'COMPLETED') {
    return order;
  }

  const totals = recalculateOrderTotals([], order.discount, order.taxConfig);

  return {
    ...order,
    items: [],
    ...totals,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Applies a discount to an order. Completed orders cannot be modified.
 */
export function applyOrderDiscount(order: PosOrder, discount: DiscountConfig): PosOrder {
  if (order.status === 'COMPLETED') {
    return order;
  }

  const validation = validateDiscountPercent(discount.percent);
  if (!validation.isValid) {
    throw new Error(validation.error || 'Discount must be between 0% and less than 100%.');
  }

  const sanitizedDiscount: DiscountConfig = {
    ...discount,
    percent: validation.sanitizedPercent,
  };
  const totals = recalculateOrderTotals(order.items, sanitizedDiscount, order.taxConfig);

  return {
    ...order,
    discount: sanitizedDiscount,
    ...totals,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Purges completed orders that have exceeded the retention period (default: 1 minute / 60,000ms).
 * Active processing orders are always preserved.
 */
export function purgeExpiredCompletedOrders(
  orders: PosOrder[],
  maxAgeMs: number = COMPLETED_ORDER_RETENTION_MS,
  now: number = Date.now()
): PosOrder[] {
  return orders.filter((order) => {
    if (order.status !== 'COMPLETED' || !order.completedAt) {
      return true;
    }
    const elapsed = now - new Date(order.completedAt).getTime();
    return elapsed < maxAgeMs;
  });
}

/**
 * Reopens an order back to PROCESSING status if needed.
 */
function transitionOrderToProcessing(order: PosOrder): PosOrder {
  if (order.status === 'COMPLETED') {
    return order;
  }

  return {
    ...order,
    status: 'PROCESSING',
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Completes payment for an order and transitions it to COMPLETED.
 * Requires order to have items and not be already completed.
 * Business date is always computed at actual payment completion time using
 * Asia/Kolkata midnight (00:00 IST) rollover (never from stale draft state).
 */
export function completeOrderPayment(
  order: PosOrder,
  method: PaymentMethod,
  tenderedPaise?: number,
  changePaise?: number,
  completedAtOverride?: Date | string,
  paymentMeta?: {
    upiUtr?: string | null;
    payments?: Array<{
      method: 'cash' | 'upi' | 'card';
      amountPaise: number;
      upiUtr?: string | null;
    }>;
  }
): PosOrder {
  if (order.items.length === 0) {
    throw new Error('Cannot complete payment for an empty order');
  }
  if ((order.discount?.percent ?? 0) >= 100 || order.totalPaise <= 0) {
    throw new Error(
      'Complimentary (₹0) and 100% discounted orders are not supported. Discount must be less than 100%.'
    );
  }
  if (order.status === 'COMPLETED') {
    return order;
  }

  let validatedTenderedPaise: number | undefined = undefined;
  let validatedChangePaise: number | undefined = undefined;

  const hasExplicitPayments =
    Array.isArray(paymentMeta?.payments) && paymentMeta.payments.length > 0;
  const requiredCashPaise = hasExplicitPayments
    ? paymentMeta!.payments!
        .filter((p) => String(p.method).toLowerCase() === 'cash')
        .reduce((sum, p) => sum + p.amountPaise, 0)
    : method === 'CASH'
      ? order.totalPaise
      : 0;
  const hasCashTender = requiredCashPaise > 0;

  if (hasCashTender) {
    if (tenderedPaise !== undefined) {
      if (
        typeof tenderedPaise !== 'number' ||
        !Number.isInteger(tenderedPaise) ||
        tenderedPaise < 0
      ) {
        throw new Error('Cash tendered amount must be a valid non-negative integer in paise.');
      }
      if (tenderedPaise < requiredCashPaise) {
        throw new Error(
          `Insufficient cash tendered: received ${tenderedPaise} paise for payable total ${requiredCashPaise} paise.`
        );
      }
      validatedTenderedPaise = tenderedPaise;
      validatedChangePaise = calculateCashChangePaise(tenderedPaise, requiredCashPaise);
    } else if (changePaise !== undefined) {
      validatedChangePaise = changePaise;
    }
  }

  const completedDate =
    completedAtOverride !== undefined
      ? completedAtOverride instanceof Date
        ? completedAtOverride
        : new Date(completedAtOverride)
      : new Date();
  const safeCompletedDate = Number.isFinite(completedDate.getTime())
    ? completedDate
    : new Date();
  const now = safeCompletedDate.toISOString();
  const businessDate = resolveBusinessDate(safeCompletedDate);
  const { cgstPaise, sgstPaise } = calculateTaxSplitPaise(order.taxPreviewPaise);

  return {
    ...order,
    status: 'COMPLETED',
    paymentStatus: 'PAID',
    paymentMethod: method,
    tenderedPaise: hasCashTender ? validatedTenderedPaise : undefined,
    changePaise: hasCashTender ? validatedChangePaise : undefined,
    ...(paymentMeta?.upiUtr !== undefined ? { upiUtr: paymentMeta.upiUtr } : {}),
    ...(paymentMeta?.payments ? { payments: paymentMeta.payments } : {}),
    completedAt: now,
    updatedAt: now,
    cgstPaise,
    sgstPaise,
    businessDate,
    originalPayment: {
      totalPaise: order.totalPaise,
      method,
      tenderedPaise: hasCashTender ? validatedTenderedPaise : undefined,
      changePaise: hasCashTender ? validatedChangePaise : undefined,
      paidAt: now,
    },
  };
}

/**
 * Backward compatibility helper for Phase 1 tests.
 */
export function createCompletedOrder(params: {
  items: POSCartItem[];
  subtotalPaise: number;
  discountPaise: number;
  taxPreviewPaise: number;
  totalPayablePaise: number;
  serviceType: ServiceType;
  paymentMethod: 'cash' | 'upi' | 'card';
  tenderedPaise?: number;
  changePaise?: number;
}): CompletedOrder {
  if (!params.items || params.items.length === 0) {
    throw new Error('Cannot create an order with an empty cart');
  }

  const { tokenNumber, tokenDisplay } = getNextToken();

  return {
    tokenNumber,
    tokenDisplay,
    timestamp: new Date(),
    items: [...params.items],
    subtotalPaise: params.subtotalPaise,
    discountPaise: params.discountPaise,
    taxPreviewPaise: params.taxPreviewPaise,
    totalPayablePaise: params.totalPayablePaise,
    serviceType: params.serviceType,
    paymentMethod: params.paymentMethod,
    tenderedPaise: params.tenderedPaise,
    changePaise: params.changePaise,
  };
}
