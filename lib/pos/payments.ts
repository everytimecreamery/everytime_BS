/**
 * Everytime Creamery — Shared Payment Normalization, Validation & Fingerprint Helpers
 * (Revision 6)
 *
 * Single source of truth for normalizing and validating payment tenders (single or split)
 * across client UI, Server Actions, and PostgreSQL checkout authorization binding.
 *
 * Security invariants:
 * - All monetary amounts are strictly positive integer paise.
 * - Payment methods are strictly limited to 'cash' | 'upi' | 'card'.
 * - UPI UTR is permitted ONLY on 'upi' tenders (rejected on 'cash'/'card'), trimmed,
 *   bounded to 100 chars, and stripped of control characters.
 * - Canonical sorting guarantees deterministic comparison and hashing across client/server
 *   while ensuring ANY mutation to method, split allocation, tender count, or UPI UTR
 *   produces a distinct fingerprint and invalidates live checkout authorization tokens.
 */

import type { PaymentMethod, PosOrder } from '@/lib/pos/order';
import type { POSCartItem } from '@/lib/pos/cart';

export type CanonicalPaymentMethod = 'cash' | 'upi' | 'card';

export interface PaymentTenderInput {
  method: CanonicalPaymentMethod | PaymentMethod | string;
  amountPaise: number;
  upiUtr?: string | null;
}

export interface NormalizedPaymentTender {
  method: CanonicalPaymentMethod;
  amount_paise: number;
  upi_utr: string | null;
}

export interface PaymentNormalizationResult {
  valid: boolean;
  payments: NormalizedPaymentTender[];
  totalPaise: number;
  error?: string;
}

const MAX_SPLIT_PAYMENT_TENDERS = 20;
const MAX_UPI_UTR_LENGTH = 100;

const ALLOWED_METHODS = new Set<CanonicalPaymentMethod>(['cash', 'upi', 'card']);

/**
 * Normalizes a payment method string to lowercase canonical form.
 */
function normalizePaymentMethod(
  method: string | null | undefined
): CanonicalPaymentMethod | null {
  if (typeof method !== 'string') return null;
  const cleaned = method.trim().toLowerCase() as CanonicalPaymentMethod;
  return ALLOWED_METHODS.has(cleaned) ? cleaned : null;
}

/**
 * Validates and normalizes an optional UPI UTR reference string.
 * Rejects control characters and values exceeding MAX_UPI_UTR_LENGTH.
 */
export function normalizeUpiUtr(
  utr: string | null | undefined
): { valid: boolean; value: string | null; error?: string } {
  if (utr === null || utr === undefined) {
    return { valid: true, value: null };
  }
  if (typeof utr !== 'string') {
    return { valid: false, value: null, error: 'UPI UTR must be a string.' };
  }
  const trimmed = utr.trim();
  if (!trimmed) {
    return { valid: true, value: null };
  }
  if (trimmed.length > MAX_UPI_UTR_LENGTH) {
    return {
      valid: false,
      value: null,
      error: `UPI UTR must be ${MAX_UPI_UTR_LENGTH} characters or fewer.`,
    };
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return {
      valid: false,
      value: null,
      error: 'UPI UTR contains invalid control characters.',
    };
  }
  return { valid: true, value: trimmed };
}

/**
 * Canonical deterministic comparator for normalized payment tenders.
 * Matches SQL ORDER BY (method ASC, amount_paise ASC, COALESCE(upi_utr, '') ASC).
 */
function compareNormalizedPayments(
  a: NormalizedPaymentTender,
  b: NormalizedPaymentTender
): number {
  if (a.method !== b.method) {
    return a.method < b.method ? -1 : 1;
  }
  if (a.amount_paise !== b.amount_paise) {
    return a.amount_paise - b.amount_paise;
  }
  const utrA = a.upi_utr ?? '';
  const utrB = b.upi_utr ?? '';
  if (utrA !== utrB) {
    return utrA < utrB ? -1 : 1;
  }
  return 0;
}

/**
 * Normalizes and validates a single or split payment tender list against the expected order total.
 */
export function normalizeAndValidatePayments(
  rawPayments: PaymentTenderInput[] | undefined | null,
  fallbackMethod: PaymentMethod | CanonicalPaymentMethod | undefined,
  expectedTotalPaise: number,
  fallbackUpiUtr?: string | null
): PaymentNormalizationResult {
  if (!Number.isInteger(expectedTotalPaise) || expectedTotalPaise <= 0) {
    return {
      valid: false,
      payments: [],
      totalPaise: 0,
      error: 'Order total must be greater than ₹0. Complimentary orders are not supported.',
    };
  }

  const sourceList: PaymentTenderInput[] =
    Array.isArray(rawPayments) && rawPayments.length > 0
      ? rawPayments
      : fallbackMethod
        ? [
            {
              method: fallbackMethod,
              amountPaise: expectedTotalPaise,
              upiUtr: fallbackUpiUtr ?? null,
            },
          ]
        : [];

  if (sourceList.length === 0) {
    return {
      valid: false,
      payments: [],
      totalPaise: 0,
      error: 'Payment validation failed: At least one payment tender is required.',
    };
  }

  if (sourceList.length > MAX_SPLIT_PAYMENT_TENDERS) {
    return {
      valid: false,
      payments: [],
      totalPaise: 0,
      error: `Payment validation failed: Too many split payment tenders (max ${MAX_SPLIT_PAYMENT_TENDERS}).`,
    };
  }

  const normalized: NormalizedPaymentTender[] = [];
  let sumPaise = 0;

  for (const entry of sourceList) {
    if (!entry || typeof entry !== 'object') {
      return {
        valid: false,
        payments: [],
        totalPaise: 0,
        error: 'Payment validation failed: Each payment tender must be an object.',
      };
    }

    const method = normalizePaymentMethod(entry.method);
    if (!method) {
      return {
        valid: false,
        payments: [],
        totalPaise: 0,
        error: `Invalid payment method: ${String(entry.method)}`,
      };
    }

    if (
      typeof entry.amountPaise !== 'number' ||
      !Number.isInteger(entry.amountPaise) ||
      entry.amountPaise <= 0
    ) {
      return {
        valid: false,
        payments: [],
        totalPaise: 0,
        error: 'Each payment tender must be a positive integer in paise.',
      };
    }

    const utrCheck = normalizeUpiUtr(entry.upiUtr);
    if (!utrCheck.valid) {
      return {
        valid: false,
        payments: [],
        totalPaise: 0,
        error: utrCheck.error || 'Invalid UPI UTR.',
      };
    }

    if (method !== 'upi' && utrCheck.value !== null) {
      return {
        valid: false,
        payments: [],
        totalPaise: 0,
        error: `UPI UTR is only permitted on UPI payment tenders, not ${method.toUpperCase()}.`,
      };
    }

    sumPaise += entry.amountPaise;
    normalized.push({
      method,
      amount_paise: entry.amountPaise,
      upi_utr: method === 'upi' ? utrCheck.value : null,
    });
  }

  if (sumPaise !== expectedTotalPaise) {
    return {
      valid: false,
      payments: [],
      totalPaise: sumPaise,
      error: `Payment total (${sumPaise} paise) does not match order total (${expectedTotalPaise} paise).`,
    };
  }

  const canonical = [...normalized].sort(compareNormalizedPayments);

  return {
    valid: true,
    payments: canonical,
    totalPaise: sumPaise,
  };
}

/**
 * Deterministic client-side fingerprint binding order identity, session, terminal,
 * staff attribution, cart items, discount, and normalized payment breakdown (including
 * payment method, split allocations, and UPI UTR).
 *
 * Used strictly for local in-memory live checkout token invalidation; authoritative
 * cryptographic binding is always verified inside PostgreSQL.
 */
export function computeCheckoutBindingFingerprint(params: {
  orderId: string;
  terminalId?: string | null;
  billingSessionId?: string | null;
  staffMemberId?: string | null;
  items: Pick<
    POSCartItem,
    'productId' | 'variantId' | 'addOnId' | 'quantity' | 'unitPricePaise'
  >[];
  discountPercent: number;
  discountType?: string | null;
  discountReason?: string | null;
  subtotalPaise: number;
  totalPaise: number;
  payments: NormalizedPaymentTender[];
}): string {
  const canonicalItems = [...params.items]
    .map((it) => ({
      menu_item_id: String(it.productId || '').trim(),
      variant_id: it.variantId ? String(it.variantId).trim() : null,
      addon_id: it.addOnId ? String(it.addOnId).trim() : null,
      quantity: it.quantity,
      unit_price_paise: it.unitPricePaise,
    }))
    .sort((a, b) => {
      const keyA = `${a.menu_item_id}|${a.variant_id ?? ''}|${a.addon_id ?? ''}|${a.unit_price_paise}|${a.quantity}`;
      const keyB = `${b.menu_item_id}|${b.variant_id ?? ''}|${b.addon_id ?? ''}|${b.unit_price_paise}|${b.quantity}`;
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
    });

  const canonicalPayments = [...params.payments].sort(compareNormalizedPayments);
  const discountBasisPoints = Math.floor((params.discountPercent || 0) * 100 + 0.5);

  return JSON.stringify({
    order_id: params.orderId,
    terminal_id: params.terminalId ?? null,
    billing_session_id: params.billingSessionId ?? null,
    staff_member_id: params.staffMemberId ?? null,
    items: canonicalItems,
    discount_basis_points: discountBasisPoints,
    discount_type: discountBasisPoints > 0 ? params.discountType || 'PERCENTAGE' : null,
    discount_reason: params.discountReason?.trim() || null,
    subtotal_paise: params.subtotalPaise,
    total_paise: params.totalPaise,
    payments: canonicalPayments,
  });
}

/**
 * Convenience helper to compute a checkout binding fingerprint directly from a PosOrder
 * and normalized payments.
 */
export function computeOrderCheckoutFingerprint(
  order: PosOrder,
  payments: NormalizedPaymentTender[],
  context: {
    terminalId?: string | null;
    billingSessionId?: string | null;
    staffMemberId?: string | null;
  }
): string {
  return computeCheckoutBindingFingerprint({
    orderId: order.id,
    terminalId: context.terminalId ?? order.terminalId ?? null,
    billingSessionId: context.billingSessionId ?? order.billingSessionId ?? null,
    staffMemberId: context.staffMemberId ?? order.staffMemberId ?? null,
    items: order.items,
    discountPercent: order.discount?.percent ?? 0,
    discountType: (order.discount?.percent ?? 0) > 0 ? 'PERCENTAGE' : null,
    discountReason: null,
    subtotalPaise: order.subtotalPaise,
    totalPaise: order.totalPaise,
    payments,
  });
}

export interface OrderPaymentTenderSummary {
  method: CanonicalPaymentMethod;
  label: PaymentMethod;
  amountPaise: number;
  upiUtr: string | null;
}

export interface OrderPaymentSummary {
  isSplit: boolean;
  label: string;
  tenders: OrderPaymentTenderSummary[];
  primaryUpiUtr: string | null;
  upiUtrs: string[];
  hasCash: boolean;
  cashAllocatedPaise: number;
}

/**
 * Normalizes payment tender metadata across legacy single-method fields (`paymentMethod`, `upiUtr`)
 * and multi-tender split records (`payments`) for consistent receipt, cart, and history rendering.
 */
export function getOrderPaymentSummary(
  order: Pick<PosOrder, 'paymentMethod' | 'totalPaise' | 'upiUtr' | 'payments'>
): OrderPaymentSummary {
  const fallbackUtr =
    typeof order.upiUtr === 'string' && order.upiUtr.trim().length > 0 ? order.upiUtr.trim() : null;

  let tenders: OrderPaymentTenderSummary[];
  if (Array.isArray(order.payments) && order.payments.length > 0) {
    tenders = order.payments.map((p) => {
      const normalizedMethod: CanonicalPaymentMethod =
        p.method === 'upi' || p.method === 'card' ? p.method : 'cash';
      const ut =
        normalizedMethod === 'upi' && typeof p.upiUtr === 'string' && p.upiUtr.trim().length > 0
          ? p.upiUtr.trim()
          : null;
      return {
        method: normalizedMethod,
        label: normalizedMethod.toUpperCase() as PaymentMethod,
        amountPaise: typeof p.amountPaise === 'number' && Number.isFinite(p.amountPaise) ? p.amountPaise : 0,
        upiUtr: ut,
      };
    });
    if (tenders.length === 1 && tenders[0].method === 'upi' && !tenders[0].upiUtr && fallbackUtr) {
      tenders[0] = { ...tenders[0], upiUtr: fallbackUtr };
    }
  } else {
    const rawMethod = (order.paymentMethod || 'CASH').toUpperCase();
    const normalizedMethod: CanonicalPaymentMethod =
      rawMethod === 'UPI' ? 'upi' : rawMethod === 'CARD' ? 'card' : 'cash';
    tenders = [
      {
        method: normalizedMethod,
        label: normalizedMethod.toUpperCase() as PaymentMethod,
        amountPaise: order.totalPaise || 0,
        upiUtr: normalizedMethod === 'upi' ? fallbackUtr : null,
      },
    ];
  }

  const isSplit = tenders.length > 1;
  const uniqueLabels = Array.from(new Set(tenders.map((t) => t.label)));
  const label = isSplit
    ? `SPLIT (${(uniqueLabels.length > 1 ? uniqueLabels : tenders.map((t) => t.label)).join(' + ')})`
    : tenders[0].label;

  const upiUtrs = Array.from(
    new Set(
      tenders
        .map((t) => t.upiUtr)
        .filter((ut): ut is string => typeof ut === 'string' && ut.length > 0)
    )
  );
  if (upiUtrs.length === 0 && fallbackUtr && tenders.some((t) => t.method === 'upi')) {
    upiUtrs.push(fallbackUtr);
  }

  const hasCash = tenders.some((t) => t.method === 'cash');
  const cashAllocatedPaise = tenders
    .filter((t) => t.method === 'cash')
    .reduce((sum, t) => sum + t.amountPaise, 0);

  return {
    isSplit,
    label,
    tenders,
    primaryUpiUtr: upiUtrs[0] ?? null,
    upiUtrs,
    hasCash,
    cashAllocatedPaise,
  };
}
