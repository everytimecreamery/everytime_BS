import { calculateTaxSplitPaise } from '@/lib/pos/calculations';

export interface BillingSessionSummary {
  session_id: string;
  store_id: string;
  store_name?: string;
  terminal_id: string;
  terminal_number?: string;
  device_name?: string;
  staff_member_id: string | null;
  staff_member_name: string | null;
  cashier_code: string | null;
  started_at: string;
  stopped_at: string | null;
  started_by: string;
  started_by_name: string | null;
  stopped_by: string | null;
  stopped_by_name: string | null;
  status: 'ACTIVE' | 'STOPPED';
  stop_reason: string | null;
  duration_seconds: number;
  order_count: number;
  subtotal_paise: number;
  discount_paise: number;
  tax_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  sales_total_paise: number;
  cash_paise: number;
  upi_paise: number;
  card_paise: number;
  latest_order_staff_member_id?: string | null;
  latest_order_cashier_name?: string | null;
  latest_order_cashier_code?: string | null;
}

export interface BillingSessionEventRecord {
  id: string;
  session_id: string;
  store_id: string;
  store_name?: string;
  terminal_id: string;
  terminal_number?: string;
  device_name?: string | null;
  event_type: 'SESSION_STARTED' | 'SESSION_STOPPED';
  actor_id: string;
  actor_name: string | null;
  staff_member_id: string | null;
  staff_member_name: string | null;
  cashier_code: string | null;
  reason: string | null;
  metadata: Record<string, any>;
  created_at: string;
}

export interface OwnerTerminalMonitorCard {
  store_id: string;
  store_name: string;
  terminal_id: string;
  terminal_number: string;
  device_name: string | null;
  last_synced_at?: string | null;
  billing_active: boolean;
  status: 'ON' | 'OFF';
  active_session: BillingSessionSummary | null;
  last_session: BillingSessionSummary | null;
  last_event: BillingSessionEventRecord | null;
}

export interface DelayedOfflineOrderLineItem {
  menu_item_id: string | null;
  product_name: string;
  variant_label: string | null;
  addon_label: string | null;
  quantity: number;
  unit_price_paise: number;
  addon_price_paise: number;
  total_price_paise: number;
}

export interface DelayedOfflineOrderPayment {
  method: 'cash' | 'upi' | 'card';
  amount_paise: number;
  upi_utr: string | null;
}

export interface DelayedOfflineOrderEventRecord {
  id: string;
  delayed_order_id: string;
  store_id: string;
  terminal_id: string;
  billing_session_id: string;
  event_type: 'QUEUED_FOR_REVIEW' | 'APPROVED' | 'REJECTED';
  actor_id: string;
  actor_name: string | null;
  actor_role: 'staff' | 'owner';
  reason: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface DelayedOfflineOrderReviewItem {
  id: string;
  token: string;
  token_terminal: string;
  token_seq: number | null;
  store_id: string;
  store_name: string;
  terminal_id: string;
  terminal_number: string;
  device_name: string | null;
  billing_session_id: string;
  session_started_at: string | null;
  session_stopped_at: string | null;
  session_status: 'ACTIVE' | 'STOPPED' | string;
  cashier_id: string;
  cashier_profile_name: string | null;
  staff_member_id: string | null;
  staff_member_name: string | null;
  cashier_code: string | null;
  subtotal_paise: number;
  discount_paise: number;
  discount_percent: number;
  discount_type: string | null;
  discount_reason: string | null;
  tax_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  total_paise: number;
  items: DelayedOfflineOrderLineItem[];
  payments: DelayedOfflineOrderPayment[];
  client_completed_at: string;
  client_timestamp_untrusted: boolean;
  server_received_at: string;
  server_received_date?: string | null;
  claimed_business_date?: string | null;
  claimed_business_date_valid?: boolean;
  approved_business_date_choice?: 'SERVER_RECEIVED_DATE' | 'CLAIMED_DATE' | null;
  approved_business_date?: string | null;
  queue_reason_code?: string | null;
  business_date: string;
  review_status: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
  reviewed_by: string | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
  rejection_reason: string | null;
  approved_order_id: string | null;
  events: DelayedOfflineOrderEventRecord[];
}

export interface OwnerBillingMonitoringPayload {
  server_now: string;
  store_id?: string;
  terminals: OwnerTerminalMonitorCard[];
  active_sessions: BillingSessionSummary[];
  historical_sessions: BillingSessionSummary[];
  recent_events: BillingSessionEventRecord[];
  delayed_offline_orders?: DelayedOfflineOrderReviewItem[];
  pending_delayed_review_count?: number;
}

export function computeDurationSeconds(
  startedAt: string,
  stoppedAt: string | null,
  referenceNowMs: number
): number {
  const startMs = new Date(startedAt).getTime();
  const endMs = stoppedAt ? new Date(stoppedAt).getTime() : referenceNowMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.floor((endMs - startMs) / 1000));
}

export function aggregateOrdersForSession(orders: any[]) {
  let orderCount = 0;
  let subtotalPaise = 0;
  let discountPaise = 0;
  let taxPaise = 0;
  let cgstPaise = 0;
  let sgstPaise = 0;
  let salesTotalPaise = 0;
  let cashPaise = 0;
  let upiPaise = 0;
  let cardPaise = 0;

  for (const ord of orders) {
    if (ord.status !== 'COMPLETED') continue;
    orderCount += 1;
    subtotalPaise += Number(ord.subtotal_paise || 0);
    discountPaise += Number(ord.discount_paise || 0);
    const ordTax = Number(ord.tax_paise || 0);
    taxPaise += ordTax;

    if (ord.cgst_paise != null && ord.sgst_paise != null) {
      cgstPaise += Number(ord.cgst_paise);
      sgstPaise += Number(ord.sgst_paise);
    } else {
      const split = calculateTaxSplitPaise(ordTax);
      cgstPaise += split.cgstPaise;
      sgstPaise += split.sgstPaise;
    }

    salesTotalPaise += Number(ord.total_paise || 0);

    const payments = Array.isArray(ord.payments) ? ord.payments : [];
    if (payments.length > 0) {
      for (const p of payments) {
        const amt = Number(p.amount_paise || 0);
        const m = String(p.method || '').toLowerCase();
        if (m === 'cash') cashPaise += amt;
        else if (m === 'upi') upiPaise += amt;
        else if (m === 'card') cardPaise += amt;
      }
    }
  }

  return {
    order_count: orderCount,
    subtotal_paise: subtotalPaise,
    discount_paise: discountPaise,
    tax_paise: taxPaise,
    cgst_paise: cgstPaise,
    sgst_paise: sgstPaise,
    sales_total_paise: salesTotalPaise,
    cash_paise: cashPaise,
    upi_paise: upiPaise,
    card_paise: cardPaise,
  };
}

/**
 * Fetches read-only store-scoped billing monitoring snapshot using an already
 * authenticated Owner Supabase client (RLS enforced).
 */
export async function fetchOwnerBillingMonitoringForStore(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  effectiveStoreId: string,
  historyLimit = 50
): Promise<
  | { success: true; data: OwnerBillingMonitoringPayload }
  | { success: false; error: string }
> {
  const storesQuery = supabase
    .from('stores')
    .select('id, name')
    .eq('id', effectiveStoreId)
    .order('name');

  const terminalsQuery = supabase
    .from('terminals')
    .select('*')
    .eq('store_id', effectiveStoreId)
    .order('terminal_number', { ascending: true });

  const profilesQuery = supabase
    .from('profiles')
    .select('id, full_name, cashier_code')
    .eq('store_id', effectiveStoreId);

  const staffQuery = supabase
    .from('staff_members')
    .select('id, full_name, cashier_code')
    .eq('store_id', effectiveStoreId);

  const sessionsQuery = supabase
    .from('billing_sessions')
    .select('*')
    .eq('store_id', effectiveStoreId)
    .order('started_at', { ascending: false })
    .limit(historyLimit);

  const eventsQuery = supabase
    .from('billing_session_events')
    .select('*')
    .eq('store_id', effectiveStoreId)
    .order('created_at', { ascending: false })
    .limit(40);

  const [
    storesRes,
    terminalsRes,
    profilesRes,
    staffRes,
    sessionsRes,
    eventsRes,
  ] = await Promise.all([
    storesQuery,
    terminalsQuery,
    profilesQuery,
    staffQuery,
    sessionsQuery,
    eventsQuery,
  ]);

  if (sessionsRes.error) {
    return { success: false, error: sessionsRes.error.message };
  }
  if (terminalsRes.error) {
    return { success: false, error: terminalsRes.error.message };
  }

  const stores = storesRes.data || [];
  const terminals = terminalsRes.data || [];
  const sessions = sessionsRes.data || [];
  const rawEvents = eventsRes.data || [];

  const storeMap = new Map<string, any>(stores.map((s: any) => [s.id, s]));
  const terminalMap = new Map<string, any>(
    terminals.map((t: any) => [t.id, t])
  );
  const profileMap = new Map<string, any>(
    (profilesRes.data || []).map((p: any) => [p.id, p])
  );
  const staffMap = new Map<string, any>(
    (staffRes.data || []).map((sm: any) => [sm.id, sm])
  );

  const sessionIds = sessions.map((s: any) => s.id);
  const ordersBySession = new Map<string, any[]>();

  if (sessionIds.length > 0) {
    const { data: sessionOrders, error: ordersError } = await supabase
      .from('orders')
      .select(
        'id, billing_session_id, cashier_id, staff_member_id, client_completed_at, status, subtotal_paise, discount_paise, tax_paise, cgst_paise, sgst_paise, total_paise, payments(*)'
      )
      .eq('store_id', effectiveStoreId)
      .in('billing_session_id', sessionIds)
      .eq('status', 'COMPLETED');

    if (!ordersError && sessionOrders) {
      for (const ord of sessionOrders) {
        if (!ord.billing_session_id) continue;
        const arr = ordersBySession.get(ord.billing_session_id) || [];
        arr.push(ord);
        ordersBySession.set(ord.billing_session_id, arr);
      }
    }
  }

  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  const mappedSessions: BillingSessionSummary[] = sessions.map((s: any) => {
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

  const mappedEvents: BillingSessionEventRecord[] = rawEvents.map(
    (ev: any) => {
      const store = storeMap.get(ev.store_id);
      const terminal = terminalMap.get(ev.terminal_id);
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

  const terminalCards: OwnerTerminalMonitorCard[] = terminals.map(
    (term: any) => {
      const store = storeMap.get(term.store_id);
      const termSessions = mappedSessions.filter(
        (s) => s.terminal_id === term.id
      );
      const activeSession =
        termSessions.find((s) => s.status === 'ACTIVE') || null;
      const lastStoppedSession =
        termSessions.find((s) => s.status === 'STOPPED') || null;
      const lastEvent =
        mappedEvents.find((ev) => ev.terminal_id === term.id) || null;

      return {
        store_id: term.store_id,
        store_name: store?.name || 'Everytime Creamery',
        terminal_id: term.id,
        terminal_number: term.terminal_number || '01',
        device_name:
          term.device_name ||
          `Counter Terminal #${term.terminal_number || '01'}`,
        last_synced_at: term.last_synced_at || null,
        billing_active: activeSession !== null,
        status: activeSession ? 'ON' : 'OFF',
        active_session: activeSession,
        last_session: lastStoppedSession,
        last_event: lastEvent,
      };
    }
  );

  let delayedOfflineOrders: DelayedOfflineOrderReviewItem[] = [];
  let pendingDelayedReviewCount = 0;

  try {
    type DelayedQueryChain = {
      eq?: (col: string, val: string) => DelayedQueryChain;
    } & PromiseLike<{ data?: Array<Record<string, unknown>> }>;

    const delayedQuery: DelayedQueryChain = (
      supabase as unknown as {
        from: (tbl: string) => {
          select: (cols: string) => {
            eq: (col: string, val: string) => {
              order: (
                col: string,
                opts: { ascending: boolean }
              ) => DelayedQueryChain;
            };
          };
        };
      }
    )
      .from('delayed_offline_orders')
      .select('*')
      .eq('store_id', effectiveStoreId)
      .order('server_received_at', { ascending: false });

    const delayedRes = await delayedQuery;
    const rawDelayed: Array<Record<string, unknown>> = (
      Array.isArray(delayedRes?.data) ? delayedRes.data : []
    ).filter((d) => String(d.store_id || '') === effectiveStoreId);

    if (rawDelayed.length > 0) {
      const delayedIds = rawDelayed.map((d) => String(d.id));
      let rawDelayedEvents: Array<Record<string, unknown>> = [];
      try {
        const evRes = await (supabase as unknown as {
          from: (tbl: string) => {
            select: (cols: string) => {
              eq: (col: string, val: string) => {
                in: (col: string, vals: string[]) => {
                  order: (
                    col: string,
                    opts: { ascending: boolean }
                  ) => Promise<{ data?: Array<Record<string, unknown>> }>;
                };
              };
            };
          };
        })
          .from('delayed_offline_order_events')
          .select('*')
          .eq('store_id', effectiveStoreId)
          .in('delayed_order_id', delayedIds)
          .order('created_at', { ascending: true });
        if (Array.isArray(evRes?.data)) {
          rawDelayedEvents = evRes.data.filter(
            (ev) => String(ev.store_id || '') === effectiveStoreId
          );
        }
      } catch {
        // ignore event lookup errors
      }

      const eventsByDelayedOrder = new Map<
        string,
        DelayedOfflineOrderEventRecord[]
      >();
      for (const ev of rawDelayedEvents) {
        const actorId = ev.actor_id ? String(ev.actor_id) : '';
        const staffMemberId = ev.staff_member_id
          ? String(ev.staff_member_id)
          : '';
        const delayedOrderId = String(ev.delayed_order_id || '');
        const actorProf = actorId ? profileMap.get(actorId) : null;
        const actorStaff = staffMemberId ? staffMap.get(staffMemberId) : null;
        const meta =
          ev.metadata && typeof ev.metadata === 'object'
            ? (ev.metadata as Record<string, unknown>)
            : {};
        const list = eventsByDelayedOrder.get(delayedOrderId) || [];
        list.push({
          id: String(ev.id || ''),
          delayed_order_id: delayedOrderId,
          store_id: String(ev.store_id || ''),
          terminal_id: String(ev.terminal_id || ''),
          billing_session_id: String(ev.billing_session_id || ''),
          event_type: ev.event_type as
            | 'QUEUED_FOR_REVIEW'
            | 'APPROVED'
            | 'REJECTED',
          actor_id: actorId || staffMemberId,
          actor_name:
            actorProf?.full_name ||
            actorStaff?.full_name ||
            (typeof meta.actor_name === 'string' ? meta.actor_name : null) ||
            (typeof meta.reviewer_name === 'string'
              ? meta.reviewer_name
              : null),
          actor_role: (ev.actor_role as 'staff' | 'owner') || 'staff',
          reason: typeof ev.reason === 'string' ? ev.reason : null,
          metadata: meta,
          created_at: String(ev.created_at || ''),
        });
        eventsByDelayedOrder.set(delayedOrderId, list);
      }

      const sessionMap = new Map<string, Record<string, unknown>>(
        sessions.map((s: Record<string, unknown>) => [String(s.id), s])
      );

      delayedOfflineOrders = rawDelayed.map((rec) => {
        const recId = String(rec.id || '');
        const recStoreId = String(rec.store_id || '');
        const recTerminalId = String(rec.terminal_id || '');
        const recSessionId = String(rec.billing_session_id || '');
        const recCashierId = String(rec.cashier_id || '');
        const recStaffMemberId = rec.staff_member_id
          ? String(rec.staff_member_id)
          : null;
        const recReviewedBy = rec.reviewed_by ? String(rec.reviewed_by) : null;

        const store = storeMap.get(recStoreId);
        const terminal = terminalMap.get(recTerminalId);
        const sess = sessionMap.get(recSessionId);
        const cashierProf = profileMap.get(recCashierId);
        const staffMember = recStaffMemberId
          ? staffMap.get(recStaffMemberId)
          : null;
        const reviewerProf = recReviewedBy
          ? profileMap.get(recReviewedBy)
          : null;

        const seqNum = rec.token_seq != null ? Number(rec.token_seq) : null;
        const tokenTerm =
          typeof rec.token_terminal === 'string' && rec.token_terminal
            ? rec.token_terminal
            : 'T1';
        const token =
          seqNum != null && seqNum > 0
            ? `${tokenTerm}-${String(seqNum).padStart(3, '0')}`
            : `${tokenTerm}-PENDING`;

        return {
          id: recId,
          token,
          token_terminal: tokenTerm,
          token_seq: seqNum,
          store_id: recStoreId,
          store_name: store?.name || 'Everytime Creamery',
          terminal_id: recTerminalId,
          terminal_number: terminal?.terminal_number || '01',
          device_name:
            terminal?.device_name ||
            `Counter Terminal #${terminal?.terminal_number || '01'}`,
          billing_session_id: recSessionId,
          session_started_at:
            typeof sess?.started_at === 'string' ? sess.started_at : null,
          session_stopped_at:
            typeof sess?.stopped_at === 'string' ? sess.stopped_at : null,
          session_status:
            typeof sess?.status === 'string' ? sess.status : 'STOPPED',
          cashier_id: recCashierId,
          cashier_profile_name: cashierProf?.full_name || null,
          staff_member_id: recStaffMemberId,
          staff_member_name:
            staffMember?.full_name || cashierProf?.full_name || null,
          cashier_code:
            staffMember?.cashier_code || cashierProf?.cashier_code || null,
          subtotal_paise: Number(rec.subtotal_paise || 0),
          discount_paise: Number(rec.discount_paise || 0),
          discount_percent: Number(rec.discount_percent || 0),
          discount_type:
            typeof rec.discount_type === 'string' ? rec.discount_type : null,
          discount_reason:
            typeof rec.discount_reason === 'string'
              ? rec.discount_reason
              : null,
          tax_paise: Number(rec.tax_paise || 0),
          cgst_paise: Number(rec.cgst_paise || 0),
          sgst_paise: Number(rec.sgst_paise || 0),
          total_paise: Number(rec.total_paise || 0),
          items: Array.isArray(rec.items)
            ? (rec.items as DelayedOfflineOrderLineItem[])
            : [],
          payments: Array.isArray(rec.payments)
            ? (rec.payments as DelayedOfflineOrderPayment[])
            : [],
          client_completed_at: String(rec.client_completed_at || ''),
          client_timestamp_untrusted: rec.client_timestamp_untrusted !== false,
          server_received_at: String(rec.server_received_at || ''),
          server_received_date:
            typeof rec.server_received_date === 'string'
              ? rec.server_received_date
              : String(rec.business_date || '') || null,
          claimed_business_date:
            typeof rec.claimed_business_date === 'string'
              ? rec.claimed_business_date
              : null,
          claimed_business_date_valid: Boolean(rec.claimed_business_date_valid),
          approved_business_date_choice:
            rec.approved_business_date_choice === 'SERVER_RECEIVED_DATE' ||
            rec.approved_business_date_choice === 'CLAIMED_DATE'
              ? rec.approved_business_date_choice
              : null,
          approved_business_date:
            typeof rec.approved_business_date === 'string'
              ? rec.approved_business_date
              : null,
          queue_reason_code:
            typeof rec.queue_reason_code === 'string'
              ? rec.queue_reason_code
              : null,
          business_date: String(rec.business_date || ''),
          review_status: rec.review_status as
            | 'PENDING_REVIEW'
            | 'APPROVED'
            | 'REJECTED',
          reviewed_by: recReviewedBy,
          reviewed_by_name: reviewerProf?.full_name || null,
          reviewed_at:
            typeof rec.reviewed_at === 'string' ? rec.reviewed_at : null,
          rejection_reason:
            typeof rec.rejection_reason === 'string'
              ? rec.rejection_reason
              : null,
          approved_order_id:
            typeof rec.approved_order_id === 'string'
              ? rec.approved_order_id
              : null,
          events: eventsByDelayedOrder.get(recId) || [],
        };
      });

      pendingDelayedReviewCount = delayedOfflineOrders.filter(
        (d) => d.review_status === 'PENDING_REVIEW'
      ).length;
    }
  } catch {
    // Fallback cleanly when delayed_offline_orders is unprovisioned or mocked out
  }

  return {
    success: true,
    data: {
      server_now: nowIso,
      store_id: effectiveStoreId,
      terminals: terminalCards,
      active_sessions: mappedSessions.filter((s) => s.status === 'ACTIVE'),
      historical_sessions: mappedSessions,
      recent_events: mappedEvents,
      delayed_offline_orders: delayedOfflineOrders,
      pending_delayed_review_count: pendingDelayedReviewCount,
    },
  };
}
