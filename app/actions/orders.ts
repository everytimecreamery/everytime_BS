'use server';

import { cookies } from 'next/headers';
import { createClient } from '@/utils/supabase/server';
import { createServerAdminClient } from '@/lib/supabase/server';
import type { Database, Json } from '@/lib/supabase/database.types';
import { requireOwner, requireStaff } from '@/lib/auth/rbac';
import { PosOrder, PaymentMethod } from '@/lib/pos/order';
import { isValidUUID } from '@/lib/utils';
import {
  normalizeAndValidatePayments,
  type PaymentTenderInput,
} from '@/lib/pos/payments';

export interface ActionResponse {
  success: boolean;
  error?: string;
  data?: any;
}

export type LiveCheckoutSubmissionMode = 'LIVE' | 'OFFLINE_SYNC';

export interface SplitPaymentTenderInput extends PaymentTenderInput {
  method: 'cash' | 'upi' | 'card' | PaymentMethod;
  amountPaise: number;
  upiUtr?: string | null;
}

interface DynamicRpcClient {
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
}

const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function validateOrderCheckoutBasics(payload: {
  order: PosOrder;
  method: PaymentMethod;
  tenderedPaise?: number;
  changePaise?: number;
  payments?: SplitPaymentTenderInput[];
  upiUtr?: string | null;
}):
  | {
      ok: true;
      discountPercent: number;
      normalizedPayments: Array<{
        method: 'cash' | 'upi' | 'card';
        amount_paise: number;
        upi_utr: string | null;
      }>;
      rpcItems: Array<{
        menu_item_id: string;
        variant_id: string | null;
        addon_id: string | null;
        quantity: number;
        expected_unit_price_paise: number;
      }>;
    }
  | { ok: false; error: string } {
  const { order, method } = payload;
  if (!order || !order.id) {
    return { ok: false, error: 'Order ID is required.' };
  }
  if (!isValidUUID(order.id)) {
    return {
      ok: false,
      error: 'Validation error: Invalid order ID format (UUID required).',
    };
  }

  if (!Array.isArray(order.items) || order.items.length === 0) {
    return { ok: false, error: 'Checkout requires at least one order item.' };
  }

  for (const item of order.items) {
    if (!item.productId) {
      return { ok: false, error: 'Each order item must reference a menu item ID.' };
    }
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      return { ok: false, error: 'Each order item must have a positive integer quantity.' };
    }
    if (!Number.isInteger(item.unitPricePaise) || item.unitPricePaise < 0) {
      return { ok: false, error: 'Invalid item unit price.' };
    }
  }

  const discountPercent = order.discount?.percent ?? 0;
  if (!Number.isFinite(discountPercent) || discountPercent < 0) {
    return { ok: false, error: 'Discount percentage must be 0 or greater.' };
  }
  if (discountPercent >= 100) {
    return {
      ok: false,
      error:
        '100% discounts (complimentary orders) are not currently supported. Discount must be less than 100%.',
    };
  }

  if (!Number.isInteger(order.totalPaise) || order.totalPaise <= 0) {
    return {
      ok: false,
      error: 'Order total must be greater than ₹0. Complimentary orders are not supported.',
    };
  }

  const paymentValidation = normalizeAndValidatePayments(
    payload.payments,
    method,
    order.totalPaise,
    payload.upiUtr ?? null
  );
  if (!paymentValidation.valid) {
    return { ok: false, error: paymentValidation.error || 'Payment validation failed.' };
  }

  const cashRequiredPaise = paymentValidation.payments
    .filter((p) => p.method === 'cash')
    .reduce((sum, p) => sum + p.amount_paise, 0);
  const hasCashPayment = cashRequiredPaise > 0;

  if (hasCashPayment && payload.tenderedPaise !== undefined) {
    if (
      typeof payload.tenderedPaise !== 'number' ||
      !Number.isInteger(payload.tenderedPaise) ||
      payload.tenderedPaise < 0
    ) {
      return {
        ok: false,
        error: 'Cash tendered amount must be a valid non-negative integer in paise.',
      };
    }
    const requiredTender = cashRequiredPaise;
    if (payload.tenderedPaise < requiredTender) {
      return {
        ok: false,
        error: `Insufficient cash tendered (${payload.tenderedPaise} paise) for order total (${requiredTender} paise).`,
      };
    }
    if (payload.changePaise !== undefined) {
      const expectedChangePaise = payload.tenderedPaise - requiredTender;
      if (
        typeof payload.changePaise !== 'number' ||
        !Number.isInteger(payload.changePaise) ||
        payload.changePaise !== expectedChangePaise
      ) {
        return {
          ok: false,
          error: `Cash change mismatch: expected ${expectedChangePaise} paise.`,
        };
      }
    }
  }

  const rpcItems = order.items.map((it) => ({
    menu_item_id: it.productId,
    variant_id: it.variantId || null,
    addon_id: it.addOnId || null,
    quantity: it.quantity,
    expected_unit_price_paise: it.unitPricePaise,
  }));

  return {
    ok: true,
    discountPercent,
    normalizedPayments: paymentValidation.payments,
    rpcItems,
  };
}

/**
 * Mints a short-lived, single-use, payment-bound live checkout authorization token
 * bound to the exact actor, terminal, active billing session, cart items, discount,
 * payment methods, split allocations, and UPI UTRs.
 */
export async function prepareLiveCheckoutAction(payload: {
  order: PosOrder;
  method: PaymentMethod;
  tenderedPaise?: number;
  changePaise?: number;
  payments?: SplitPaymentTenderInput[];
  upiUtr?: string | null;
  terminalId?: string | null;
  billingSessionId?: string | null;
  cashierId?: string | null;
  staffMemberId?: string | null;
  ttlSeconds?: number;
}): Promise<ActionResponse> {
  try {
    const auth = await requireStaff();
    const { user } = auth;

    if (payload.cashierId && payload.cashierId !== user.id) {
      return {
        success: false,
        error: 'Unauthorized: Cashier impersonation is prohibited.',
      };
    }

    const validated = validateOrderCheckoutBasics(payload);
    if (!validated.ok) {
      return { success: false, error: validated.error };
    }

    const { order } = payload;
    const effectiveTerminalId =
      payload.terminalId !== undefined ? payload.terminalId : order.terminalId ?? null;
    const effectiveBillingSessionId =
      payload.billingSessionId !== undefined
        ? payload.billingSessionId
        : order.billingSessionId ?? null;
    const effectiveStaffMemberId =
      payload.staffMemberId !== undefined ? payload.staffMemberId : order.staffMemberId ?? null;
    const ttlSeconds =
      typeof payload.ttlSeconds === 'number' && Number.isInteger(payload.ttlSeconds)
        ? Math.min(Math.max(payload.ttlSeconds, 10), 300)
        : 120;

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      if (
        effectiveStaffMemberId &&
        effectiveStaffMemberId !== auth.staffSession.staffMemberId
      ) {
        return {
          success: false,
          error: 'Unauthorized: Cashier impersonation denied.',
        };
      }

      const admin = createServerAdminClient() as unknown as DynamicRpcClient;
      const { data, error: rpcError } = await admin.rpc('prepare_live_checkout_as_staff', {
        p_session_token_hash: auth.staffSession.tokenHash,
        p_order_id: order.id,
        p_terminal_id: effectiveTerminalId,
        p_items: validated.rpcItems,
        p_discount_percent: validated.discountPercent,
        p_discount_type: validated.discountPercent > 0 ? 'PERCENTAGE' : null,
        p_discount_reason: null,
        p_payments: validated.normalizedPayments,
        p_expected_subtotal_paise: order.subtotalPaise,
        p_expected_total_paise: order.totalPaise,
        p_staff_member_id: auth.staffSession.staffMemberId,
        p_billing_session_id: effectiveBillingSessionId,
        p_ttl_seconds: ttlSeconds,
      });

      if (rpcError) {
        return { success: false, error: rpcError.message };
      }

      return { success: true, data };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore) as unknown as DynamicRpcClient;

    const { data, error: rpcError } = await supabase.rpc('prepare_live_checkout', {
      p_order_id: order.id,
      p_terminal_id: effectiveTerminalId,
      p_items: validated.rpcItems,
      p_discount_percent: validated.discountPercent,
      p_discount_type: validated.discountPercent > 0 ? 'PERCENTAGE' : null,
      p_discount_reason: null,
      p_payments: validated.normalizedPayments,
      p_expected_subtotal_paise: order.subtotalPaise,
      p_expected_total_paise: order.totalPaise,
      p_staff_member_id: effectiveStaffMemberId,
      p_billing_session_id: effectiveBillingSessionId,
      p_ttl_seconds: ttlSeconds,
    });

    if (rpcError) {
      return { success: false, error: rpcError.message };
    }

    return { success: true, data };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to prepare live checkout authorization.',
    };
  }
}

export async function submitOrderAction(payload: {
  order: PosOrder;
  method: PaymentMethod;
  tenderedPaise?: number;
  changePaise?: number;
  payments?: SplitPaymentTenderInput[];
  upiUtr?: string | null;
  terminalId?: string | null;
  billingSessionId?: string | null;
  cashierId?: string | null;
  staffMemberId?: string | null;
  liveCheckoutToken?: string | null;
  submissionMode?: LiveCheckoutSubmissionMode;
}): Promise<ActionResponse> {
  try {
    // 1. Staff or Owner permitted; cashier identity strictly derived from server session
    const auth = await requireStaff();
    const { user, profile } = auth;

    // Prevent explicit cashier impersonation attempts
    if (payload.cashierId && payload.cashierId !== user.id) {
      return {
        success: false,
        error: 'Unauthorized: Cashier impersonation is prohibited.',
      };
    }

    const submissionMode: LiveCheckoutSubmissionMode =
      payload.submissionMode === 'OFFLINE_SYNC' ? 'OFFLINE_SYNC' : 'LIVE';

    const cleanLiveToken =
      typeof payload.liveCheckoutToken === 'string'
        ? payload.liveCheckoutToken.trim() || null
        : null;

    if (submissionMode === 'OFFLINE_SYNC' && cleanLiveToken) {
      return {
        success: false,
        error:
          'Validation error: Offline order synchronization cannot carry a live checkout authorization token.',
      };
    }

    const validated = validateOrderCheckoutBasics(payload);
    if (!validated.ok) {
      return { success: false, error: validated.error };
    }

    const { order } = payload;
    const { discountPercent, normalizedPayments, rpcItems } = validated;

    const seqParts = (order.token || '').split('-');
    const seqNum = parseInt(
      seqParts.length > 1 ? seqParts[1] : (order.token || '').replace(/\D/g, '') || '1',
      10
    );
    const completedAt = order.completedAt || new Date().toISOString();

    const effectiveTerminalId =
      payload.terminalId !== undefined
        ? payload.terminalId
        : order.terminalId ?? null;
    const effectiveBillingSessionId =
      payload.billingSessionId !== undefined
        ? payload.billingSessionId
        : order.billingSessionId ?? null;
    const effectiveStaffMemberId =
      payload.staffMemberId !== undefined
        ? payload.staffMemberId
        : order.staffMemberId;

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      if (
        effectiveStaffMemberId &&
        effectiveStaffMemberId !== auth.staffSession.staffMemberId
      ) {
        return {
          success: false,
          error: 'Unauthorized: Cashier impersonation denied.',
        };
      }

      const admin = createServerAdminClient();
      const staffRpcArgs: Database['public']['Functions']['complete_pos_checkout_as_staff']['Args'] = {
        p_session_token_hash: auth.staffSession.tokenHash,
        p_order_id: order.id,
        p_terminal_id: effectiveTerminalId,
        p_token_terminal: 'T1',
        p_token_seq: Number.isFinite(seqNum) && seqNum > 0 ? seqNum : null,
        p_items: rpcItems as unknown as Json,
        p_discount_percent: discountPercent,
        p_discount_type: discountPercent > 0 ? 'PERCENTAGE' : null,
        p_discount_reason: null,
        p_payments: normalizedPayments as unknown as Json,
        p_client_completed_at: completedAt,
        // Never forward client/draft businessDate; PostgreSQL resolves authoritatively via resolve_business_date()
        p_business_date: null,
        p_expected_subtotal_paise: order.subtotalPaise,
        p_expected_total_paise: order.totalPaise,
        p_staff_member_id: auth.staffSession.staffMemberId,
        p_billing_session_id: effectiveBillingSessionId ?? null,
        p_live_checkout_token: submissionMode === 'LIVE' ? cleanLiveToken : null,
        p_submission_mode: submissionMode,
      };

      const { data, error: rpcError } = await admin.rpc(
        'complete_pos_checkout_as_staff',
        staffRpcArgs
      );

      if (rpcError) {
        return { success: false, error: rpcError.message };
      }

      return {
        success: true,
        data: data || {
          orderId: order.id,
          staffMemberId: auth.staffSession.staffMemberId,
          storeId: auth.staffSession.storeId,
        },
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const rpcArgs: Database['public']['Functions']['complete_pos_checkout']['Args'] = {
      p_order_id: order.id,
      p_terminal_id: effectiveTerminalId,
      p_token_terminal: 'T1',
      p_token_seq: Number.isFinite(seqNum) && seqNum > 0 ? seqNum : null,
      p_items: rpcItems as unknown as Json,
      p_discount_percent: discountPercent,
      p_discount_type: discountPercent > 0 ? 'PERCENTAGE' : null,
      p_discount_reason: null,
      p_payments: normalizedPayments as unknown as Json,
      p_client_completed_at: completedAt,
      // Never forward client/draft businessDate; PostgreSQL resolves authoritatively via resolve_business_date()
      p_business_date: null,
      p_cashier_id: user.id,
      p_expected_subtotal_paise: order.subtotalPaise,
      p_expected_total_paise: order.totalPaise,
      p_live_checkout_token: submissionMode === 'LIVE' ? cleanLiveToken : null,
      p_submission_mode: submissionMode,
    };

    if (effectiveStaffMemberId !== undefined) {
      rpcArgs.p_staff_member_id = effectiveStaffMemberId ?? null;
    }

    if (
      payload.billingSessionId !== undefined ||
      order.billingSessionId !== undefined
    ) {
      rpcArgs.p_billing_session_id = effectiveBillingSessionId;
    }

    const { data, error: rpcError } = await supabase.rpc('complete_pos_checkout', rpcArgs);

    if (rpcError) {
      return { success: false, error: rpcError.message };
    }

    return {
      success: true,
      data: data || { orderId: order.id, cashierId: user.id, storeId: profile.store_id },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to submit order.' };
  }
}

/**
 * Strictly separated offline order synchronization action.
 * Never carries a live checkout token and always fails closed to Owner review
 * via PostgreSQL `p_submission_mode = 'OFFLINE_SYNC'`.
 */
export async function syncOfflineOrderAction(payload: {
  order: PosOrder;
  method: PaymentMethod;
  tenderedPaise?: number;
  changePaise?: number;
  payments?: SplitPaymentTenderInput[];
  upiUtr?: string | null;
  terminalId?: string | null;
  billingSessionId?: string | null;
  cashierId?: string | null;
  staffMemberId?: string | null;
}): Promise<ActionResponse> {
  return submitOrderAction({
    ...payload,
    liveCheckoutToken: null,
    submissionMode: 'OFFLINE_SYNC',
  });
}

/**
 * Single authoritative finalized sales totals for Owner/Staff reporting parity.
 * Strictly excludes pending/rejected delayed offline orders and non-COMPLETED orders.
 */
export async function getFinalizedSalesSummaryAction(options?: {
  storeId?: string | null;
  startDate?: string | null;
  endDate?: string | null;
}): Promise<ActionResponse> {
  try {
    const auth = await requireStaff();

    const startDate = options?.startDate ? options.startDate.trim() : null;
    const endDate = options?.endDate ? options.endDate.trim() : null;

    if (startDate && !ISO_DATE_ONLY_REGEX.test(startDate)) {
      return { success: false, error: 'Invalid start date format (expected YYYY-MM-DD).' };
    }
    if (endDate && !ISO_DATE_ONLY_REGEX.test(endDate)) {
      return { success: false, error: 'Invalid end date format (expected YYYY-MM-DD).' };
    }

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      const admin = createServerAdminClient() as unknown as DynamicRpcClient;
      const { data, error } = await admin.rpc('get_finalized_sales_summary_as_staff', {
        p_session_token_hash: auth.staffSession.tokenHash,
        p_start_date: startDate,
        p_end_date: endDate,
      });

      if (error) {
        return { success: false, error: error.message };
      }

      return { success: true, data };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore) as unknown as DynamicRpcClient;

    const { data, error } = await supabase.rpc('get_finalized_sales_summary', {
      p_store_id: options?.storeId || auth.profile.store_id || null,
      p_start_date: startDate,
      p_end_date: endDate,
    });

    if (error) {
      return { success: false, error: error.message };
    }

    return { success: true, data };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to fetch finalized sales summary.',
    };
  }
}

/**
 * Authoritative idempotency pre-flight lookup for uncertain/timed-out transactions.
 * Queries public.orders and public.delayed_offline_orders strictly scoped to the
 * authenticated actor's store (and PIN staff identity) without mutating state or billing.
 */
export async function lookupOrderSyncStatusAction(
  orderId: string
): Promise<ActionResponse> {
  try {
    const cleanId = typeof orderId === 'string' ? orderId.trim() : '';
    if (!cleanId || !isValidUUID(cleanId)) {
      return { success: false, error: 'Valid UUID order ID is required.' };
    }

    const auth = await requireStaff();
    const storeId = auth.profile.store_id;
    if (!storeId) {
      return { success: false, error: 'Unauthorized: Store assignment missing.' };
    }

    const client =
      auth.authType === 'staff_pin'
        ? createServerAdminClient()
        : createClient(await cookies());

    let ordersQuery = client
      .from('orders')
      .select(
        'id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id, token_terminal, token_seq, business_date, status, subtotal_paise, discount_paise, tax_paise, cgst_paise, sgst_paise, total_paise, server_received_at, client_completed_at'
      )
      .eq('id', cleanId)
      .eq('store_id', storeId);

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      ordersQuery = ordersQuery
        .is('cashier_id', null)
        .eq('staff_member_id', auth.staffSession.staffMemberId);
    }

    const { data: orderRow, error: orderErr } = await ordersQuery.maybeSingle();
    if (orderErr) {
      return { success: false, error: orderErr.message };
    }

    if (orderRow) {
      return {
        success: true,
        data: {
          found: true,
          location: 'orders',
          order_id: orderRow.id,
          store_id: orderRow.store_id,
          terminal_id: orderRow.terminal_id,
          billing_session_id: orderRow.billing_session_id,
          cashier_id: orderRow.cashier_id,
          staff_member_id: orderRow.staff_member_id,
          token_terminal: orderRow.token_terminal,
          token_seq: orderRow.token_seq,
          business_date: orderRow.business_date,
          status: orderRow.status,
          subtotal_paise: orderRow.subtotal_paise,
          discount_paise: orderRow.discount_paise,
          tax_paise: orderRow.tax_paise,
          cgst_paise: orderRow.cgst_paise,
          sgst_paise: orderRow.sgst_paise,
          total_paise: orderRow.total_paise,
          server_received_at: orderRow.server_received_at,
          idempotent: true,
        },
      };
    }

    // Delayed offline orders table: staff_pin uses admin client strictly scoped to own staff_member_id + store;
    // Supabase owner uses authenticated client; Supabase staff cannot read delayed_offline_orders directly via RLS
    // so we check with admin client strictly scoped to (store_id, cashier_id = auth.user.id) for supabase staff.
    const admin = createServerAdminClient();
    let delayedQuery = admin
      .from('delayed_offline_orders')
      .select(
        'id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id, token_terminal, token_seq, business_date, server_received_date, claimed_business_date, claimed_business_date_valid, review_status, rejection_reason, reviewed_at, server_received_at, subtotal_paise, discount_paise, tax_paise, cgst_paise, sgst_paise, total_paise'
      )
      .eq('id', cleanId)
      .eq('store_id', storeId);

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      delayedQuery = delayedQuery
        .is('cashier_id', null)
        .eq('staff_member_id', auth.staffSession.staffMemberId);
    } else if (auth.profile.role !== 'owner') {
      delayedQuery = delayedQuery.eq('cashier_id', auth.user.id);
    }

    const { data: delayedRow, error: delayedErr } = await delayedQuery.maybeSingle();
    if (delayedErr) {
      return { success: false, error: delayedErr.message };
    }

    if (delayedRow) {
      const isRejected = delayedRow.review_status === 'REJECTED';
      const isApproved = delayedRow.review_status === 'APPROVED';
      return {
        success: true,
        data: {
          found: true,
          location: 'delayed_offline_orders',
          order_id: delayedRow.id,
          store_id: delayedRow.store_id,
          terminal_id: delayedRow.terminal_id,
          billing_session_id: delayedRow.billing_session_id,
          cashier_id: delayedRow.cashier_id,
          staff_member_id: delayedRow.staff_member_id,
          token_terminal: delayedRow.token_terminal,
          token_seq: delayedRow.token_seq,
          business_date: delayedRow.business_date,
          server_received_date: delayedRow.server_received_date,
          claimed_business_date: delayedRow.claimed_business_date,
          claimed_business_date_valid: delayedRow.claimed_business_date_valid,
          status: isApproved
            ? 'COMPLETED'
            : isRejected
              ? 'REJECTED'
              : 'PENDING_OWNER_REVIEW',
          review_status: delayedRow.review_status,
          delayed_review: !isApproved,
          rejection_reason: delayedRow.rejection_reason,
          reviewed_at: delayedRow.reviewed_at,
          server_received_at: delayedRow.server_received_at,
          subtotal_paise: delayedRow.subtotal_paise,
          discount_paise: delayedRow.discount_paise,
          tax_paise: delayedRow.tax_paise,
          cgst_paise: delayedRow.cgst_paise,
          sgst_paise: delayedRow.sgst_paise,
          total_paise: delayedRow.total_paise,
          idempotent: true,
        },
      };
    }

    return {
      success: true,
      data: { found: false },
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to look up order synchronization status.',
    };
  }
}

/**
 * Staff or Owner order history read action with strict store isolation.
 */
export async function getStaffOrdersAction(): Promise<ActionResponse> {
  try {
    const auth = await requireStaff();
    const storeId = auth.profile.store_id;

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      const admin = createServerAdminClient();
      const { data, error } = await admin
        .from('orders')
        .select('*, order_items (*), payments (*)')
        .eq('store_id', auth.staffSession.storeId)
        .eq('status', 'COMPLETED')
        .order('client_completed_at', { ascending: false });

      if (error) {
        return { success: false, error: error.message };
      }
      return { success: true, data: data || [] };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    let query = supabase
      .from('orders')
      .select('*, order_items (*), payments (*)')
      .eq('status', 'COMPLETED')
      .order('client_completed_at', { ascending: false });

    if (auth.profile.role === 'staff' && storeId) {
      query = query.eq('store_id', storeId);
    }

    const { data, error } = await query;
    if (error) {
      return { success: false, error: error.message };
    }

    return { success: true, data: data || [] };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to fetch orders.' };
  }
}

export async function updateOrderAction(
  orderId: string,
  updates: {
    status?: 'PROCESSING' | 'COMPLETED' | 'CANCELLED' | 'VOID';
    discount_paise?: number;
    discount_reason?: string | null;
    total_paise?: number;
    cancelled_reason?: string | null;
  }
): Promise<ActionResponse> {
  try {
    // Owner only
    await requireOwner();

    if ((updates.status as string) === 'REFUNDED') {
      return { success: false, error: 'Refund status transitions are not supported.' };
    }

    // Explicit field allowlist to prevent mass-assignment
    const sanitizedUpdates: Database['public']['Tables']['orders']['Update'] = {};
    if (updates.status !== undefined) sanitizedUpdates.status = updates.status;
    if (updates.discount_paise !== undefined) sanitizedUpdates.discount_paise = updates.discount_paise;
    if (updates.discount_reason !== undefined) sanitizedUpdates.discount_reason = updates.discount_reason;
    if (updates.total_paise !== undefined) sanitizedUpdates.total_paise = updates.total_paise;

    if (updates.status === 'CANCELLED' || updates.status === 'VOID') {
      const reason = updates.cancelled_reason?.trim() || updates.discount_reason?.trim() || '';
      if (!reason) {
        return { success: false, error: 'Cancellation or void reason is mandatory.' };
      }
      sanitizedUpdates.cancelled_reason = reason;
    } else if (updates.cancelled_reason !== undefined) {
      sanitizedUpdates.cancelled_reason = updates.cancelled_reason;
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { error } = await supabase
      .from('orders')
      .update(sanitizedUpdates)
      .eq('id', orderId);

    if (error) return { success: false, error: error.message };

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to update order.' };
  }
}

export async function getPaymentCorrectionsAction(
  orderId: string
): Promise<ActionResponse> {
  try {
    await requireOwner();

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase
      .from('payment_corrections')
      .select('*')
      .eq('order_id', orderId)
      .order('created_at', { ascending: false });

    if (error) return { success: false, error: error.message };
    return { success: true, data: data || [] };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to load payment corrections.' };
  }
}

export async function correctPaymentMethodAction(payload: {
  paymentId: string;
  newMethod: 'cash' | 'upi' | 'card';
  reason: string;
}): Promise<ActionResponse> {
  try {
    await requireOwner();

    const trimmedReason = payload.reason?.trim() || '';
    if (!trimmedReason) {
      return { success: false, error: 'A correction reason is mandatory.' };
    }

    if (!['cash', 'upi', 'card'].includes(payload.newMethod)) {
      return { success: false, error: 'Invalid payment method. Allowed: cash, upi, card.' };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc('correct_payment_method', {
      p_payment_id: payload.paymentId,
      p_new_method: payload.newMethod,
      p_reason: trimmedReason,
    });

    if (error) return { success: false, error: error.message };

    return { success: true, data };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to correct payment method.' };
  }
}

export async function deleteOrderAction(
  _orderId: string
): Promise<ActionResponse> {
  try {
    // Owner only check preserved for RBAC boundary
    await requireOwner();

    // Financial audit policy: orders and payment history cannot be deleted
    return {
      success: false,
      error: 'Financial audit policy: Completed and recorded orders cannot be deleted.',
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to delete order.' };
  }
}
