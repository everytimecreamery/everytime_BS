'use server';

import { cookies } from 'next/headers';
import { createClient } from '@/utils/supabase/server';
import { createServerAdminClient } from '@/lib/supabase/server';
import { requireOwner, requireStaff } from '@/lib/auth/rbac';
import { calculateTaxSplitPaise } from '@/lib/pos/calculations';
import { clearBillingActivationWarningCookie } from '@/lib/billing/auto-activate';
import {
  computeDurationSeconds,
  aggregateOrdersForSession,
  fetchOwnerBillingMonitoringForStore,
  type BillingSessionSummary,
  type BillingSessionEventRecord,
  type OwnerTerminalMonitorCard,
  type DelayedOfflineOrderLineItem,
  type DelayedOfflineOrderPayment,
  type DelayedOfflineOrderEventRecord,
  type DelayedOfflineOrderReviewItem,
  type OwnerBillingMonitoringPayload,
} from '@/lib/billing/owner-monitoring';

export type {
  BillingSessionSummary,
  BillingSessionEventRecord,
  OwnerTerminalMonitorCard,
  DelayedOfflineOrderLineItem,
  DelayedOfflineOrderPayment,
  DelayedOfflineOrderEventRecord,
  DelayedOfflineOrderReviewItem,
  OwnerBillingMonitoringPayload,
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BillingSessionActionResult<T = any> {
  success: boolean;
  error?: string;
  data?: T;
}

export interface ActiveCashierOption {
  id: string;
  full_name: string;
  cashier_code: string;
  store_id: string;
  is_active: boolean;
}

export interface TerminalBillingStatusSnapshot {
  server_now: string;
  current_business_date?: string;
  store: {
    id: string;
    name: string;
  };
  terminal: {
    id: string;
    store_id: string;
    terminal_number: string;
    device_name: string | null;
    last_synced_at?: string | null;
  };
  actor: {
    id: string;
    full_name: string;
    role: 'staff' | 'owner';
    cashier_code: string | null;
  };
  active: boolean;
  active_session: {
    session_id: string;
    store_id: string;
    terminal_id: string;
    staff_member_id: string | null;
    staff_member_name: string | null;
    cashier_code: string | null;
    started_at: string;
    started_by: string;
    started_by_name: string | null;
    status: 'ACTIVE';
    order_count: number;
    sales_total_paise: number;
  } | null;
  previous_session: {
    session_id: string;
    store_id: string;
    terminal_id: string;
    staff_member_id: string | null;
    staff_member_name: string | null;
    cashier_code: string | null;
    started_at: string;
    stopped_at: string;
    started_by: string;
    started_by_name: string | null;
    stopped_by: string | null;
    stopped_by_name: string | null;
    stop_reason: string | null;
    status: 'STOPPED';
    order_count: number;
    sales_total_paise: number;
  } | null;
  active_cashiers: ActiveCashierOption[];
}

export interface SessionOrderLineItemDetail {
  id: string;
  menu_item_id: string | null;
  product_name: string;
  variant_label: string | null;
  addon_label: string | null;
  quantity: number;
  unit_price_paise: number;
  addon_price_paise: number;
  effective_unit_price_paise: number;
  total_price_paise: number;
}

export interface SessionOrderPaymentDetail {
  id: string;
  method: 'cash' | 'upi' | 'card';
  amount_paise: number;
  upi_utr: string | null;
  created_at: string;
}

export interface SessionOrderDetail {
  id: string;
  token: string;
  token_terminal: string;
  token_seq: number;
  status: string;
  store_id: string;
  terminal_id: string;
  billing_session_id: string | null;
  cashier_id: string;
  cashier_profile_name: string | null;
  staff_member_id: string | null;
  staff_member_name: string | null;
  cashier_code: string | null;
  subtotal_paise: number;
  discount_paise: number;
  discount_type: string | null;
  discount_reason: string | null;
  tax_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  total_paise: number;
  total_quantity: number;
  client_completed_at: string;
  server_received_at: string;
  business_date: string;
  items: SessionOrderLineItemDetail[];
  payments: SessionOrderPaymentDetail[];
}

export interface BillingSessionDetailPayload {
  server_now: string;
  session: BillingSessionSummary;
  orders: SessionOrderDetail[];
  events: BillingSessionEventRecord[];
}

/**
 * 1. Ensure an active billing session exists for the terminal (idempotent get-or-create).
 * Accessible ONLY by authenticated active Staff (for their store). Owner Portal is strictly monitoring-only.
 * Reuses any existing ACTIVE session without creating duplicates.
 */
export async function ensureActiveBillingSessionAction(input?: {
  storeId?: string | null;
  terminalId?: string | null;
  staffMemberId?: string | null;
}): Promise<BillingSessionActionResult> {
  try {
    const auth = await requireStaff();
    const { profile } = auth;

    if (profile.role !== 'staff') {
      return {
        success: false,
        error:
          'Forbidden: Billing activation is a Staff-only operation. Owner Portal is strictly monitoring-only.',
      };
    }

    const requestedStoreId = input?.storeId ? input.storeId.trim() : null;
    if (requestedStoreId && !UUID_REGEX.test(requestedStoreId)) {
      return { success: false, error: 'Invalid store ID format.' };
    }

    if (
      profile.role === 'staff' &&
      requestedStoreId &&
      requestedStoreId !== profile.store_id
    ) {
      return {
        success: false,
        error: 'Unauthorized: Staff member cannot start billing for another store.',
      };
    }

    const effectiveStoreId =
      profile.role === 'staff'
        ? profile.store_id
        : requestedStoreId || profile.store_id;

    if (!effectiveStoreId) {
      return {
        success: false,
        error: 'Store assignment is required to activate a billing session.',
      };
    }

    const requestedTerminalId = input?.terminalId ? input.terminalId.trim() : null;
    if (requestedTerminalId && !UUID_REGEX.test(requestedTerminalId)) {
      return { success: false, error: 'Invalid terminal ID format.' };
    }

    const requestedStaffMemberId = input?.staffMemberId
      ? input.staffMemberId.trim()
      : null;
    if (requestedStaffMemberId && !UUID_REGEX.test(requestedStaffMemberId)) {
      return { success: false, error: 'Invalid employee selection format.' };
    }

    const cookieStore = await cookies();

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      if (
        requestedStaffMemberId &&
        requestedStaffMemberId !== auth.staffSession.staffMemberId
      ) {
        return {
          success: false,
          error: 'Unauthorized: Cannot start billing under another employee identity.',
        };
      }

      const admin = createServerAdminClient();
      const { data, error } = await admin.rpc(
        'ensure_active_billing_session_as_staff',
        {
          p_session_token_hash: auth.staffSession.tokenHash,
          p_terminal_id: requestedTerminalId,
        }
      );

      if (error) {
        return { success: false, error: error.message };
      }

      clearBillingActivationWarningCookie(cookieStore);
      return {
        success: true,
        data,
      };
    }

    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc(
      'ensure_active_billing_session',
      {
        p_store_id: effectiveStoreId,
        p_terminal_id: requestedTerminalId,
        p_staff_member_id: requestedStaffMemberId,
      }
    );

    if (error) {
      return { success: false, error: error.message };
    }

    clearBillingActivationWarningCookie(cookieStore);
    return {
      success: true,
      data,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to activate billing session.',
    };
  }
}

/**
 * Compatibility wrapper delegating to ensureActiveBillingSessionAction().
 */
export async function startBillingSessionAction(input: {
  storeId?: string | null;
  terminalId?: string | null;
  staffMemberId?: string | null;
}): Promise<BillingSessionActionResult> {
  return ensureActiveBillingSessionAction(input);
}

/**
 * 2. Stop an active billing session (Owner-only authorized stop).
 * Staff members are strictly prohibited from stopping billing sessions.
 */
export async function stopBillingSessionAction(input: {
  sessionId: string;
  stopReason?: string | null;
}): Promise<BillingSessionActionResult> {
  try {
    await requireOwner();

    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    if (!sessionId || !UUID_REGEX.test(sessionId)) {
      return { success: false, error: 'A valid billing session ID is required to stop billing.' };
    }

    const rawReason =
      typeof input.stopReason === 'string' ? input.stopReason.trim() : '';
    if (rawReason.length > 300) {
      return {
        success: false,
        error: 'Stop reason must be 300 characters or fewer.',
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc('stop_billing_session', {
      p_session_id: sessionId,
      p_stop_reason: rawReason || null,
    });

    if (error) {
      return { success: false, error: error.message };
    }

    return {
      success: true,
      data,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to stop billing session.',
    };
  }
}

/**
 * 3. Get authoritative current terminal billing status, previous session, and store active cashiers.
 */
export async function getCurrentBillingSessionAction(
  terminalId?: string | null
): Promise<BillingSessionActionResult<TerminalBillingStatusSnapshot>> {
  try {
    const auth = await requireStaff();

    const cleanTerminalId = terminalId ? terminalId.trim() : null;
    if (cleanTerminalId && !UUID_REGEX.test(cleanTerminalId)) {
      return { success: false, error: 'Invalid terminal ID format.' };
    }

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      const admin = createServerAdminClient();
      const { data, error } = await admin.rpc(
        'get_terminal_billing_status_as_staff',
        {
          p_session_token_hash: auth.staffSession.tokenHash,
          p_terminal_id: cleanTerminalId,
        }
      );

      if (error) {
        return { success: false, error: error.message };
      }

      return {
        success: true,
        data: data as unknown as TerminalBillingStatusSnapshot,
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc(
      'get_terminal_billing_status',
      {
        p_terminal_id: cleanTerminalId,
      }
    );

    if (error) {
      return { success: false, error: error.message };
    }

    return {
      success: true,
      data: data as unknown as TerminalBillingStatusSnapshot,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to fetch current billing session status.',
    };
  }
}

/**
 * 4. List active store employees for sticky cashier operational attribution.
 */
export async function listActiveStaffMembersAction(
  storeId?: string | null
): Promise<BillingSessionActionResult<ActiveCashierOption[]>> {
  try {
    const auth = await requireStaff();
    const { profile } = auth;

    if (profile.role !== 'staff') {
      return {
        success: false,
        error:
          'Forbidden: Billing activation is a Staff-only operation. Owner Portal is strictly monitoring-only.',
      };
    }

    const cleanStoreId = storeId ? storeId.trim() : null;
    if (cleanStoreId && !UUID_REGEX.test(cleanStoreId)) {
      return { success: false, error: 'Invalid store ID format.' };
    }

    if (
      profile.role === 'staff' &&
      cleanStoreId &&
      cleanStoreId !== profile.store_id
    ) {
      return {
        success: false,
        error: 'Unauthorized: Cannot list employees for another store.',
      };
    }

    if (auth.authType === 'staff_pin' && auth.staffSession) {
      const admin = createServerAdminClient();
      const { data, error } = await admin.rpc(
        'list_store_active_cashiers_as_staff',
        {
          p_session_token_hash: auth.staffSession.tokenHash,
        }
      );

      if (error) {
        return { success: false, error: error.message };
      }

      return {
        success: true,
        data: (Array.isArray(data) ? data : []) as unknown as ActiveCashierOption[],
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc(
      'list_store_active_cashiers',
      {
        p_store_id: cleanStoreId || profile.store_id || null,
      }
    );

    if (error) {
      return { success: false, error: error.message };
    }

    return {
      success: true,
      data: (Array.isArray(data) ? data : []) as unknown as ActiveCashierOption[],
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to load active store employees.',
    };
  }
}

/**
 * 5. Get billing session history with session-wise sales summaries.
 */
export async function getBillingSessionHistoryAction(options?: {
  storeId?: string | null;
  terminalId?: string | null;
  limit?: number;
}): Promise<BillingSessionActionResult<BillingSessionSummary[]>> {
  try {
    const auth = await requireStaff();
    const { profile } = auth;

    if (profile.role !== 'staff') {
      return {
        success: false,
        error:
          'Forbidden: Billing activation is a Staff-only operation. Owner Portal is strictly monitoring-only.',
      };
    }

    const requestedStoreId = options?.storeId ? options.storeId.trim() : null;
    if (requestedStoreId && !UUID_REGEX.test(requestedStoreId)) {
      return { success: false, error: 'Invalid store ID format.' };
    }

    const assignedStoreId = profile.store_id ? profile.store_id.trim() : null;
    if (!assignedStoreId || !UUID_REGEX.test(assignedStoreId)) {
      return {
        success: false,
        error: 'Forbidden: Account profile is not assigned to a store.',
      };
    }

    if (requestedStoreId && requestedStoreId !== assignedStoreId) {
      return {
        success: false,
        error:
          profile.role === 'staff'
            ? 'Unauthorized: Staff cannot access session history for another store.'
            : 'Forbidden: Owner does not have access to the requested store.',
      };
    }

    const requestedTerminalId = options?.terminalId
      ? options.terminalId.trim()
      : null;
    if (requestedTerminalId && !UUID_REGEX.test(requestedTerminalId)) {
      return { success: false, error: 'Invalid terminal ID format.' };
    }

    const effectiveStoreId = assignedStoreId;

    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);

    const supabase =
      auth.authType === 'staff_pin'
        ? createServerAdminClient()
        : createClient(await cookies());

    let query = supabase
      .from('billing_sessions')
      .select('*')
      .order('started_at', { ascending: false })
      .limit(limit);

    if (effectiveStoreId) {
      query = query.eq('store_id', effectiveStoreId);
    }
    if (requestedTerminalId) {
      query = query.eq('terminal_id', requestedTerminalId);
    }

    const { data: sessions, error: sessionsError } = await query;
    if (sessionsError) {
      return { success: false, error: sessionsError.message };
    }

    if (!sessions || sessions.length === 0) {
      return { success: true, data: [] };
    }

    const sessionIds = sessions.map((s) => s.id);

    const [storesRes, terminalsRes, profilesRes, staffRes, ordersRes] =
      await Promise.all([
        supabase.from('stores').select('id, name'),
        supabase
          .from('terminals')
          .select('id, store_id, terminal_number, device_name'),
        supabase.from('profiles').select('id, full_name, cashier_code'),
        supabase
          .from('staff_members')
          .select('id, full_name, cashier_code'),
        supabase
          .from('orders')
          .select(
            'id, billing_session_id, cashier_id, staff_member_id, client_completed_at, status, subtotal_paise, discount_paise, tax_paise, cgst_paise, sgst_paise, total_paise, payments(*)'
          )
          .in('billing_session_id', sessionIds)
          .eq('status', 'COMPLETED'),
      ]);

    const storeMap = new Map<string, any>(
      (storesRes.data || []).map((s: any) => [s.id, s])
    );
    const terminalMap = new Map<string, any>(
      (terminalsRes.data || []).map((t: any) => [t.id, t])
    );
    const profileMap = new Map<string, any>(
      (profilesRes.data || []).map((p: any) => [p.id, p])
    );
    const staffMap = new Map<string, any>(
      (staffRes.data || []).map((sm: any) => [sm.id, sm])
    );

    const ordersBySession = new Map<string, any[]>();
    for (const ord of ordersRes.data || []) {
      if (!ord.billing_session_id) continue;
      const arr = ordersBySession.get(ord.billing_session_id) || [];
      arr.push(ord);
      ordersBySession.set(ord.billing_session_id, arr);
    }

    const nowMs = Date.now();
    const summaries: BillingSessionSummary[] = sessions.map((s: any) => {
      const store = storeMap.get(s.store_id);
      const terminal = terminalMap.get(s.terminal_id);
      const staffMember = s.staff_member_id
        ? staffMap.get(s.staff_member_id)
        : null;
      const starter = s.started_by ? profileMap.get(s.started_by) : null;
      const stopper = s.stopped_by
        ? profileMap.get(s.stopped_by)
        : s.stopped_by_staff_member_id
          ? staffMap.get(s.stopped_by_staff_member_id)
          : null;
      const sessionOrders = ordersBySession.get(s.id) || [];
      const totals = aggregateOrdersForSession(sessionOrders);

      // Identify the most recent order's cashier attribution (distinct from session starter)
      let latestOrderStaffId: string | null = null;
      let latestOrderCashierName: string | null = null;
      let latestOrderCashierCode: string | null = null;

      if (sessionOrders.length > 0) {
        const sortedSessionOrders = [...sessionOrders].sort((a, b) => {
          const tA = new Date(a.client_completed_at || 0).getTime();
          const tB = new Date(b.client_completed_at || 0).getTime();
          return tB - tA;
        });
        const latestOrd = sortedSessionOrders[0];
        const ordStaff = latestOrd?.staff_member_id
          ? staffMap.get(latestOrd.staff_member_id)
          : null;
        const ordCashierProfile = latestOrd?.cashier_id
          ? profileMap.get(latestOrd.cashier_id)
          : null;

        latestOrderStaffId = latestOrd?.staff_member_id || null;
        latestOrderCashierName =
          ordStaff?.full_name || ordCashierProfile?.full_name || null;
        latestOrderCashierCode =
          ordStaff?.cashier_code || ordCashierProfile?.cashier_code || null;
      }

      return {
        session_id: s.id,
        store_id: s.store_id,
        store_name: store?.name || 'Everytime Creamery',
        terminal_id: s.terminal_id,
        terminal_number: terminal?.terminal_number || '01',
        device_name: terminal?.device_name || 'Counter Terminal #01',
        staff_member_id: s.staff_member_id,
        staff_member_name:
          staffMember?.full_name || starter?.full_name || null,
        cashier_code:
          staffMember?.cashier_code || starter?.cashier_code || null,
        started_at: s.started_at,
        stopped_at: s.stopped_at,
        started_by: s.started_by || s.staff_member_id,
        started_by_name: starter?.full_name || staffMember?.full_name || null,
        stopped_by: s.stopped_by || s.stopped_by_staff_member_id || null,
        stopped_by_name: stopper?.full_name || null,
        status: s.status,
        stop_reason: s.stop_reason,
        duration_seconds: computeDurationSeconds(
          s.started_at,
          s.stopped_at,
          nowMs
        ),
        latest_order_staff_member_id: latestOrderStaffId,
        latest_order_cashier_name: latestOrderCashierName,
        latest_order_cashier_code: latestOrderCashierCode,
        ...totals,
      };
    });

    return {
      success: true,
      data: summaries,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to load billing session history.',
    };
  }
}

/**
 * 6. Get complete individual order details, items, variants, taxes, payments, and events for a session.
 */
export async function getBillingSessionDetailsAction(
  sessionId: string
): Promise<BillingSessionActionResult<BillingSessionDetailPayload>> {
  try {
    const auth = await requireStaff();
    const { profile } = auth;

    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!cleanId || !UUID_REGEX.test(cleanId)) {
      return { success: false, error: 'Valid billing session ID is required.' };
    }

    const supabase =
      auth.authType === 'staff_pin'
        ? createServerAdminClient()
        : createClient(await cookies());

    const { data: sessionRow, error: sessionError } = await supabase
      .from('billing_sessions')
      .select('*')
      .eq('id', cleanId)
      .maybeSingle();

    if (sessionError) {
      return { success: false, error: sessionError.message };
    }
    if (!sessionRow) {
      return { success: false, error: 'Billing session not found.' };
    }

    if (!profile.store_id || sessionRow.store_id !== profile.store_id) {
      return {
        success: false,
        error:
          profile.role === 'staff'
            ? 'Unauthorized: Cannot view billing session details for another store.'
            : 'Forbidden: Owner does not have access to billing session details for another store.',
      };
    }

    const [
      storeRes,
      terminalRes,
      profilesRes,
      staffRes,
      ordersRes,
      eventsRes,
    ] = await Promise.all([
      supabase
        .from('stores')
        .select('id, name')
        .eq('id', sessionRow.store_id)
        .maybeSingle(),
      supabase
        .from('terminals')
        .select('id, store_id, terminal_number, device_name')
        .eq('id', sessionRow.terminal_id)
        .maybeSingle(),
      supabase.from('profiles').select('id, full_name, cashier_code'),
      supabase
        .from('staff_members')
        .select('id, full_name, cashier_code'),
      supabase
        .from('orders')
        .select('*, order_items(*), payments(*)')
        .eq('billing_session_id', cleanId)
        .eq('status', 'COMPLETED')
        .order('client_completed_at', { ascending: false }),
      supabase
        .from('billing_session_events')
        .select('*')
        .eq('session_id', cleanId)
        .order('created_at', { ascending: true }),
    ]);

    if (ordersRes.error) {
      return { success: false, error: ordersRes.error.message };
    }

    const profileMap = new Map<string, any>(
      (profilesRes.data || []).map((p: any) => [p.id, p])
    );
    const staffMap = new Map<string, any>(
      (staffRes.data || []).map((sm: any) => [sm.id, sm])
    );

    const store = storeRes.data;
    const terminal = terminalRes.data;
    const sessionStaff = sessionRow.staff_member_id
      ? staffMap.get(sessionRow.staff_member_id)
      : null;
    const starter = sessionRow.started_by
      ? profileMap.get(sessionRow.started_by)
      : null;
    const stopper = sessionRow.stopped_by
      ? profileMap.get(sessionRow.stopped_by)
      : sessionRow.stopped_by_staff_member_id
        ? staffMap.get(sessionRow.stopped_by_staff_member_id)
        : null;

    const rawOrders = ordersRes.data || [];
    const totals = aggregateOrdersForSession(rawOrders);
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    // Also pull staff name from event metadata if staff_members table is RLS-restricted for staff
    const rawStartEventMeta = (eventsRes.data || []).find(
      (ev: any) => ev.event_type === 'SESSION_STARTED'
    )?.metadata;
    const startEventMeta = (
      rawStartEventMeta &&
        typeof rawStartEventMeta === 'object' &&
        !Array.isArray(rawStartEventMeta)
        ? rawStartEventMeta
        : {}
    ) as Record<string, unknown>;

    const sessionSummary: BillingSessionSummary = {
      session_id: sessionRow.id,
      store_id: sessionRow.store_id,
      store_name: store?.name || 'Everytime Creamery',
      terminal_id: sessionRow.terminal_id,
      terminal_number: terminal?.terminal_number || '01',
      device_name: terminal?.device_name || 'Counter Terminal #01',
      staff_member_id: sessionRow.staff_member_id,
      staff_member_name:
        sessionStaff?.full_name ||
        (typeof startEventMeta.staff_name === 'string' ? startEventMeta.staff_name : null) ||
        starter?.full_name ||
        null,
      cashier_code:
        sessionStaff?.cashier_code ||
        (typeof startEventMeta.cashier_code === 'string' ? startEventMeta.cashier_code : null) ||
        starter?.cashier_code ||
        null,
      started_at: sessionRow.started_at,
      stopped_at: sessionRow.stopped_at,
      started_by: sessionRow.started_by || sessionRow.staff_member_id || '',
      started_by_name:
        starter?.full_name ||
        sessionStaff?.full_name ||
        (typeof startEventMeta.actor_name === 'string' ? startEventMeta.actor_name : null) ||
        null,
      stopped_by:
        sessionRow.stopped_by || sessionRow.stopped_by_staff_member_id || null,
      stopped_by_name: stopper?.full_name || null,
      status: sessionRow.status,
      stop_reason: sessionRow.stop_reason,
      duration_seconds: computeDurationSeconds(
        sessionRow.started_at,
        sessionRow.stopped_at,
        nowMs
      ),
      ...totals,
    };

    const detailedOrders: SessionOrderDetail[] = rawOrders.map((rec: any) => {
      const cashierProfile = profileMap.get(rec.cashier_id);
      const orderStaff = rec.staff_member_id
        ? staffMap.get(rec.staff_member_id)
        : sessionStaff;

      const items: SessionOrderLineItemDetail[] = (rec.order_items || []).map(
        (it: any) => {
          const unitPrice = Number(it.unit_price_paise || 0);
          const addonPrice = Number(it.addon_price_paise || 0);
          return {
            id: it.id,
            menu_item_id: it.menu_item_id || null,
            product_name: it.product_name,
            variant_label: it.variant_label || null,
            addon_label: it.addon_label || null,
            quantity: Number(it.quantity || 0),
            unit_price_paise: unitPrice,
            addon_price_paise: addonPrice,
            effective_unit_price_paise: unitPrice + addonPrice,
            total_price_paise: Number(it.total_price_paise || 0),
          };
        }
      );

      const payments: SessionOrderPaymentDetail[] = (rec.payments || []).map(
        (p: any) => ({
          id: p.id,
          method: String(p.method || 'cash').toLowerCase() as
            | 'cash'
            | 'upi'
            | 'card',
          amount_paise: Number(p.amount_paise || 0),
          upi_utr: p.upi_utr || null,
          created_at: p.created_at,
        })
      );

      const taxPaise = Number(rec.tax_paise || 0);
      const split =
        rec.cgst_paise != null && rec.sgst_paise != null
          ? {
            cgstPaise: Number(rec.cgst_paise),
            sgstPaise: Number(rec.sgst_paise),
          }
          : calculateTaxSplitPaise(taxPaise);

      const seqStr = String(rec.token_seq ?? 1).padStart(3, '0');
      const token = rec.token_terminal
        ? `${rec.token_terminal}-${seqStr}`
        : `#${seqStr}`;

      return {
        id: rec.id,
        token,
        token_terminal: rec.token_terminal || 'T1',
        token_seq: Number(rec.token_seq || 1),
        status: rec.status,
        store_id: rec.store_id,
        terminal_id: rec.terminal_id,
        billing_session_id: rec.billing_session_id,
        cashier_id: rec.cashier_id,
        cashier_profile_name: cashierProfile?.full_name || null,
        staff_member_id: rec.staff_member_id || sessionRow.staff_member_id || null,
        staff_member_name:
          orderStaff?.full_name ||
          sessionSummary.staff_member_name ||
          cashierProfile?.full_name ||
          null,
        cashier_code:
          orderStaff?.cashier_code ||
          sessionSummary.cashier_code ||
          cashierProfile?.cashier_code ||
          null,
        subtotal_paise: Number(rec.subtotal_paise || 0),
        discount_paise: Number(rec.discount_paise || 0),
        discount_type: rec.discount_type || null,
        discount_reason: rec.discount_reason || null,
        tax_paise: taxPaise,
        cgst_paise: split.cgstPaise,
        sgst_paise: split.sgstPaise,
        total_paise: Number(rec.total_paise || 0),
        total_quantity: items.reduce((sum, item) => sum + item.quantity, 0),
        client_completed_at: rec.client_completed_at,
        server_received_at: rec.server_received_at || rec.client_completed_at,
        business_date: rec.business_date,
        items,
        payments,
      };
    });

    const events: BillingSessionEventRecord[] = (eventsRes.data || []).map(
      (ev: any) => {
        const actor = ev.actor_id ? profileMap.get(ev.actor_id) : null;
        const sm = ev.staff_member_id ? staffMap.get(ev.staff_member_id) : null;
        const meta =
          ev.metadata && typeof ev.metadata === 'object' ? ev.metadata : {};
        return {
          id: ev.id,
          session_id: ev.session_id,
          store_id: ev.store_id,
          store_name: store?.name || 'Everytime Creamery',
          terminal_id: ev.terminal_id,
          terminal_number: terminal?.terminal_number || '01',
          device_name: terminal?.device_name || 'Counter Terminal #01',
          event_type: ev.event_type,
          actor_id: ev.actor_id || ev.staff_member_id,
          actor_name:
            actor?.full_name || sm?.full_name || meta.actor_name || null,
          staff_member_id: ev.staff_member_id,
          staff_member_name: sm?.full_name || meta.staff_name || null,
          cashier_code: sm?.cashier_code || meta.cashier_code || null,
          reason: ev.reason || null,
          metadata: meta,
          created_at: ev.created_at,
        };
      }
    );

    return {
      success: true,
      data: {
        server_now: nowIso,
        session: sessionSummary,
        orders: detailedOrders,
        events,
      },
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to fetch billing session details.',
    };
  }
}

/**
 * 7. Get live Owner monitoring dashboard data strictly scoped to the owner's assigned store.
 * Strictly Owner-only.
 */
export async function getOwnerBillingMonitoringAction(options?: {
  storeId?: string | null;
  historyLimit?: number;
}): Promise<BillingSessionActionResult<OwnerBillingMonitoringPayload>> {
  try {
    const { profile } = await requireOwner();

    const ownerStoreId = profile.store_id ? profile.store_id.trim() : null;
    if (!ownerStoreId || !UUID_REGEX.test(ownerStoreId)) {
      return {
        success: false,
        error: 'Forbidden: Owner profile is not assigned to a store.',
      };
    }

    const requestedStoreId = options?.storeId ? options.storeId.trim() : null;
    if (requestedStoreId && !UUID_REGEX.test(requestedStoreId)) {
      return { success: false, error: 'Invalid store ID format.' };
    }

    if (requestedStoreId && requestedStoreId !== ownerStoreId) {
      return {
        success: false,
        error: 'Forbidden: Owner does not have access to the requested store.',
      };
    }

    const effectiveStoreId = ownerStoreId;
    const historyLimit = Math.min(Math.max(options?.historyLimit ?? 50, 1), 200);

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    return await fetchOwnerBillingMonitoringForStore(
      supabase,
      effectiveStoreId,
      historyLimit
    );
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to load owner billing monitoring data.',
    };
  }
}

/**
 * 8. Authoritative Owner-only approval or rejection of a delayed offline order.
 * Strict two-choice approval date policy:
 *   - 'SERVER_RECEIVED_DATE' (default)
 *   - 'CLAIMED_DATE' (only permitted when database validated claimed_business_date_valid = true)
 * Arbitrary owner approval dates are rejected both here and at the PostgreSQL layer.
 */
export async function reviewDelayedOfflineOrderAction(input: {
  delayedOrderId: string;
  decision: 'APPROVED' | 'REJECTED';
  reason?: string | null;
  approvalDateChoice?: 'SERVER_RECEIVED_DATE' | 'CLAIMED_DATE';
  approvedBusinessDate?: string | null;
}): Promise<BillingSessionActionResult> {
  try {
    await requireOwner();

    const cleanId =
      typeof input.delayedOrderId === 'string'
        ? input.delayedOrderId.trim()
        : '';
    if (!cleanId || !UUID_REGEX.test(cleanId)) {
      return {
        success: false,
        error: 'A valid delayed offline order ID is required.',
      };
    }

    const decision =
      typeof input.decision === 'string'
        ? input.decision.trim().toUpperCase()
        : '';
    if (decision !== 'APPROVED' && decision !== 'REJECTED') {
      return {
        success: false,
        error: 'Decision must be APPROVED or REJECTED.',
      };
    }

    const cleanReason =
      typeof input.reason === 'string' ? input.reason.trim() : '';
    if (decision === 'REJECTED' && !cleanReason) {
      return {
        success: false,
        error: 'A rejection reason is mandatory when rejecting a delayed offline order.',
      };
    }

    if (cleanReason.length > 500) {
      return {
        success: false,
        error: 'Reason must be 500 characters or fewer.',
      };
    }

    const rawChoice =
      input.approvalDateChoice !== undefined
        ? String(input.approvalDateChoice).trim().toUpperCase()
        : 'SERVER_RECEIVED_DATE';

    if (
      decision === 'APPROVED' &&
      rawChoice !== 'SERVER_RECEIVED_DATE' &&
      rawChoice !== 'CLAIMED_DATE'
    ) {
      return {
        success: false,
        error:
          'Approval date choice must be SERVER_RECEIVED_DATE or CLAIMED_DATE. Arbitrary dates are not permitted.',
      };
    }

    const cleanApprovedDate =
      typeof input.approvedBusinessDate === 'string' && input.approvedBusinessDate.trim()
        ? input.approvedBusinessDate.trim()
        : null;

    if (cleanApprovedDate && !/^\d{4}-\d{2}-\d{2}$/.test(cleanApprovedDate)) {
      return {
        success: false,
        error: 'Approved business date must be in YYYY-MM-DD format.',
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const rpcArgs: Record<string, unknown> = {
      p_delayed_order_id: cleanId,
      p_decision: decision,
      p_reason: cleanReason || null,
    };

    if (decision === 'APPROVED') {
      rpcArgs.p_approval_date_choice = rawChoice;
      rpcArgs.p_approved_business_date = cleanApprovedDate;
    }

    const { data, error } = await (
      supabase as unknown as {
        rpc: (
          fn: string,
          args: Record<string, unknown>
        ) => Promise<{ data: unknown; error: { message: string } | null }>;
      }
    ).rpc('review_delayed_offline_order', rpcArgs);

    if (error) {
      return { success: false, error: error.message };
    }

    return {
      success: true,
      data,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to process delayed offline order review.',
    };
  }
}

export interface BusinessDayUnresolvedItem {
  code: string;
  severity: 'BLOCKING' | 'ACKNOWLEDGE';
  count: number;
  amount_paise?: number;
  message: string;
}

export interface BusinessDayOverviewPayload {
  server_now: string;
  store_id: string;
  store_name: string | null;
  current_business_date: string;
  business_date: string;
  business_day: {
    id: string;
    store_id: string;
    business_date: string;
    status: 'OPEN' | 'CLOSED';
    opening_float_paise: number;
    opened_at: string;
    opened_by: string;
    opened_by_name: string | null;
    opening_notes: string | null;
    closed_at: string | null;
    closed_by: string | null;
    closed_by_name: string | null;
    closing_notes: string | null;
    close_acknowledgements: BusinessDayUnresolvedItem[];
    amendment_pending: boolean;
  } | null;
  has_open_day: boolean;
  open_business_date: string | null;
  financials: {
    active_billing_sessions: number;
    sales: {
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
    payments: {
      cash_paise: number;
      upi_paise: number;
      card_paise: number;
      total_collected_paise: number;
      payment_count: number;
      discrepancy_count: number;
    };
    delayed: {
      pending_count: number;
      pending_total_paise: number;
    };
  };
  cash_position: {
    status: string;
    opening_float_paise: number;
    cash_sales_paise: number;
    expected_closing_cash_paise: number;
    counted_cash_paise: number | null;
    difference_paise: number | null;
  };
  unresolved_items: BusinessDayUnresolvedItem[];
  z_reports: Array<{
    id: string;
    version: number;
    report_type: string;
    status: string;
    total_orders: number;
    gross_sales_paise: number;
    discount_paise: number;
    tax_paise: number;
    net_sales_paise: number;
    cash_collected_paise: number;
    upi_collected_paise: number;
    card_collected_paise: number;
    total_collected_paise: number;
    created_at: string;
    generated_by_name?: string | null;
  }>;
}

/**
 * 9. Owner-only authoritative Business Day Overview (Reports & Z-Report / Daily Closure).
 */
export async function getBusinessDayOverviewAction(options?: {
  businessDate?: string | null;
}): Promise<BillingSessionActionResult<BusinessDayOverviewPayload>> {
  try {
    const { profile } = await requireOwner();
    const storeId = profile.store_id?.trim() || null;
    if (!storeId || !UUID_REGEX.test(storeId)) {
      return {
        success: false,
        error: 'Forbidden: Owner account is not assigned to a store.',
      };
    }

    const cleanDate = options?.businessDate?.trim() || null;
    if (cleanDate && !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      return {
        success: false,
        error: 'Business date must be in YYYY-MM-DD format.',
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc(
      'get_business_day_overview',
      {
        p_store_id: storeId,
        p_business_date: cleanDate,
      }
    );

    if (error) {
      return { success: false, error: error.message };
    }

    return {
      success: true,
      data: data as unknown as BusinessDayOverviewPayload,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to load business day overview.',
    };
  }
}

/**
 * 10. Owner-only list of recent business days for Daily Closure & Z-Report history.
 */
export async function listBusinessDaysAction(
  limit: number = 30
): Promise<BillingSessionActionResult<any[]>> {
  try {
    const { profile } = await requireOwner();
    const storeId = profile.store_id?.trim() || null;
    if (!storeId || !UUID_REGEX.test(storeId)) {
      return {
        success: false,
        error: 'Forbidden: Owner account is not assigned to a store.',
      };
    }

    const safeLimit = Math.min(Math.max(Math.floor(limit || 30), 1), 90);
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc('list_business_days', {
      p_store_id: storeId,
      p_limit: safeLimit,
    });

    if (error) {
      return { success: false, error: error.message };
    }

    return {
      success: true,
      data: Array.isArray(data) ? data : [],
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error ? err.message : 'Failed to load business days.',
    };
  }
}

/**
 * 11. Owner-only explicit Open Business Day action.
 */
export async function openBusinessDayAction(input?: {
  businessDate?: string | null;
  openingFloatPaise?: number;
  notes?: string | null;
}): Promise<BillingSessionActionResult> {
  try {
    const { profile } = await requireOwner();
    const storeId = profile.store_id?.trim() || null;
    if (!storeId || !UUID_REGEX.test(storeId)) {
      return {
        success: false,
        error: 'Forbidden: Owner account is not assigned to a store.',
      };
    }

    const cleanDate = input?.businessDate?.trim() || null;
    if (cleanDate && !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      return {
        success: false,
        error: 'Business date must be in YYYY-MM-DD format.',
      };
    }

    const openingFloatPaise =
      typeof input?.openingFloatPaise === 'number' &&
        Number.isInteger(input.openingFloatPaise)
        ? input.openingFloatPaise
        : 0;
    if (openingFloatPaise < 0 || openingFloatPaise > 100_000_000_000) {
      return {
        success: false,
        error: 'Opening cash float must be a non-negative integer amount in paise.',
      };
    }

    const cleanNotes = typeof input?.notes === 'string' ? input.notes.trim() : '';
    if (cleanNotes.length > 500) {
      return {
        success: false,
        error: 'Notes must be 500 characters or fewer.',
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc('open_business_day', {
      p_store_id: storeId,
      p_business_date: cleanDate,
      p_opening_float_paise: openingFloatPaise,
      p_notes: cleanNotes || null,
    });

    if (error) {
      return { success: false, error: error.message };
    }

    return { success: true, data };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error ? err.message : 'Failed to open business day.',
    };
  }
}

/**
 * 12. Owner-only Cash Reconciliation revision entry.
 */
export async function recordCashReconciliationAction(input: {
  businessDayId: string;
  countedCashPaise: number;
  responsibleStaffMemberId?: string | null;
  notes?: string | null;
}): Promise<BillingSessionActionResult> {
  try {
    await requireOwner();

    const businessDayId =
      typeof input.businessDayId === 'string' ? input.businessDayId.trim() : '';
    if (!businessDayId || !UUID_REGEX.test(businessDayId)) {
      return {
        success: false,
        error: 'A valid business day ID is required.',
      };
    }

    if (
      typeof input.countedCashPaise !== 'number' ||
      !Number.isInteger(input.countedCashPaise) ||
      input.countedCashPaise < 0 ||
      input.countedCashPaise > 100_000_000_000
    ) {
      return {
        success: false,
        error: 'Counted cash must be a non-negative integer amount in paise.',
      };
    }

    const cleanStaffId = input.responsibleStaffMemberId?.trim() || null;
    if (cleanStaffId && !UUID_REGEX.test(cleanStaffId)) {
      return {
        success: false,
        error: 'Invalid responsible staff member ID format.',
      };
    }

    const cleanNotes = typeof input.notes === 'string' ? input.notes.trim() : '';
    if (cleanNotes.length > 500) {
      return {
        success: false,
        error: 'Notes must be 500 characters or fewer.',
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc(
      'record_cash_reconciliation',
      {
        p_business_day_id: businessDayId,
        p_counted_cash_paise: input.countedCashPaise,
        p_responsible_staff_member_id: cleanStaffId,
        p_notes: cleanNotes || null,
      }
    );

    if (error) {
      return { success: false, error: error.message };
    }

    return { success: true, data };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to record cash reconciliation.',
    };
  }
}

/**
 * 13. Owner-only Transactional Daily Closure & Authorized Billing Stop.
 * Atomically stops active store billing sessions, logs SESSION_STOPPED audit
 * events, validates all business-day unresolved items, closes the business day,
 * and generates the immutable ORIGINAL Z-Report in one database transaction.
 */
export async function closeBusinessDayWithBillingStopAction(input: {
  businessDayId: string;
  closingNotes?: string | null;
  acknowledgeUnresolved?: boolean;
  stopReason?: string | null;
}): Promise<BillingSessionActionResult> {
  try {
    await requireOwner();

    const businessDayId =
      typeof input.businessDayId === 'string' ? input.businessDayId.trim() : '';
    if (!businessDayId || !UUID_REGEX.test(businessDayId)) {
      return {
        success: false,
        error: 'A valid business day ID is required to close the business day.',
      };
    }

    const cleanNotes =
      typeof input.closingNotes === 'string' ? input.closingNotes.trim() : '';
    if (cleanNotes.length > 500) {
      return {
        success: false,
        error: 'Closing notes must be 500 characters or fewer.',
      };
    }

    const cleanStopReason =
      typeof input.stopReason === 'string' ? input.stopReason.trim() : '';
    if (cleanStopReason.length > 300) {
      return {
        success: false,
        error: 'Stop reason must be 300 characters or fewer.',
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc(
      'close_business_day_and_stop_billing',
      {
        p_business_day_id: businessDayId,
        p_closing_notes: cleanNotes || null,
        p_acknowledge_unresolved: Boolean(input.acknowledgeUnresolved),
        p_stop_reason: cleanStopReason || null,
      }
    );

    if (error) {
      return { success: false, error: error.message };
    }

    return {
      success: true,
      data,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to complete authorized business day closure.',
    };
  }
}
