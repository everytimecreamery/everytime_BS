/**
 * Everytime Creamery — Direct Supabase Order Service
 *
 * Persists completed POS orders through the authenticated server action
 * (`submitOrderAction` -> PostgreSQL `complete_pos_checkout` RPC) so cashier
 * identity, catalog pricing, GST calculation, and payment validation are
 * enforced atomically on the server.
 */

import { supabase } from '@/lib/supabase/client';
import {
  prepareLiveCheckoutAction,
  submitOrderAction,
  syncOfflineOrderAction,
  recoverManualReviewOrderAction,
  getStaffOrdersAction,
  lookupOrderSyncStatusAction,
  getFinalizedSalesSummaryAction,
  correctPaymentMethodAction,
  updateOrderAction,
  type ActionErrorCode,
  type StaffOrdersQueryOptions,
  type LiveCheckoutSubmissionMode,
  type ManualReviewRecoveryContextInput,
  type SplitPaymentTenderInput,
} from '@/app/actions/orders';
import { PosOrder, PaymentMethod, OrderSyncErrorKind } from '@/lib/pos/order';

export interface PrepareLiveCheckoutResult {
  success: boolean;
  token?: string;
  payloadHash?: string;
  expiresAt?: string;
  serverNow?: string;
  businessDate?: string;
  totalPaise?: number;
  data?: { authorization_id?: string | null;[key: string]: unknown };
  error?: string;
}

export interface FinalizedSalesSummary {
  store_id: string;
  start_date: string;
  end_date: string;
  current_business_date: string;
  server_now: string;
  finalized_sales: {
    order_count: number;
    gross_sales_paise: number;
    discount_paise: number;
    taxable_sales_paise: number;
    tax_paise: number;
    cgst_paise: number;
    sgst_paise: number;
    net_sales_paise: number;
    average_order_value_paise: number;
  };
  finalized_payments: {
    cash_paise: number;
    upi_paise: number;
    card_paise: number;
    total_collected_paise: number;
    payment_count: number;
  };
  pending_offline_review: {
    pending_count: number;
    pending_total_paise: number;
    rejected_count: number;
    rejected_total_paise: number;
    excluded_from_finalized_sales: boolean;
  };
  daily_breakdown: Array<Record<string, unknown>>;
}

export interface PushOrderResult {
  success: boolean;
  orderId?: string;
  data?: any;
  delayedReview?: boolean;
  reviewStatus?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
  rejectionReason?: string | null;
  error?: string;
  errorCode?: ActionErrorCode;
}

const HTTP_TRANSIENT_GATEWAY_STATUS_REGEX =
  /(?:^50[234](?:$|[\s:.,)-])|\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[:\s]+|error[:\s]+|code[:\s]+)50[234]\b|\b502\b.*\bgateway\b|\b503\b.*\bunavailable\b|\b504\b.*\b(?:gateway|timeout)\b)/i;

export function classifySyncError(errorMessage?: string): OrderSyncErrorKind {
  const msg = (errorMessage || '').toLowerCase();
  if (
    msg.includes('awaiting owner review') ||
    msg.includes('pending_owner_review')
  ) {
    return 'delayed_review';
  }
  if (msg.includes('owner rejected') || msg.includes('has already been rejected')) {
    return 'rejected';
  }
  if (
    msg.includes('billing session inactive') ||
    msg.includes('billing is currently stopped') ||
    msg.includes('billing session attribution required') ||
    msg.includes('billing session attribution mismatch') ||
    msg.includes('does not belong to terminal') ||
    msg.includes('does not belong to store') ||
    msg.includes('live checkout authorization') ||
    msg.includes('checkout authorization token') ||
    msg.includes('offline order synchronization cannot carry') ||
    msg.includes('upi utr') ||
    msg.includes('payload') && msg.includes('tamper')
  ) {
    return 'validation';
  }
  if (
    msg.includes('validation') ||
    msg.includes('invalid input syntax for type uuid') ||
    msg.includes('invalid order id format') ||
    msg.includes('price manipulation') ||
    msg.includes('total manipulation') ||
    msg.includes('price mismatch') ||
    msg.includes('price changed') ||
    msg.includes('archived') ||
    msg.includes('currently unavailable') ||
    msg.includes('sold out') ||
    msg.includes('does not exist') ||
    msg.includes('payment validation') ||
    msg.includes('insufficient cash') ||
    msg.includes('cash tendered') ||
    msg.includes('cash change mismatch') ||
    msg.includes('100% discount') ||
    msg.includes('complimentary') ||
    msg.includes('discount percentage') ||
    msg.includes('financial audit violation') ||
    msg.includes('order total must be greater') ||
    msg.includes('at least one order item') ||
    msg.includes('invalid payment method') ||
    msg.includes('invalid catalog price') ||
    msg.includes('variant selection is required') ||
    msg.includes('not valid for') ||
    msg.includes('belongs to a different menu item')
  ) {
    return 'validation';
  }
  if (
    msg.includes('manual-review recovery denied') ||
    msg.includes('only the original cashier') ||
    msg.includes('cashier impersonation') ||
    msg.includes('cashier attribution') ||
    msg.includes('attribution does not match') ||
    (msg.includes('does not match existing') && msg.includes('attribution')) ||
    msg.includes('belongs to another store') ||
    msg.includes('belongs to a different store') ||
    (msg.includes('does not belong to') && msg.includes('store')) ||
    msg.includes('not assigned to a store') ||
    msg.includes('active staff or owner profile is required') ||
    msg.includes('cross-store') ||
    msg.includes('store assignment missing') ||
    msg.includes('original billing session') ||
    msg.includes('billing session does not exist') ||
    msg.includes('billing session not found') ||
    msg.includes('ineligible') ||
    msg.includes('cannot be recovered') ||
    msg.includes('not eligible for') ||
    msg.includes('forbidden:')
  ) {
    return 'validation';
  }
  if (
    msg.includes('authentication required') ||
    msg.includes('unauthorized') ||
    msg.includes('session expired') ||
    msg.includes('invalid session') ||
    msg.includes('staff session') ||
    msg.includes('staff authentication session') ||
    msg.includes('authentication session') ||
    msg.includes('jwt') ||
    msg.includes('not signed in') ||
    msg.includes('login required')
  ) {
    return 'auth_expired';
  }
  if (
    msg.includes('failed to fetch') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('offline') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('etimedout') ||
    msg.includes('abort') ||
    msg.includes('connection') ||
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('enotfound') ||
    msg.includes('load failed') ||
    msg.includes('socket') ||
    msg.includes('bad gateway') ||
    msg.includes('gateway timeout') ||
    msg.includes('service unavailable') ||
    HTTP_TRANSIENT_GATEWAY_STATUS_REGEX.test(msg)
  ) {
    return 'network';
  }
  if (msg.includes('unavailable')) {
    return 'validation';
  }
  return 'unknown';
}

/**
 * Prepares a short-lived, payment-bound live checkout authorization token on the server.
 * Tokens are returned for in-memory storage only and must never be persisted to localStorage.
 */
export async function prepareLiveCheckout(
  order: PosOrder,
  method: PaymentMethod,
  tenderedPaise?: number,
  changePaise?: number,
  payments?: SplitPaymentTenderInput[],
  options?: {
    upiUtr?: string | null;
    terminalId?: string | null;
    billingSessionId?: string | null;
    staffMemberId?: string | null;
    ttlSeconds?: number;
  }
): Promise<PrepareLiveCheckoutResult> {
  try {
    const result = await prepareLiveCheckoutAction({
      order,
      method,
      tenderedPaise,
      changePaise,
      payments,
      ...(options?.upiUtr !== undefined ? { upiUtr: options.upiUtr } : {}),
      ...(options?.terminalId !== undefined ? { terminalId: options.terminalId } : {}),
      ...(options?.billingSessionId !== undefined
        ? { billingSessionId: options.billingSessionId }
        : {}),
      ...(options?.staffMemberId !== undefined ? { staffMemberId: options.staffMemberId } : {}),
      ...(options?.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
    });

    if (!result.success) {
      return { success: false, error: result.error };
    }

    const data = result.data;
    return {
      success: true,
      token: data?.live_checkout_token,
      payloadHash: data?.payload_hash,
      expiresAt: data?.expires_at,
      serverNow: data?.server_now,
      businessDate: data?.business_date,
      totalPaise: data?.total_paise,
      data,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to prepare live checkout authorization',
    };
  }
}

/**
 * Pushes a completed POS order through the authenticated server-side checkout
 * pipeline (`submitOrderAction` -> `complete_pos_checkout` RPC).
 */
export async function pushOrderToDatabase(
  order: PosOrder,
  method: PaymentMethod,
  tenderedPaise?: number,
  changePaise?: number,
  payments?: SplitPaymentTenderInput[],
  options?: {
    upiUtr?: string | null;
    terminalId?: string | null;
    billingSessionId?: string | null;
    staffMemberId?: string | null;
    liveCheckoutToken?: string | null;
    submissionMode?: LiveCheckoutSubmissionMode;
  }
): Promise<PushOrderResult> {
  try {
    const result = await submitOrderAction({
      order,
      method,
      tenderedPaise,
      changePaise,
      payments,
      ...(options?.upiUtr !== undefined ? { upiUtr: options.upiUtr } : {}),
      ...(options?.terminalId !== undefined ? { terminalId: options.terminalId } : {}),
      ...(options?.billingSessionId !== undefined
        ? { billingSessionId: options.billingSessionId }
        : {}),
      ...(options?.staffMemberId !== undefined ? { staffMemberId: options.staffMemberId } : {}),
      ...(options?.liveCheckoutToken !== undefined
        ? { liveCheckoutToken: options.liveCheckoutToken }
        : {}),
      ...(options?.submissionMode !== undefined
        ? { submissionMode: options.submissionMode }
        : {}),
    });

    if (!result.success) {
      console.error('[pushOrderToDatabase] Server checkout error:', result.error);
      return { success: false, error: result.error };
    }

    const data = result.data;
    const isDelayed =
      Boolean(data?.delayed_review) ||
      data?.status === 'PENDING_OWNER_REVIEW' ||
      data?.review_status === 'PENDING_REVIEW' ||
      data?.review_status === 'REJECTED';

    return {
      success: true,
      orderId: data?.order_id || data?.orderId || order.id,
      data,
      delayedReview: isDelayed,
      reviewStatus: data?.review_status,
      rejectionReason: data?.rejection_reason ?? null,
    };
  } catch (err: any) {
    console.error('[pushOrderToDatabase] Unexpected exception:', err);
    return {
      success: false,
      error: err?.message || 'Failed to push order to database',
    };
  }
}

/**
 * Strictly separated offline order synchronization client helper.
 * Never submits a live checkout authorization token and routes fail-closed
 * to Owner review on the database layer.
 */
export async function syncOfflineOrderToDatabase(
  order: PosOrder,
  method: PaymentMethod,
  tenderedPaise?: number,
  changePaise?: number,
  payments?: SplitPaymentTenderInput[],
  options?: {
    upiUtr?: string | null;
    terminalId?: string | null;
    billingSessionId?: string | null;
    staffMemberId?: string | null;
  }
): Promise<PushOrderResult> {
  try {
    const result = await syncOfflineOrderAction({
      order,
      method,
      tenderedPaise,
      changePaise,
      payments,
      ...(options?.upiUtr !== undefined ? { upiUtr: options.upiUtr } : {}),
      ...(options?.terminalId !== undefined ? { terminalId: options.terminalId } : {}),
      ...(options?.billingSessionId !== undefined
        ? { billingSessionId: options.billingSessionId }
        : {}),
      ...(options?.staffMemberId !== undefined ? { staffMemberId: options.staffMemberId } : {}),
    });

    if (!result.success) {
      return { success: false, error: result.error };
    }

    const data = result.data;
    const isDelayed =
      Boolean(data?.delayed_review) ||
      data?.status === 'PENDING_OWNER_REVIEW' ||
      data?.review_status === 'PENDING_REVIEW' ||
      data?.review_status === 'REJECTED';

    return {
      success: true,
      orderId: data?.order_id || data?.orderId || order.id,
      data,
      delayedReview: isDelayed,
      reviewStatus: data?.review_status,
      rejectionReason: data?.rejection_reason ?? null,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to sync offline order to database',
    };
  }
}

/**
 * Controlled manual-review recovery wrapper delegating strictly to the
 * server-authorized `recoverManualReviewOrderAction`.
 */
export async function recoverManualReviewOrderInDatabase(
  order: PosOrder,
  method: PaymentMethod,
  tenderedPaise?: number,
  changePaise?: number,
  payments?: SplitPaymentTenderInput[],
  options?: {
    upiUtr?: string | null;
    terminalId?: string | null;
    billingSessionId?: string | null;
    storeId?: string | null;
    cashierId?: string | null;
    staffMemberId?: string | null;
    recoveryContext?: ManualReviewRecoveryContextInput;
  }
): Promise<PushOrderResult> {
  try {
    if (typeof recoverManualReviewOrderAction !== 'function') {
      return {
        success: false,
        error: 'Manual-review recovery action unavailable.',
      };
    }

    const result = await recoverManualReviewOrderAction({
      order,
      method,
      tenderedPaise,
      changePaise,
      payments,
      ...(options?.upiUtr !== undefined ? { upiUtr: options.upiUtr } : {}),
      ...(options?.terminalId !== undefined
        ? { terminalId: options.terminalId }
        : {}),
      ...(options?.billingSessionId !== undefined
        ? { billingSessionId: options.billingSessionId }
        : {}),
      ...(options?.storeId !== undefined ? { storeId: options.storeId } : {}),
      ...(options?.cashierId !== undefined
        ? { cashierId: options.cashierId }
        : {}),
      ...(options?.staffMemberId !== undefined
        ? { staffMemberId: options.staffMemberId }
        : {}),
      ...(options?.recoveryContext !== undefined
        ? { recoveryContext: options.recoveryContext }
        : {}),
    });

    if (!result.success) {
      return {
        success: false,
        error: result.error,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      };
    }

    const data = result.data;
    const isApproved = data?.review_status === 'APPROVED';
    const isDelayed =
      !isApproved &&
      (Boolean(data?.delayed_review) ||
        data?.status === 'PENDING_OWNER_REVIEW' ||
        data?.review_status === 'PENDING_REVIEW' ||
        data?.review_status === 'REJECTED');

    return {
      success: true,
      orderId: data?.order_id || data?.orderId || order.id,
      data,
      delayedReview: isDelayed,
      reviewStatus: data?.review_status,
      rejectionReason: data?.rejection_reason ?? null,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to recover manual-review order.',
    };
  }
}

export interface LookupOrderSyncStatusResult {
  success: boolean;
  found: boolean;
  location?: 'orders' | 'delayed_offline_orders';
  status?: string;
  reviewStatus?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
  rejectionReason?: string | null;
  data?: Record<string, unknown>;
  error?: string;
  errorCode?: ActionErrorCode;
}

/**
 * Queries the backend by stable idempotency key (order.id) before retrying
 * after an uncertain timeout so an already-committed order is recovered directly.
 */
export async function lookupOrderSyncStatus(
  orderId: string
): Promise<LookupOrderSyncStatusResult> {
  try {
    if (typeof lookupOrderSyncStatusAction !== 'function') {
      return { success: false, found: false, error: 'Lookup action unavailable.' };
    }
    const res = await lookupOrderSyncStatusAction(orderId);
    if (!res.success) {
      return {
        success: false,
        found: false,
        error: res.error,
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      };
    }
    const data = (res.data || {}) as Record<string, unknown>;
    return {
      success: true,
      found: Boolean(data.found),
      location:
        data.location === 'orders' || data.location === 'delayed_offline_orders'
          ? data.location
          : undefined,
      status: typeof data.status === 'string' ? data.status : undefined,
      reviewStatus:
        data.review_status === 'PENDING_REVIEW' ||
        data.review_status === 'APPROVED' ||
        data.review_status === 'REJECTED'
          ? data.review_status
          : undefined,
      rejectionReason:
        typeof data.rejection_reason === 'string' ? data.rejection_reason : null,
      data,
    };
  } catch (err: unknown) {
    return {
      success: false,
      found: false,
      error: err instanceof Error ? err.message : 'Order status lookup failed',
    };
  }
}

/**
 * Fetches completed orders from Supabase with optional server-side filtering.
 * Filtering is applied by the authenticated server action (store-scoped).
 */
export async function fetchOrdersFromDatabaseWithStatus(
  options?: StaffOrdersQueryOptions
): Promise<{
  orders: PosOrder[];
  error?: string;
  authExpired?: boolean;
  hasMore?: boolean;
  nextOffset?: number | null;
  searchTruncated?: boolean;
}> {
  try {
    let data: any[] | null = null;
    let queryError: { message: string } | null = null;
    let meta: { has_more: boolean; next_offset: number | null; search_truncated: boolean } | null =
      null;

    if (typeof getStaffOrdersAction === 'function') {
      try {
        const actionRes = options
          ? await getStaffOrdersAction(options)
          : await getStaffOrdersAction();
        if (actionRes?.success && Array.isArray(actionRes.data)) {
          data = actionRes.data;
          meta = actionRes.meta ?? null;
        } else if (actionRes && !actionRes.success && actionRes.error) {
          queryError = { message: actionRes.error };
        }
      } catch {
        // Fallback to direct Supabase query in test/mock environments
      }
    }

    if (!data && !queryError) {
      let fallbackQuery = supabase
        .from('orders')
        .select(
          `
        *,
        order_items (*),
        payments (*)
      `
        )
        .eq('status', 'COMPLETED');
      if (options?.startDate) {
        fallbackQuery = fallbackQuery.gte('business_date', options.startDate);
      }
      if (options?.endDate) {
        fallbackQuery = fallbackQuery.lte('business_date', options.endDate);
      }
      const orderedFallback = fallbackQuery
        .order('client_completed_at', { ascending: false })
        .order('id', { ascending: false });
      const limit = typeof options?.limit === 'number' ? options.limit : 200;
      const offset = typeof options?.offset === 'number' ? options.offset : 0;
      const res = await orderedFallback.range(offset, offset + limit);
      const rows = res.data || [];
      const hasMore = rows.length > limit;
      data = hasMore ? rows.slice(0, limit) : rows;
      meta = {
        has_more: hasMore,
        next_offset: hasMore ? offset + limit : null,
        search_truncated: false,
      };
      queryError = res.error;
    }

    if (queryError) {
      console.warn('[fetchOrdersFromDatabase] Query error:', queryError);
      const kind = classifySyncError(queryError.message);
      return {
        orders: [],
        error: queryError.message,
        authExpired: kind === 'auth_expired',
      };
    }

    if (!data) {
      return {
        orders: [],
        hasMore: false,
        nextOffset: null,
        searchTruncated: false,
      };
    }

    const orders: PosOrder[] = data.map((rec: any) => {
      const normalizedPayments: Array<{
        method: 'cash' | 'upi' | 'card';
        amountPaise: number;
        upiUtr: string | null;
      }> = Array.isArray(rec.payments)
          ? rec.payments.map((p: any) => {
            const rawMethod = typeof p.method === 'string' ? p.method.toLowerCase() : 'cash';
            const method: 'cash' | 'upi' | 'card' =
              rawMethod === 'upi' || rawMethod === 'card' ? rawMethod : 'cash';
            return {
              method,
              amountPaise: typeof p.amount_paise === 'number' ? p.amount_paise : 0,
              upiUtr: p.upi_utr ?? null,
            };
          })
          : [];
      const primaryMethod =
        (normalizedPayments[0]?.method?.toUpperCase() as 'CASH' | 'UPI' | 'CARD' | undefined) || 'CASH';
      const primaryUpiUtr =
        normalizedPayments.find((p) => p.method === 'upi' && typeof p.upiUtr === 'string' && p.upiUtr.length > 0)
          ?.upiUtr ?? null;

      const discountPercent =
        rec.discount_type === 'PERCENTAGE'
          ? Math.round((rec.discount_paise / (rec.subtotal_paise || 1)) * 100)
          : 0;
      const discountType: PosOrder['discount']['type'] =
        discountPercent === 5
          ? 'percent_5'
          : discountPercent === 10
            ? 'percent_10'
            : discountPercent > 0
              ? 'custom'
              : 'none';

      return {
        id: rec.id,
        token: rec.token_terminal
          ? `${rec.token_terminal}-${rec.token_seq.toString().padStart(3, '0')}`
          : `#${rec.token_seq.toString().padStart(3, '0')}`,
        status: 'COMPLETED',
        syncStatus: 'SYNCED',
        lifecycleState: 'COMPLETED',
        syncError: null,
        syncRequiresAuth: false,
        syncedAt: rec.server_received_at || rec.client_completed_at,
        storeId: rec.store_id ?? null,
        terminalId: rec.terminal_id ?? null,
        billingSessionId: rec.billing_session_id ?? null,
        cashierId: rec.cashier_id ?? null,
        staffMemberId: rec.staff_member_id ?? null,
        items: (rec.order_items || []).map((it: any) => ({
          lineId: it.id,
          productId: it.menu_item_id || it.id,
          productName: it.product_name,
          variantId: it.variant_label || undefined,
          variantLabel: it.variant_label || undefined,
          addOnId: it.addon_label || undefined,
          addOnLabel: it.addon_label || undefined,
          unitPricePaise: (it.unit_price_paise || 0) + (it.addon_price_paise || 0),
          quantity: it.quantity,
          lineTotalPaise: it.total_price_paise,
          totalPricePaise: it.total_price_paise,
        })),
        subtotalPaise: rec.subtotal_paise,
        discountPaise: rec.discount_paise,
        taxPreviewPaise: rec.tax_paise,
        cgstPaise: rec.cgst_paise,
        sgstPaise: rec.sgst_paise,
        totalPaise: rec.total_paise,
        totalPayablePaise: rec.total_paise,
        totalQuantity: (rec.order_items || []).reduce((sum: number, item: any) => sum + item.quantity, 0),
        discount: {
          type: discountType,
          percent: discountPercent,
        },
        taxConfig: { ratePercent: 5, isProvisional: true },
        paymentStatus: 'PAID',
        paymentMethod: primaryMethod,
        upiUtr: primaryUpiUtr,
        payments: normalizedPayments.length > 0 ? normalizedPayments : undefined,
        createdAt: rec.client_completed_at,
        updatedAt: rec.client_completed_at,
        completedAt: rec.client_completed_at,
        businessDate: rec.business_date,
      };
    });

    return {
      orders,
      hasMore: Boolean(meta?.has_more),
      nextOffset: meta?.next_offset ?? null,
      searchTruncated: Boolean(meta?.search_truncated),
    };
  } catch (err: any) {
    console.warn('[fetchOrdersFromDatabase] Exception:', err);
    return {
      orders: [],
      error: err?.message || 'Failed to fetch orders from database',
      authExpired: classifySyncError(err?.message) === 'auth_expired',
    };
  }
}

/**
 * Fetches all completed orders directly from Supabase,
 * joined with order items and payment records.
 */
export async function fetchOrdersFromDatabase(): Promise<PosOrder[]> {
  const res = await fetchOrdersFromDatabaseWithStatus();
  return res.orders;
}

export interface PaymentCorrectionEvent {
  id: string;
  payment_id: string;
  order_id: string;
  previous_method: 'cash' | 'upi' | 'card';
  new_method: 'cash' | 'upi' | 'card';
  amount_paise: number;
  reason: string;
  corrected_by: string;
  created_at: string;
}

/**
 * Controlled Owner-only payment method correction via database RPC.
 * Amount, order association, and creation timestamp remain strictly immutable;
 * records an append-only event in public.payment_corrections.
 */
export async function correctPaymentMethodInDatabase(
  paymentId: string,
  newMethod: 'cash' | 'upi' | 'card',
  reason: string
): Promise<{ success: boolean; data?: PaymentCorrectionEvent; error?: string }> {
  return correctPaymentMethodAction({
    paymentId,
    newMethod,
    reason,
  });
}

/**
 * Fetches the append-only payment method correction history for an order (Owner only).
 */
export async function fetchPaymentCorrectionsForOrder(
  orderId: string
): Promise<PaymentCorrectionEvent[]> {
  try {
    const { data, error } = await supabase
      .from('payment_corrections')
      .select('*')
      .eq('order_id', orderId)
      .order('created_at', { ascending: false });

    if (error || !data) {
      return [];
    }

    return data as PaymentCorrectionEvent[];
  } catch {
    return [];
  }
}

/**
 * Cancels or voids an unpaid pre-completion draft order with a mandatory reason.
 * Completed orders and orders with recorded payments are rejected by the database.
 */
export async function cancelUnpaidOrderInDatabase(
  orderId: string,
  status: 'CANCELLED' | 'VOID',
  reason: string
): Promise<{ success: boolean; error?: string }> {
  return updateOrderAction(orderId, {
    status,
    cancelled_reason: reason,
  });
}
