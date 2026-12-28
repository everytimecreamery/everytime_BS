'use server';

import { cookies } from 'next/headers';
import { createClient } from '@/utils/supabase/server';
import { createServerAdminClient } from '@/lib/supabase/server';
import type { Database, Json } from '@/lib/supabase/database.types';
import {
  AuthenticationRequiredError,
  ForbiddenRoleError,
  InvalidRoleError,
  ProfileNotFoundError,
  requireOwner,
  requireStaff,
} from '@/lib/auth/rbac';
import { PosOrder, PaymentMethod, OrderSyncErrorKind } from '@/lib/pos/order';
import {
  classifyManualReviewRecoveryEligibility,
  type ManualReviewRecoveryReasonCode,
} from '@/lib/offline/stateMachine';
import { isValidUUID } from '@/lib/utils';
import {
  normalizeAndValidatePayments,
  type PaymentTenderInput,
} from '@/lib/pos/payments';
import {
  normalizeStaffOrdersQuery,
  MAX_ITEM_SEARCH_ORDER_IDS,
  type NormalizedStaffOrdersQuery,
  type StaffOrdersQueryOptions,
} from '@/lib/pos/orderQuery';
export type { StaffOrdersQueryOptions };

export type ActionErrorCode =
  | 'AUTH_REQUIRED'
  | 'AUTHZ_DENIED'
  | 'INELIGIBLE_RECOVERY'
  | 'VALIDATION_ERROR'
  | 'ORDER_NOT_COMPLETED'
  | 'OWNER_REJECTED'
  | 'INTERNAL_ERROR';

export interface ActionResponse {
  success: boolean;
  error?: string;
  errorCode?: ActionErrorCode;
  data?: any;
  meta?: {
    has_more: boolean;
    next_offset: number | null;
    search_truncated: boolean;
  };
}

const UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR =
  'Manual-review recovery denied: Only the original cashier or Store Owner can recover an eligible order with a verified store billing session.';

const TRANSIENT_DB_ERROR_REGEX =
  /timeout|timed out|etimedout|fetch failed|failed to fetch|econnrefused|econnreset|enotfound|bad gateway|service unavailable|gateway timeout|\b50[234]\b/i;

const RAW_DB_INTERNAL_ERROR_REGEX =
  /\bpgrst\d+\b|relation\s+"|column\s+"|violates\s+(?:unique|foreign\s+key|check|not-null)\s+constraint|duplicate\s+key\s+value|syntax\s+error\s+at\s+or\s+near|permission\s+denied\s+for\s+(?:table|relation|function|schema)|invalid\s+input\s+syntax\s+for\s+type|invalid\s+input\s+value\s+for\s+enum|null\s+value\s+in\s+column|deadlock\s+detected|could\s+not\s+serialize\s+access|function\s+[\w.]+\(.*\)\s+does\s+not\s+exist|schema\s+"public"/i;

const DELEGATED_AUTH_REQUIRED_REGEX =
  /^unauthorized(?:\s*[:!.-]?\s*)?$|authentication required|requires a valid authenticated cashier session|session expired|invalid(?: staff)? session|staff authentication session|jwt|not signed in|login required/i;

const DELEGATED_AUTHZ_DENIED_REGEX =
  /belongs to another store|different store|store mismatch|not assigned to a store|does not belong to (?:cashier'?s assigned |this |specified )?store|does not match existing (?:completed|delayed) order attribution|cashier impersonation|active staff or owner profile is required|only the original cashier|forbidden:/i;

const SAFE_DELEGATED_VALIDATION_REGEX =
  /^(?:validation error:|price manipulation|total manipulation|price mismatch|price changed|payment tampering|payment validation|insufficient cash|cash tendered|cash change mismatch|100% discount|complimentary|discount percentage|billing session inactive|billing is currently stopped|billing session attribution|terminal attribution mismatch|financial audit violation|order total must be greater|at least one order item|invalid payment method|invalid catalog price|variant selection is required|offline synchronization|upi utr)/i;

function sanitizePrivilegedDbError(
  context: string,
  dbError: { message?: string; code?: string } | null | undefined,
  fallbackMessage: string
): string {
  console.error(`[${context}] Privileged database query error:`, {
    code: dbError?.code ?? null,
    message: dbError?.message ?? 'Unknown database error',
  });
  if (dbError?.message && TRANSIENT_DB_ERROR_REGEX.test(dbError.message)) {
    return 'Temporary server connection error while verifying order status. Please retry.';
  }
  return fallbackMessage;
}

function classifyAndSanitizeDelegatedRecoveryError(rawError: string): {
  errorCode: ActionErrorCode;
  error: string;
} {
  const trimmed = (rawError || '').trim();

  if (DELEGATED_AUTH_REQUIRED_REGEX.test(trimmed)) {
    return {
      errorCode: 'AUTH_REQUIRED',
      error: 'Authentication required. Please sign in to continue.',
    };
  }

  if (DELEGATED_AUTHZ_DENIED_REGEX.test(trimmed)) {
    console.error(
      '[recoverManualReviewOrderAction:syncOfflineOrderAction] Authorization/scope denial:',
      { message: trimmed }
    );
    return {
      errorCode: 'AUTHZ_DENIED',
      error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
    };
  }

  if (/owner rejected|has already been rejected/i.test(trimmed)) {
    return {
      errorCode: 'OWNER_REJECTED',
      error: trimmed,
    };
  }

  if (
    SAFE_DELEGATED_VALIDATION_REGEX.test(trimmed) &&
    !RAW_DB_INTERNAL_ERROR_REGEX.test(trimmed)
  ) {
    return {
      errorCode: 'VALIDATION_ERROR',
      error: trimmed,
    };
  }

  return {
    errorCode: 'INTERNAL_ERROR',
    error: sanitizePrivilegedDbError(
      'recoverManualReviewOrderAction:syncOfflineOrderAction',
      { message: trimmed },
      'Unable to submit manual-review recovery on server. Please try again.'
    ),
  };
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

export interface ManualReviewRecoveryContextInput {
  lastError?: string | null;
  lastErrorKind?: OrderSyncErrorKind | null;
  requiresCashierSwitch?: boolean | null;
  serverReviewStatus?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | null;
}

/**
 * Server-authorized recovery workflow for eligible MANUAL_REVIEW offline orders.
 *
 * Security & financial invariants:
 * - Independently verifies actor identity, role, and store assignment via `requireStaff()`
 *   (never trusts client-supplied role, actorId, storeId, cashierId, or ownership claims).
 * - Treats client-supplied `recoveryContext` strictly as untrusted advisory metadata, never
 *   as proof of authorization or a server-verified failure reason; unrecorded orders always
 *   route through the existing fail-closed `OFFLINE_SYNC` Owner-review workflow.
 * - Executes store-scoped pre-flight lookups (`.eq('store_id', storeId)` directly in the
 *   database queries) on `public.orders`, `public.delayed_offline_orders`, and
 *   `public.billing_sessions` before any resubmission so cross-store rows are never fetched
 *   and already-committed orders are never duplicated.
 * - Uses uniform, non-leaking external responses for missing records, foreign-store records,
 *   and ownership mismatches, and sanitizes raw database/PostgREST errors.
 * - Treats `billing_sessions.staff_member_id` as authoritative when present (rejecting any
 *   conflicting client-supplied `staffMemberId`, including for Owner recovery).
 * - Preserves exact original UUID, items, prices, taxes, payments, business date,
 *   terminal ID, and billing session ID, delegating to `syncOfflineOrderAction` so
 *   delayed Owner-review enforcement and append-only audit events remain intact.
 */
export async function recoverManualReviewOrderAction(payload: {
  order: PosOrder;
  method: PaymentMethod;
  tenderedPaise?: number;
  changePaise?: number;
  payments?: SplitPaymentTenderInput[];
  upiUtr?: string | null;
  terminalId?: string | null;
  billingSessionId?: string | null;
  storeId?: string | null;
  cashierId?: string | null;
  staffMemberId?: string | null;
  recoveryContext?: ManualReviewRecoveryContextInput;
}): Promise<ActionResponse> {
  try {
    // 1. Independently authenticate actor and store assignment exclusively from server session
    const auth = await requireStaff();
    const sessionStoreId =
      auth.authType === 'staff_pin' && auth.staffSession
        ? auth.staffSession.storeId?.trim() || null
        : auth.profile.store_id?.trim() || null;
    const profileStoreId = auth.profile.store_id ? auth.profile.store_id.trim() : null;
    if (
      !sessionStoreId ||
      (profileStoreId && profileStoreId !== sessionStoreId)
    ) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: 'Manual-review recovery denied: Store assignment missing.',
      };
    }
    const storeId = sessionStoreId;

    const isOwner =
      auth.authType === 'supabase' && auth.profile.role === 'owner';

    const requestedStoreId =
      typeof payload.storeId === 'string' && payload.storeId.trim()
        ? payload.storeId.trim()
        : null;
    if (requestedStoreId && requestedStoreId !== storeId) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error:
          'Manual-review recovery denied: Cross-store manual-review recovery is prohibited.',
      };
    }

    // Reject explicit cashier impersonation attempts for non-owners
    if (!isOwner && payload.cashierId && payload.cashierId !== auth.user.id) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
      };
    }

    // 2. Validate basic order integrity without recalculating or mutating any financial fields
    const validated = validateOrderCheckoutBasics(payload);
    if (!validated.ok) {
      return {
        success: false,
        errorCode: 'VALIDATION_ERROR',
        error: validated.error,
      };
    }

    const { order } = payload;

    // 3. Evaluate client-supplied recoveryContext strictly as untrusted advisory metadata.
    //    Ineligible local reasons fail closed immediately; eligible advisory reasons NEVER
    //    grant authorization or bypass server-side status/ownership/Owner-review checks below.
    const recoveryCtx = payload.recoveryContext;
    const advisoryEligibility = classifyManualReviewRecoveryEligibility({
      state: 'MANUAL_REVIEW',
      lastError: recoveryCtx?.lastError ?? order.syncError ?? null,
      lastErrorKind: recoveryCtx?.lastErrorKind ?? order.syncErrorKind ?? null,
      requiresCashierSwitch:
        recoveryCtx?.requiresCashierSwitch ??
        order.requiresCashierSwitch ??
        false,
      serverReviewStatus:
        recoveryCtx?.serverReviewStatus ?? order.delayedReviewStatus ?? null,
    });

    if (!advisoryEligibility.eligible) {
      return {
        success: false,
        errorCode: 'INELIGIBLE_RECOVERY',
        error:
          advisoryEligibility.rejectionReason ||
          'Ineligible: Order cannot be recovered from manual review.',
      };
    }

    const advisoryReasonCode: ManualReviewRecoveryReasonCode =
      advisoryEligibility.reasonCode!;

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
        : order.staffMemberId ?? null;

    // For PIN staff, immediately reject forged staffMemberId mismatches
    if (
      auth.authType === 'staff_pin' &&
      auth.staffSession &&
      effectiveStaffMemberId &&
      effectiveStaffMemberId !== auth.staffSession.staffMemberId
    ) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
      };
    }

    const admin = createServerAdminClient();

    // 4A. Store-scoped pre-flight lookup on public.orders (cross-store rows are never fetched)
    const { data: existingOrder, error: orderLookupError } = await admin
      .from('orders')
      .select(
        'id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id, token_terminal, token_seq, business_date, status, subtotal_paise, discount_paise, tax_paise, cgst_paise, sgst_paise, total_paise, server_received_at'
      )
      .eq('id', order.id)
      .eq('store_id', storeId)
      .maybeSingle();

    if (orderLookupError) {
      return {
        success: false,
        errorCode: 'INTERNAL_ERROR',
        error: sanitizePrivilegedDbError(
          'recoverManualReviewOrderAction:orders',
          orderLookupError,
          'Unable to verify existing order status on server. Please try again.'
        ),
      };
    }

    if (existingOrder) {
      // Defense-in-depth store check using uniform non-leaking response
      if (existingOrder.store_id !== storeId) {
        return {
          success: false,
          errorCode: 'AUTHZ_DENIED',
          error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
        };
      }
      if (!isOwner) {
        if (auth.authType === 'staff_pin' && auth.staffSession) {
          if (
            existingOrder.cashier_id !== null ||
            !existingOrder.staff_member_id ||
            existingOrder.staff_member_id !== auth.staffSession.staffMemberId
          ) {
            return {
              success: false,
              errorCode: 'AUTHZ_DENIED',
              error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
            };
          }
        } else if (
          !existingOrder.cashier_id ||
          existingOrder.cashier_id !== auth.user.id
        ) {
          return {
            success: false,
            errorCode: 'AUTHZ_DENIED',
            error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
          };
        }
      }

      if (existingOrder.status === 'COMPLETED') {
        return {
          success: true,
          data: {
            ...existingOrder,
            order_id: existingOrder.id,
            location: 'orders',
            recovered_via_lookup: true,
            resolution: 'COMPLETED',
            recovery_reason_code: advisoryReasonCode,
            recovery_reason_source: 'client_advisory',
            recovery_reason_server_verified: false,
            idempotent: true,
          },
        };
      }

      return {
        success: false,
        errorCode: 'ORDER_NOT_COMPLETED',
        error: `Server order already exists with non-completed status (${existingOrder.status}).`,
      };
    }

    // 4B. Store-scoped pre-flight lookup on public.delayed_offline_orders
    const { data: existingDelayed, error: delayedLookupError } = await admin
      .from('delayed_offline_orders')
      .select(
        'id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id, token_terminal, token_seq, business_date, server_received_date, claimed_business_date, claimed_business_date_valid, review_status, rejection_reason, reviewed_at, server_received_at, subtotal_paise, discount_paise, tax_paise, cgst_paise, sgst_paise, total_paise'
      )
      .eq('id', order.id)
      .eq('store_id', storeId)
      .maybeSingle();

    if (delayedLookupError) {
      return {
        success: false,
        errorCode: 'INTERNAL_ERROR',
        error: sanitizePrivilegedDbError(
          'recoverManualReviewOrderAction:delayed_offline_orders',
          delayedLookupError,
          'Unable to verify delayed offline order status on server. Please try again.'
        ),
      };
    }

    if (existingDelayed) {
      if (existingDelayed.store_id !== storeId) {
        return {
          success: false,
          errorCode: 'AUTHZ_DENIED',
          error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
        };
      }
      if (!isOwner) {
        if (auth.authType === 'staff_pin' && auth.staffSession) {
          if (
            existingDelayed.cashier_id !== null ||
            !existingDelayed.staff_member_id ||
            existingDelayed.staff_member_id !== auth.staffSession.staffMemberId
          ) {
            return {
              success: false,
              errorCode: 'AUTHZ_DENIED',
              error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
            };
          }
        } else if (
          !existingDelayed.cashier_id ||
          existingDelayed.cashier_id !== auth.user.id
        ) {
          return {
            success: false,
            errorCode: 'AUTHZ_DENIED',
            error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
          };
        }
      }

      if (existingDelayed.review_status === 'APPROVED') {
        return {
          success: true,
          data: {
            ...existingDelayed,
            order_id: existingDelayed.id,
            location: 'delayed_offline_orders',
            status: 'COMPLETED',
            review_status: 'APPROVED',
            delayed_review: false,
            recovered_via_lookup: true,
            resolution: 'COMPLETED',
            recovery_reason_code: advisoryReasonCode,
            recovery_reason_source: 'client_advisory',
            recovery_reason_server_verified: false,
            idempotent: true,
          },
        };
      }

      if (existingDelayed.review_status === 'REJECTED') {
        const rejectionReason =
          existingDelayed.rejection_reason ||
          'Rejected by owner during delayed offline order review.';
        return {
          success: false,
          errorCode: 'OWNER_REJECTED',
          error: `Owner Rejected: ${rejectionReason}`,
        };
      }

      if (existingDelayed.review_status === 'PENDING_REVIEW') {
        return {
          success: true,
          data: {
            ...existingDelayed,
            order_id: existingDelayed.id,
            location: 'delayed_offline_orders',
            status: 'PENDING_OWNER_REVIEW',
            review_status: 'PENDING_REVIEW',
            delayed_review: true,
            recovered_via_lookup: true,
            resolution: 'PENDING_OWNER_REVIEW',
            recovery_reason_code: advisoryReasonCode,
            recovery_reason_source: 'client_advisory',
            recovery_reason_server_verified: false,
            idempotent: true,
          },
        };
      }

      return {
        success: false,
        errorCode: 'INELIGIBLE_RECOVERY',
        error:
          'Server confirmed an existing order with an unrecognized location/status; requires manual review.',
      };
    }

    // 5. Store-scoped verification of original billing session and authoritative cashier ownership
    if (!effectiveBillingSessionId || !isValidUUID(effectiveBillingSessionId)) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
      };
    }

    const { data: billingSessionRow, error: sessionLookupError } = await admin
      .from('billing_sessions')
      .select('id, store_id, terminal_id, staff_member_id, started_by, status')
      .eq('id', effectiveBillingSessionId)
      .eq('store_id', storeId)
      .maybeSingle();

    if (sessionLookupError) {
      return {
        success: false,
        errorCode: 'INTERNAL_ERROR',
        error: sanitizePrivilegedDbError(
          'recoverManualReviewOrderAction:billing_sessions',
          sessionLookupError,
          'Unable to verify original billing session on server. Please try again.'
        ),
      };
    }

    if (!billingSessionRow || billingSessionRow.store_id !== storeId) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
      };
    }

    if (
      effectiveTerminalId &&
      billingSessionRow.terminal_id !== effectiveTerminalId
    ) {
      return {
        success: false,
        errorCode: 'VALIDATION_ERROR',
        error:
          'Validation error: Terminal attribution does not match the original billing session.',
      };
    }

    // Treat server-verified billing_sessions.staff_member_id as authoritative whenever present.
    // Never allow client-provided effectiveStaffMemberId to override a non-null server value (even for Owner).
    if (
      billingSessionRow.staff_member_id &&
      effectiveStaffMemberId &&
      effectiveStaffMemberId !== billingSessionRow.staff_member_id
    ) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
      };
    }

    if (!isOwner) {
      if (auth.authType === 'staff_pin' && auth.staffSession) {
        // Fail closed when original staff ownership is missing, the session was started by a
        // Supabase user (started_by non-null, matching orders/delayed_offline_orders checks),
        // or staff_member_id does not match the authenticated PIN staff session.
        if (
          billingSessionRow.started_by != null ||
          !effectiveStaffMemberId ||
          !billingSessionRow.staff_member_id
        ) {
          return {
            success: false,
            errorCode: 'AUTHZ_DENIED',
            error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
          };
        }
        if (
          billingSessionRow.staff_member_id !==
            auth.staffSession.staffMemberId ||
          effectiveStaffMemberId !== auth.staffSession.staffMemberId
        ) {
          return {
            success: false,
            errorCode: 'AUTHZ_DENIED',
            error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
          };
        }
      } else {
        // Supabase-authenticated staff: verify against authoritative billing_session.started_by
        if (!billingSessionRow.started_by) {
          return {
            success: false,
            errorCode: 'AUTHZ_DENIED',
            error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
          };
        }
        if (billingSessionRow.started_by !== auth.user.id) {
          return {
            success: false,
            errorCode: 'AUTHZ_DENIED',
            error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
          };
        }
      }
    }

    // 6. Delegate through the existing fail-closed OFFLINE_SYNC workflow
    //    (preserves UUID, items, amounts, payments, businessDate, terminalId, billingSessionId,
    //    and routes strictly into delayed_offline_orders + delayed_offline_order_events for Owner review).
    const preservedStaffMemberId =
      billingSessionRow.staff_member_id ??
      (auth.authType === 'staff_pin' && auth.staffSession
        ? auth.staffSession.staffMemberId
        : effectiveStaffMemberId ?? null);

    const syncResult = await syncOfflineOrderAction({
      order,
      method: payload.method,
      tenderedPaise: payload.tenderedPaise,
      changePaise: payload.changePaise,
      payments: payload.payments,
      upiUtr: payload.upiUtr,
      terminalId: effectiveTerminalId ?? billingSessionRow.terminal_id,
      billingSessionId: effectiveBillingSessionId,
      staffMemberId: preservedStaffMemberId,
    });

    if (!syncResult.success) {
      const sanitized = classifyAndSanitizeDelegatedRecoveryError(
        syncResult.error || ''
      );
      return {
        success: false,
        errorCode: sanitized.errorCode,
        error: sanitized.error,
      };
    }

    return {
      success: true,
      data: {
        ...(syncResult.data && typeof syncResult.data === 'object'
          ? syncResult.data
          : { order_id: order.id }),
        recovered_via_lookup: false,
        recovery_reason_code: advisoryReasonCode,
        recovery_reason_source: 'client_advisory',
        recovery_reason_server_verified: false,
      },
    };
  } catch (err: unknown) {
    if (err instanceof AuthenticationRequiredError) {
      return {
        success: false,
        errorCode: 'AUTH_REQUIRED',
        error: err.message,
      };
    }
    if (
      err instanceof ForbiddenRoleError ||
      err instanceof ProfileNotFoundError ||
      err instanceof InvalidRoleError
    ) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: UNIFORM_MANUAL_REVIEW_ACCESS_DENIED_ERROR,
      };
    }
    return {
      success: false,
      errorCode: 'INTERNAL_ERROR',
      error: sanitizePrivilegedDbError(
        'recoverManualReviewOrderAction:catch',
        err instanceof Error ? { message: err.message } : { message: String(err) },
        'Failed to recover manual-review order. Please try again.'
      ),
    };
  }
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
    const storeId =
      auth.authType === 'staff_pin' && auth.staffSession
        ? auth.staffSession.storeId?.trim() || null
        : auth.profile.store_id?.trim() || null;
    if (!storeId) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: 'Store assignment missing.',
      };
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
      return {
        success: false,
        errorCode: 'INTERNAL_ERROR',
        error: sanitizePrivilegedDbError(
          'lookupOrderSyncStatusAction:orders',
          orderErr,
          'Unable to verify order synchronization status on server. Please try again.'
        ),
      };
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
      return {
        success: false,
        errorCode: 'INTERNAL_ERROR',
        error: sanitizePrivilegedDbError(
          'lookupOrderSyncStatusAction:delayed_offline_orders',
          delayedErr,
          'Unable to verify delayed offline order status on server. Please try again.'
        ),
      };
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
    if (err instanceof AuthenticationRequiredError) {
      return {
        success: false,
        errorCode: 'AUTH_REQUIRED',
        error: err.message,
      };
    }
    if (
      err instanceof ForbiddenRoleError ||
      err instanceof ProfileNotFoundError ||
      err instanceof InvalidRoleError
    ) {
      return {
        success: false,
        errorCode: 'AUTHZ_DENIED',
        error: 'Access denied while verifying order synchronization status.',
      };
    }
    return {
      success: false,
      errorCode: 'INTERNAL_ERROR',
      error: sanitizePrivilegedDbError(
        'lookupOrderSyncStatusAction:catch',
        err instanceof Error ? { message: err.message } : { message: String(err) },
        'Failed to look up order synchronization status.'
      ),
    };
  }
}

/**
 * Staff or Owner order history read action with strict store isolation.
 */
type StaffOrdersClient = ReturnType<typeof createServerAdminClient>;

interface StaffOrdersPageResult {
  data: unknown[];
  error: string | null;
  meta: { has_more: boolean; next_offset: number | null; search_truncated: boolean };
}

/**
 * Store-scoped, validated order-history page query shared by Staff PIN and
 * Supabase-authenticated Staff paths. Order-item text search runs as a bounded
 * inner-join lookup first so product/variant/add-on terms match across the full
 * history instead of only the current page.
 */
async function fetchStaffOrdersPage(
  client: StaffOrdersClient,
  storeId: string | null,
  queryOptions: NormalizedStaffOrdersQuery
): Promise<StaffOrdersPageResult> {
  let searchTerms = [...queryOptions.searchTerms];
  let searchTruncated = false;

  if (queryOptions.itemSearchPattern) {
    let itemLookup = client
      .from('orders')
      .select('id, order_items!inner(id)')
      .eq('status', 'COMPLETED');
    if (storeId) {
      itemLookup = itemLookup.eq('store_id', storeId);
    }
    if (queryOptions.startDate) {
      itemLookup = itemLookup.gte('business_date', queryOptions.startDate);
    }
    if (queryOptions.endDate) {
      itemLookup = itemLookup.lte('business_date', queryOptions.endDate);
    }
    const pattern = queryOptions.itemSearchPattern;
    const itemRes = await itemLookup
      .or(
        `product_name.ilike.${pattern},variant_label.ilike.${pattern},addon_label.ilike.${pattern}`,
        { foreignTable: 'order_items' }
      )
      .order('client_completed_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(MAX_ITEM_SEARCH_ORDER_IDS + 1);

    if (itemRes.error) {
      return {
        data: [],
        error: itemRes.error.message,
        meta: { has_more: false, next_offset: null, search_truncated: false },
      };
    }
    const matchedRows = (itemRes.data || []) as Array<{ id: string }>;
    searchTruncated = matchedRows.length > MAX_ITEM_SEARCH_ORDER_IDS;
    const matchedIds = matchedRows
      .slice(0, MAX_ITEM_SEARCH_ORDER_IDS)
      .map((row) => row.id)
      .filter((id): id is string => typeof id === 'string' && isValidUUID(id));
    searchTerms = [...searchTerms, ...matchedIds.map((id) => `id.eq.${id}`)];
  }

  let query = client
    .from('orders')
    .select('*, order_items (*), payments (*)')
    .eq('status', 'COMPLETED');
  if (storeId) {
    query = query.eq('store_id', storeId);
  }
  if (queryOptions.startDate) {
    query = query.gte('business_date', queryOptions.startDate);
  }
  if (queryOptions.endDate) {
    query = query.lte('business_date', queryOptions.endDate);
  }
  if (searchTerms.length > 0) {
    query = query.or(searchTerms.join(','));
  }

  // Request one extra row to detect whether another page exists.
  const { data, error } = await query
    .order('client_completed_at', { ascending: false })
    .order('id', { ascending: false })
    .range(queryOptions.offset, queryOptions.offset + queryOptions.limit);

  if (error) {
    return {
      data: [],
      error: error.message,
      meta: { has_more: false, next_offset: null, search_truncated: searchTruncated },
    };
  }
  const rows = data || [];
  const hasMore = rows.length > queryOptions.limit;
  const pageRows = hasMore ? rows.slice(0, queryOptions.limit) : rows;
  return {
    data: pageRows,
    error: null,
    meta: {
      has_more: hasMore,
      next_offset: hasMore ? queryOptions.offset + queryOptions.limit : null,
      search_truncated: searchTruncated,
    },
  };
}

export async function getStaffOrdersAction(
  options?: StaffOrdersQueryOptions
): Promise<ActionResponse> {
  try {
    const auth = await requireStaff();
    const storeId = auth.profile.store_id;

    const normalized = normalizeStaffOrdersQuery(options);
    if (!normalized.ok) {
      return { success: false, error: normalized.error, errorCode: 'VALIDATION_ERROR' };
    }
    const queryOptions = normalized.query;

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      const admin = createServerAdminClient();
      const page = await fetchStaffOrdersPage(admin, auth.staffSession.storeId, queryOptions);
      if (page.error) {
        return { success: false, error: page.error };
      }
      return { success: true, data: page.data, meta: page.meta };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);
    const scopedStoreId = auth.profile.role === 'staff' && storeId ? storeId : null;
    const page = await fetchStaffOrdersPage(supabase, scopedStoreId, queryOptions);
    if (page.error) {
      return { success: false, error: page.error };
    }

    return { success: true, data: page.data, meta: page.meta };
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
