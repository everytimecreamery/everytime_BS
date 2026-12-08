-- =============================================================================
-- EVERYTIME CREAMERY — REVISION 6 MIGRATION 17: OWNER/STAFF REPORTING PARITY
-- Migration: 20261202000017_owner_staff_reporting_parity.sql
--
-- Scope:
--   1. Composite reporting indexes on public.orders and public.delayed_offline_orders.
--   2. Single authoritative finalized sales aggregation helper:
--      public.compute_finalized_sales_summary_internal(p_store_id, p_start_date, p_end_date)
--      - Counts ONLY finalized public.orders with status = 'COMPLETED'.
--      - Strictly EXCLUDES pending and rejected delayed offline orders from all
--        finalized totals (order count, gross, discount, taxable, GST, net, AOV,
--        cash/UPI/card totals).
--      - Reports pending/rejected offline review totals separately for operational awareness.
--      - Uses midnight IST rollover (public.resolve_business_date with clock_timestamp()).
--   3. Least-privilege parity RPCs consumed identically by Owner and Staff dashboards:
--      - public.get_finalized_sales_summary(p_store_id, p_start_date, p_end_date)
--        (authenticated, service_role; store-scoped)
--      - public.get_finalized_sales_summary_as_staff(p_session_token_hash, p_start_date, p_end_date)
--        (service_role only; PIN staff session verified)
--      - public.get_finalized_orders_for_date_range(p_store_id, p_start_date, p_end_date, p_limit)
--        (authenticated, service_role; store-scoped)
--      - public.get_finalized_orders_for_date_range_as_staff(p_session_token_hash, p_start_date, p_end_date, p_limit)
--        (service_role only; PIN staff session verified)
--   4. Align public.compute_business_day_financials(),
--      public.get_business_day_overview(), and public.get_owner_financial_dashboard()
--      on one consistent Revision 6 delayed offline-order reporting rule:
--      - PENDING_REVIEW and REJECTED offline orders are bucketed strictly by
--        server_received_date across all date-filtered Owner & Staff reporting.
--      - APPROVED offline orders are bucketed strictly by
--        COALESCE(approved_business_date, business_date), matching orders.business_date.
--      - Distinct claimed_business_date (+ claimed_business_date_valid),
--        server_received_date, and approved_business_date (+ choice) fields are
--        preserved and exposed separately without conflating them.
--      - get_business_day_overview() preserves single-timestamp / single-resolved-
--        date consistency via compute_business_day_unresolved_items().
--
-- Invariants preserved:
--   - Zero mutation or deletion of historical orders.
--   - Pending offline orders never leak into finalized sales totals.
--   - Migration 14 & 15 backup tables untouched.
--   - Strict RBAC, store isolation, RLS, NO REFUNDS, and least-privilege grants.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. COMPOSITE INDEXES FOR REPORTING PARITY
-- -----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_orders_store_status_business_date
    ON public.orders (store_id, status, business_date, server_received_at DESC);

CREATE INDEX IF NOT EXISTS idx_delayed_offline_orders_store_status_received_date
    ON public.delayed_offline_orders (store_id, review_status, server_received_date);

-- -----------------------------------------------------------------------------
-- 2. SHARED INTERNAL FINALIZED SALES SUMMARY HELPER (OWNER & STAFF PARITY)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.compute_finalized_sales_summary_internal(
    p_store_id UUID,
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
    v_current_date DATE;
    v_start DATE;
    v_end DATE;
    v_orders RECORD;
    v_pay RECORD;
    v_pending RECORD;
    v_daily JSONB;
    v_avg BIGINT := 0;
BEGIN
    v_current_date := public.resolve_business_date(p_store_id, v_now);
    v_start := COALESCE(p_start_date, v_current_date);
    v_end := COALESCE(p_end_date, v_start);

    IF v_end < v_start THEN
        RAISE EXCEPTION 'Validation error: End date (%) cannot be earlier than start date (%).', v_end, v_start;
    END IF;

    IF (v_end - v_start) > 366 THEN
        RAISE EXCEPTION 'Validation error: Reporting date range cannot exceed 366 days.';
    END IF;

    -- Finalized sales strictly from COMPLETED public.orders
    SELECT
        COUNT(*)::INT AS order_count,
        COALESCE(SUM(o.subtotal_paise), 0)::BIGINT AS gross_sales_paise,
        COALESCE(SUM(o.discount_paise), 0)::BIGINT AS discount_paise,
        COALESCE(SUM(o.tax_paise), 0)::BIGINT AS tax_paise,
        COALESCE(SUM(o.cgst_paise), 0)::BIGINT AS cgst_paise,
        COALESCE(SUM(o.sgst_paise), 0)::BIGINT AS sgst_paise,
        COALESCE(SUM(o.total_paise), 0)::BIGINT AS net_sales_paise
    INTO v_orders
    FROM public.orders o
    WHERE o.store_id = p_store_id
      AND o.status = 'COMPLETED'
      AND o.business_date BETWEEN v_start AND v_end;

    -- Finalized payments strictly joined to COMPLETED public.orders
    SELECT
        COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'cash'), 0)::BIGINT AS cash_paise,
        COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'upi'), 0)::BIGINT AS upi_paise,
        COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'card'), 0)::BIGINT AS card_paise,
        COALESCE(SUM(p.amount_paise), 0)::BIGINT AS total_collected_paise,
        COUNT(p.id)::INT AS payment_count
    INTO v_pay
    FROM public.payments p
    JOIN public.orders o ON o.id = p.order_id
    WHERE o.store_id = p_store_id
      AND o.status = 'COMPLETED'
      AND o.business_date BETWEEN v_start AND v_end;

    -- Separate non-finalized delayed offline review awareness (NEVER included in finalized totals)
    SELECT
        (COUNT(*) FILTER (WHERE d.review_status = 'PENDING_REVIEW'))::INT AS pending_count,
        COALESCE(SUM(d.total_paise) FILTER (WHERE d.review_status = 'PENDING_REVIEW'), 0)::BIGINT AS pending_total_paise,
        (COUNT(*) FILTER (WHERE d.review_status = 'REJECTED'))::INT AS rejected_count,
        COALESCE(SUM(d.total_paise) FILTER (WHERE d.review_status = 'REJECTED'), 0)::BIGINT AS rejected_total_paise
    INTO v_pending
    FROM public.delayed_offline_orders d
    WHERE d.store_id = p_store_id
      AND d.server_received_date BETWEEN v_start AND v_end;

    IF v_orders.order_count > 0 THEN
        -- Integer half-up rounding matching compute_business_day_financials()
        v_avg := (2 * v_orders.net_sales_paise + v_orders.order_count) / (2 * v_orders.order_count);
    END IF;

    -- Per-day finalized breakdown
    WITH per_day_orders AS (
        SELECT
            o.business_date,
            COUNT(*)::INT AS order_count,
            COALESCE(SUM(o.subtotal_paise), 0)::BIGINT AS gross_sales_paise,
            COALESCE(SUM(o.discount_paise), 0)::BIGINT AS discount_paise,
            COALESCE(SUM(o.tax_paise), 0)::BIGINT AS tax_paise,
            COALESCE(SUM(o.cgst_paise), 0)::BIGINT AS cgst_paise,
            COALESCE(SUM(o.sgst_paise), 0)::BIGINT AS sgst_paise,
            COALESCE(SUM(o.total_paise), 0)::BIGINT AS net_sales_paise
        FROM public.orders o
        WHERE o.store_id = p_store_id
          AND o.status = 'COMPLETED'
          AND o.business_date BETWEEN v_start AND v_end
        GROUP BY o.business_date
    ),
    per_day_payments AS (
        SELECT
            o.business_date,
            COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'cash'), 0)::BIGINT AS cash_paise,
            COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'upi'), 0)::BIGINT AS upi_paise,
            COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'card'), 0)::BIGINT AS card_paise,
            COALESCE(SUM(p.amount_paise), 0)::BIGINT AS total_collected_paise
        FROM public.payments p
        JOIN public.orders o ON o.id = p.order_id
        WHERE o.store_id = p_store_id
          AND o.status = 'COMPLETED'
          AND o.business_date BETWEEN v_start AND v_end
        GROUP BY o.business_date
    )
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'business_date', pdo.business_date,
                'order_count', pdo.order_count,
                'gross_sales_paise', pdo.gross_sales_paise,
                'discount_paise', pdo.discount_paise,
                'taxable_sales_paise', pdo.gross_sales_paise - pdo.discount_paise,
                'tax_paise', pdo.tax_paise,
                'cgst_paise', pdo.cgst_paise,
                'sgst_paise', pdo.sgst_paise,
                'net_sales_paise', pdo.net_sales_paise,
                'average_order_value_paise',
                    CASE WHEN pdo.order_count > 0
                        THEN (2 * pdo.net_sales_paise + pdo.order_count) / (2 * pdo.order_count)
                        ELSE 0
                    END,
                'cash_paise', COALESCE(pdp.cash_paise, 0),
                'upi_paise', COALESCE(pdp.upi_paise, 0),
                'card_paise', COALESCE(pdp.card_paise, 0),
                'total_collected_paise', COALESCE(pdp.total_collected_paise, 0)
            )
            ORDER BY pdo.business_date DESC
        ),
        '[]'::jsonb
    )
    INTO v_daily
    FROM per_day_orders pdo
    LEFT JOIN per_day_payments pdp ON pdp.business_date = pdo.business_date;

    RETURN pg_catalog.jsonb_build_object(
        'server_now', v_now,
        'store_id', p_store_id,
        'current_business_date', v_current_date,
        'start_date', v_start,
        'end_date', v_end,
        'finalized_sales', pg_catalog.jsonb_build_object(
            'order_count', v_orders.order_count,
            'gross_sales_paise', v_orders.gross_sales_paise,
            'discount_paise', v_orders.discount_paise,
            'taxable_sales_paise', v_orders.gross_sales_paise - v_orders.discount_paise,
            'tax_paise', v_orders.tax_paise,
            'cgst_paise', v_orders.cgst_paise,
            'sgst_paise', v_orders.sgst_paise,
            'net_sales_paise', v_orders.net_sales_paise,
            'average_order_value_paise', v_avg
        ),
        'finalized_payments', pg_catalog.jsonb_build_object(
            'cash_paise', v_pay.cash_paise,
            'upi_paise', v_pay.upi_paise,
            'card_paise', v_pay.card_paise,
            'total_collected_paise', v_pay.total_collected_paise,
            'payment_count', v_pay.payment_count
        ),
        'pending_offline_review', pg_catalog.jsonb_build_object(
            'pending_count', v_pending.pending_count,
            'pending_total_paise', v_pending.pending_total_paise,
            'rejected_count', v_pending.rejected_count,
            'rejected_total_paise', v_pending.rejected_total_paise,
            'excluded_from_finalized_sales', true
        ),
        'daily_breakdown', v_daily
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.compute_finalized_sales_summary_internal(UUID, DATE, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_finalized_sales_summary_internal(UUID, DATE, DATE) TO service_role;

-- -----------------------------------------------------------------------------
-- 3. PUBLIC PARITY RPCs: OWNER & STAFF IDENTICAL FINALIZED SALES SUMMARY
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_finalized_sales_summary(
    p_store_id UUID DEFAULT NULL,
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor_id UUID;
    v_profile RECORD;
    v_target_store_id UUID;
BEGIN
    v_actor_id := (SELECT auth.uid());
    IF v_actor_id IS NULL OR (SELECT auth.role()) IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: Authentication required.';
    END IF;

    SELECT id, store_id, role, is_active INTO v_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT COALESCE(v_profile.is_active, false) OR v_profile.role NOT IN ('staff', 'owner') THEN
        RAISE EXCEPTION 'Unauthorized: Active staff or owner profile required.';
    END IF;

    IF v_profile.role = 'staff' THEN
        IF p_store_id IS NOT NULL AND p_store_id IS DISTINCT FROM v_profile.store_id THEN
            RAISE EXCEPTION 'Unauthorized: Staff cannot view sales summary for another store.';
        END IF;
        v_target_store_id := v_profile.store_id;
    ELSE
        IF p_store_id IS NOT NULL AND v_profile.store_id IS NOT NULL AND p_store_id IS DISTINCT FROM v_profile.store_id THEN
            RAISE EXCEPTION 'Unauthorized: Owner cannot access sales summary for another store.';
        END IF;
        v_target_store_id := COALESCE(p_store_id, v_profile.store_id);
    END IF;

    IF v_target_store_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Store ID is required.';
    END IF;

    RETURN public.compute_finalized_sales_summary_internal(v_target_store_id, p_start_date, p_end_date);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_finalized_sales_summary(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_finalized_sales_summary(UUID, DATE, DATE) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_finalized_sales_summary_as_staff(
    p_session_token_hash TEXT,
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_staff_session RECORD;
BEGIN
    SELECT * INTO v_staff_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    RETURN public.compute_finalized_sales_summary_internal(
        v_staff_session.store_id,
        p_start_date,
        p_end_date
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_finalized_sales_summary_as_staff(TEXT, DATE, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_finalized_sales_summary_as_staff(TEXT, DATE, DATE) TO service_role;

-- -----------------------------------------------------------------------------
-- 4. PUBLIC PARITY RPCs: FINALIZED ORDERS BY BUSINESS DATE RANGE
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_finalized_orders_for_date_range_internal(
    p_store_id UUID,
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL,
    p_limit INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
    v_current_date DATE;
    v_start DATE;
    v_end DATE;
    v_limit INT;
    v_rows JSONB;
BEGIN
    v_current_date := public.resolve_business_date(p_store_id, v_now);
    v_start := COALESCE(p_start_date, v_current_date);
    v_end := COALESCE(p_end_date, v_start);
    v_limit := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);

    IF v_end < v_start THEN
        RAISE EXCEPTION 'Validation error: End date (%) cannot be earlier than start date (%).', v_end, v_start;
    END IF;

    SELECT COALESCE(pg_catalog.jsonb_agg(ord_json ORDER BY (ord_json->>'server_received_at') DESC, (ord_json->>'id') DESC), '[]'::jsonb)
    INTO v_rows
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', o.id,
            'store_id', o.store_id,
            'terminal_id', o.terminal_id,
            'billing_session_id', o.billing_session_id,
            'cashier_id', o.cashier_id,
            'staff_member_id', o.staff_member_id,
            'token_terminal', o.token_terminal,
            'token_seq', o.token_seq,
            'status', o.status,
            'subtotal_paise', o.subtotal_paise,
            'discount_paise', o.discount_paise,
            'discount_type', o.discount_type,
            'discount_reason', o.discount_reason,
            'tax_paise', o.tax_paise,
            'cgst_paise', o.cgst_paise,
            'sgst_paise', o.sgst_paise,
            'total_paise', o.total_paise,
            'client_completed_at', o.client_completed_at,
            'server_received_at', o.server_received_at,
            'business_date', o.business_date,
            'order_items', (
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                    'id', oi.id,
                    'menu_item_id', oi.menu_item_id,
                    'product_name', oi.product_name,
                    'variant_label', oi.variant_label,
                    'addon_label', oi.addon_label,
                    'quantity', oi.quantity,
                    'unit_price_paise', oi.unit_price_paise,
                    'addon_price_paise', oi.addon_price_paise,
                    'total_price_paise', oi.total_price_paise
                ) ORDER BY oi.id ASC), '[]'::jsonb)
                FROM public.order_items oi
                WHERE oi.order_id = o.id
            ),
            'payments', (
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                    'id', p.id,
                    'method', p.method,
                    'amount_paise', p.amount_paise,
                    'upi_utr', p.upi_utr,
                    'created_at', p.created_at
                ) ORDER BY p.id ASC), '[]'::jsonb)
                FROM public.payments p
                WHERE p.order_id = o.id
            )
        ) AS ord_json
        FROM public.orders o
        WHERE o.store_id = p_store_id
          AND o.status = 'COMPLETED'
          AND o.business_date BETWEEN v_start AND v_end
        ORDER BY o.server_received_at DESC, o.id DESC
        LIMIT v_limit
    ) AS sub;

    RETURN pg_catalog.jsonb_build_object(
        'server_now', v_now,
        'current_business_date', v_current_date,
        'start_date', v_start,
        'end_date', v_end,
        'orders', v_rows
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_finalized_orders_for_date_range_internal(UUID, DATE, DATE, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_finalized_orders_for_date_range_internal(UUID, DATE, DATE, INT) TO service_role;

CREATE OR REPLACE FUNCTION public.get_finalized_orders_for_date_range(
    p_store_id UUID DEFAULT NULL,
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL,
    p_limit INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor_id UUID;
    v_profile RECORD;
    v_target_store_id UUID;
BEGIN
    v_actor_id := (SELECT auth.uid());
    IF v_actor_id IS NULL OR (SELECT auth.role()) IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: Authentication required.';
    END IF;

    SELECT id, store_id, role, is_active INTO v_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT COALESCE(v_profile.is_active, false) OR v_profile.role NOT IN ('staff', 'owner') THEN
        RAISE EXCEPTION 'Unauthorized: Active staff or owner profile required.';
    END IF;

    IF v_profile.role = 'staff' THEN
        IF p_store_id IS NOT NULL AND p_store_id IS DISTINCT FROM v_profile.store_id THEN
            RAISE EXCEPTION 'Unauthorized: Staff cannot view orders for another store.';
        END IF;
        v_target_store_id := v_profile.store_id;
    ELSE
        IF p_store_id IS NOT NULL AND v_profile.store_id IS NOT NULL AND p_store_id IS DISTINCT FROM v_profile.store_id THEN
            RAISE EXCEPTION 'Unauthorized: Owner cannot view orders for another store.';
        END IF;
        v_target_store_id := COALESCE(p_store_id, v_profile.store_id);
    END IF;

    IF v_target_store_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Store ID is required.';
    END IF;

    RETURN public.get_finalized_orders_for_date_range_internal(v_target_store_id, p_start_date, p_end_date, p_limit);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_finalized_orders_for_date_range(UUID, DATE, DATE, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_finalized_orders_for_date_range(UUID, DATE, DATE, INT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_finalized_orders_for_date_range_as_staff(
    p_session_token_hash TEXT,
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL,
    p_limit INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_staff_session RECORD;
BEGIN
    SELECT * INTO v_staff_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    RETURN public.get_finalized_orders_for_date_range_internal(
        v_staff_session.store_id,
        p_start_date,
        p_end_date,
        p_limit
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_finalized_orders_for_date_range_as_staff(TEXT, DATE, DATE, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_finalized_orders_for_date_range_as_staff(TEXT, DATE, DATE, INT) TO service_role;

-- -----------------------------------------------------------------------------
-- 5. ALIGN compute_business_day_financials() WITH REVISION 6 DELAYED REVIEW DATES
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.compute_business_day_financials(
    p_store_id UUID,
    p_business_date DATE
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_orders RECORD;
    v_pay RECORD;
    v_delayed RECORD;
    v_pending_pay RECORD;
    v_disc_count INT := 0;
    v_disc_list JSONB := '[]'::jsonb;
    v_correction_count INT := 0;
    v_active_sessions INT := 0;
    v_avg BIGINT := 0;
BEGIN
    SELECT
        COUNT(*)::INT AS order_count,
        COALESCE(SUM(o.subtotal_paise), 0)::BIGINT AS gross,
        COALESCE(SUM(o.discount_paise), 0)::BIGINT AS discount,
        COALESCE(SUM(o.tax_paise), 0)::BIGINT AS tax,
        COALESCE(SUM(o.cgst_paise), 0)::BIGINT AS cgst,
        COALESCE(SUM(o.sgst_paise), 0)::BIGINT AS sgst,
        COALESCE(SUM(o.total_paise), 0)::BIGINT AS total,
        (COUNT(*) FILTER (WHERE o.cgst_paise + o.sgst_paise <> o.tax_paise))::INT AS tax_split_mismatch,
        (COUNT(*) FILTER (WHERE (o.subtotal_paise - o.discount_paise) + o.tax_paise <> o.total_paise))::INT AS total_mismatch,
        COALESCE(pg_catalog.jsonb_agg(o.id ORDER BY o.id), '[]'::jsonb) AS ids
    INTO v_orders
    FROM public.orders o
    WHERE o.store_id = p_store_id
      AND o.business_date = p_business_date
      AND o.status = 'COMPLETED';

    SELECT
        COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'cash'), 0)::BIGINT AS cash,
        COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'upi'), 0)::BIGINT AS upi,
        COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'card'), 0)::BIGINT AS card,
        COALESCE(SUM(p.amount_paise), 0)::BIGINT AS total,
        COUNT(p.id)::INT AS payment_count
    INTO v_pay
    FROM public.payments p
    JOIN public.orders o ON o.id = p.order_id
    WHERE o.store_id = p_store_id
      AND o.business_date = p_business_date
      AND o.status = 'COMPLETED';

    WITH paid AS (
        SELECT
            o.id,
            o.token_terminal,
            o.token_seq,
            o.total_paise,
            COALESCE(SUM(p.amount_paise), 0)::BIGINT AS paid_paise
        FROM public.orders o
        LEFT JOIN public.payments p ON p.order_id = o.id
        WHERE o.store_id = p_store_id
          AND o.business_date = p_business_date
          AND o.status = 'COMPLETED'
        GROUP BY o.id
    )
    SELECT
        COUNT(*)::INT,
        COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'order_id', paid.id,
            'token', paid.token_terminal || '-' || pg_catalog.lpad(paid.token_seq::TEXT, 3, '0'),
            'total_paise', paid.total_paise,
            'paid_paise', paid.paid_paise,
            'difference_paise', paid.paid_paise - paid.total_paise
        ) ORDER BY paid.id), '[]'::jsonb)
    INTO v_disc_count, v_disc_list
    FROM paid
    WHERE paid.paid_paise <> paid.total_paise;

    -- Pending/rejected delayed orders matched by server_received_date; approved matched by approved_business_date
    SELECT
        (COUNT(*) FILTER (WHERE d.review_status = 'PENDING_REVIEW' AND d.server_received_date = p_business_date))::INT AS pending_count,
        COALESCE(SUM(d.total_paise) FILTER (WHERE d.review_status = 'PENDING_REVIEW' AND d.server_received_date = p_business_date), 0)::BIGINT AS pending_total,
        (COUNT(*) FILTER (WHERE d.review_status = 'APPROVED' AND COALESCE(d.approved_business_date, d.business_date) = p_business_date))::INT AS approved_count,
        COALESCE(SUM(d.total_paise) FILTER (WHERE d.review_status = 'APPROVED' AND COALESCE(d.approved_business_date, d.business_date) = p_business_date), 0)::BIGINT AS approved_total,
        (COUNT(*) FILTER (WHERE d.review_status = 'REJECTED' AND d.server_received_date = p_business_date))::INT AS rejected_count,
        COALESCE(SUM(d.total_paise) FILTER (WHERE d.review_status = 'REJECTED' AND d.server_received_date = p_business_date), 0)::BIGINT AS rejected_total
    INTO v_delayed
    FROM public.delayed_offline_orders d
    WHERE d.store_id = p_store_id
      AND (
          d.server_received_date = p_business_date
          OR d.approved_business_date = p_business_date
          OR d.business_date = p_business_date
      );

    SELECT
        COALESCE(SUM((pay->>'amount_paise')::BIGINT) FILTER (WHERE pay->>'method' = 'cash'), 0)::BIGINT AS cash,
        COALESCE(SUM((pay->>'amount_paise')::BIGINT) FILTER (WHERE pay->>'method' = 'upi'), 0)::BIGINT AS upi,
        COALESCE(SUM((pay->>'amount_paise')::BIGINT) FILTER (WHERE pay->>'method' = 'card'), 0)::BIGINT AS card
    INTO v_pending_pay
    FROM public.delayed_offline_orders d
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(d.payments) AS pay
    WHERE d.store_id = p_store_id
      AND d.server_received_date = p_business_date
      AND d.review_status = 'PENDING_REVIEW';

    SELECT COUNT(*)::INT INTO v_correction_count
    FROM public.payment_corrections pc
    JOIN public.orders o ON o.id = pc.order_id
    WHERE o.store_id = p_store_id
      AND o.business_date = p_business_date;

    SELECT COUNT(*)::INT INTO v_active_sessions
    FROM public.billing_sessions bs
    WHERE bs.store_id = p_store_id
      AND bs.status = 'ACTIVE';

    IF v_orders.order_count > 0 THEN
        v_avg := (2 * v_orders.total + v_orders.order_count) / (2 * v_orders.order_count);
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'store_id', p_store_id,
        'business_date', p_business_date,
        'sales', pg_catalog.jsonb_build_object(
            'order_count', v_orders.order_count,
            'gross_sales_paise', v_orders.gross,
            'discount_paise', v_orders.discount,
            'taxable_sales_paise', v_orders.gross - v_orders.discount,
            'tax_paise', v_orders.tax,
            'cgst_paise', v_orders.cgst,
            'sgst_paise', v_orders.sgst,
            'net_sales_paise', v_orders.total,
            'average_order_value_paise', v_avg
        ),
        'payments', pg_catalog.jsonb_build_object(
            'cash_paise', v_pay.cash,
            'upi_paise', v_pay.upi,
            'card_paise', v_pay.card,
            'total_collected_paise', v_pay.total,
            'payment_count', v_pay.payment_count,
            'discrepancy_count', v_disc_count,
            'discrepancies', v_disc_list,
            'correction_count', v_correction_count,
            'collected_minus_net_paise', v_pay.total - v_orders.total
        ),
        'delayed', pg_catalog.jsonb_build_object(
            'pending_count', v_delayed.pending_count,
            'pending_total_paise', v_delayed.pending_total,
            'pending_cash_paise', v_pending_pay.cash,
            'pending_upi_paise', v_pending_pay.upi,
            'pending_card_paise', v_pending_pay.card,
            'approved_count', v_delayed.approved_count,
            'approved_total_paise', v_delayed.approved_total,
            'rejected_count', v_delayed.rejected_count,
            'rejected_total_paise', v_delayed.rejected_total
        ),
        'integrity', pg_catalog.jsonb_build_object(
            'tax_split_mismatch_count', v_orders.tax_split_mismatch,
            'order_total_mismatch_count', v_orders.total_mismatch
        ),
        'active_billing_sessions', v_active_sessions,
        'order_ids', v_orders.ids
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.compute_business_day_financials(UUID, DATE) FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 6. ALIGN get_business_day_overview() & get_owner_financial_dashboard() WITH
--    UNIFIED REVISION 6 DELAYED OFFLINE-ORDER REPORTING RULE & SINGLE CLOCK READ
-- -----------------------------------------------------------------------------
-- Unified Reporting Rule:
--   - Finalized sales/payments: strictly public.orders (status = 'COMPLETED') by
--     orders.business_date. Pending and rejected offline orders are NEVER included.
--   - PENDING_REVIEW & REJECTED offline orders: strictly filtered by
--     d.server_received_date (authoritative server IST receipt date).
--   - APPROVED offline orders: strictly matched by
--     COALESCE(d.approved_business_date, d.business_date).
--   - Distinct claimed_business_date, server_received_date, and
--     approved_business_date fields are preserved separately in responses.

CREATE OR REPLACE FUNCTION public.get_business_day_overview(
    p_store_id UUID,
    p_business_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ;
    v_current_date DATE;
    v_date DATE;
    v_day public.business_days%ROWTYPE;
    v_has_day BOOLEAN := false;
    v_open_day public.business_days%ROWTYPE;
    v_has_open BOOLEAN := false;
    v_fin JSONB;
    v_cash JSONB;
    v_items JSONB;
    v_day_json JSONB := NULL;
    v_recons JSONB := '[]'::jsonb;
    v_reports JSONB := '[]'::jsonb;
    v_events JSONB := '[]'::jsonb;
    v_corrections JSONB := '[]'::jsonb;
    v_payment_lines JSONB := '[]'::jsonb;
    v_pending JSONB := '[]'::jsonb;
    v_latest_hash TEXT := NULL;
    v_live_hash TEXT;
    v_store_name TEXT;
BEGIN
    v_profile := public.assert_active_store_owner(p_store_id);
    v_now := pg_catalog.clock_timestamp();
    v_current_date := public.resolve_business_date(p_store_id, v_now);

    SELECT * INTO v_open_day FROM public.business_days WHERE store_id = p_store_id AND status = 'OPEN';
    v_has_open := FOUND;

    v_date := COALESCE(p_business_date, CASE WHEN v_has_open THEN v_open_day.business_date ELSE v_current_date END);

    SELECT name INTO v_store_name FROM public.stores WHERE id = p_store_id;

    SELECT * INTO v_day FROM public.business_days WHERE store_id = p_store_id AND business_date = v_date;
    v_has_day := FOUND;

    v_fin := public.compute_business_day_financials(p_store_id, v_date);
    v_cash := public.business_day_cash_position(
        CASE WHEN v_has_day THEN v_day.id ELSE NULL END,
        CASE WHEN v_has_day THEN v_day.opening_float_paise ELSE 0 END,
        v_fin
    );
    v_items := public.compute_business_day_unresolved_items(p_store_id, v_date, v_fin, v_cash, v_current_date);

    IF v_has_day THEN
        SELECT pg_catalog.jsonb_build_object(
            'id', v_day.id,
            'store_id', v_day.store_id,
            'business_date', v_day.business_date,
            'status', v_day.status,
            'opening_float_paise', v_day.opening_float_paise,
            'opened_at', v_day.opened_at,
            'opened_by', v_day.opened_by,
            'opened_by_name', op.full_name,
            'opening_notes', v_day.opening_notes,
            'closed_at', v_day.closed_at,
            'closed_by', v_day.closed_by,
            'closed_by_name', cp.full_name,
            'closing_notes', v_day.closing_notes,
            'close_acknowledgements', v_day.close_acknowledgements,
            'amendment_pending', v_day.amendment_pending
        ) INTO v_day_json
        FROM (SELECT 1) AS one
        LEFT JOIN public.profiles op ON op.id = v_day.opened_by
        LEFT JOIN public.profiles cp ON cp.id = v_day.closed_by;

        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id', r.id,
            'revision', r.revision,
            'opening_float_paise', r.opening_float_paise,
            'cash_sales_paise', r.cash_sales_paise,
            'authorized_payouts_paise', r.authorized_payouts_paise,
            'expected_closing_cash_paise', r.expected_closing_cash_paise,
            'counted_cash_paise', r.counted_cash_paise,
            'difference_paise', r.difference_paise,
            'status', r.status,
            'responsible_staff_member_id', r.responsible_staff_member_id,
            'responsible_staff_member_name', sm.full_name,
            'notes', r.notes,
            'reconciled_by', r.reconciled_by,
            'reconciled_by_name', rp.full_name,
            'created_at', r.created_at
        ) ORDER BY r.revision DESC), '[]'::jsonb)
        INTO v_recons
        FROM public.cash_reconciliations r
        LEFT JOIN public.staff_members sm ON sm.id = r.responsible_staff_member_id
        LEFT JOIN public.profiles rp ON rp.id = r.reconciled_by
        WHERE r.business_day_id = v_day.id;

        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id', z.id,
            'version', z.version,
            'report_type', z.report_type,
            'status', z.status,
            'generated_at', z.generated_at,
            'generated_by', z.generated_by,
            'generated_by_name', gp.full_name,
            'net_sales_paise', z.net_sales_paise,
            'total_orders', z.total_orders,
            'amendment_reason', z.amendment_reason,
            'amendment_trigger', z.amendment_trigger,
            'added_order_ids', pg_catalog.to_jsonb(z.added_order_ids),
            'previous_report_id', z.previous_report_id
        ) ORDER BY z.version ASC), '[]'::jsonb)
        INTO v_reports
        FROM public.z_reports z
        LEFT JOIN public.profiles gp ON gp.id = z.generated_by
        WHERE z.business_day_id = v_day.id;

        SELECT content_hash INTO v_latest_hash
        FROM public.z_reports
        WHERE business_day_id = v_day.id
        ORDER BY version DESC
        LIMIT 1;

        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id', e.id,
            'event_type', e.event_type,
            'actor_id', e.actor_id,
            'actor_name', ap.full_name,
            'actor_role', e.actor_role,
            'reason', e.reason,
            'metadata', e.metadata,
            'created_at', e.created_at
        ) ORDER BY e.created_at ASC), '[]'::jsonb)
        INTO v_events
        FROM public.business_day_events e
        LEFT JOIN public.profiles ap ON ap.id = e.actor_id
        WHERE e.business_day_id = v_day.id;
    END IF;

    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', pc.id,
        'payment_id', pc.payment_id,
        'order_id', pc.order_id,
        'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
        'previous_method', pc.previous_method,
        'new_method', pc.new_method,
        'amount_paise', pc.amount_paise,
        'reason', pc.reason,
        'corrected_by', pc.corrected_by,
        'corrected_by_name', cp.full_name,
        'created_at', pc.created_at
    ) ORDER BY pc.created_at DESC), '[]'::jsonb)
    INTO v_corrections
    FROM public.payment_corrections pc
    JOIN public.orders o ON o.id = pc.order_id
    LEFT JOIN public.profiles cp ON cp.id = pc.corrected_by
    WHERE o.store_id = p_store_id AND o.business_date = v_date;

    SELECT COALESCE(pg_catalog.jsonb_agg(line ORDER BY (line->>'completed_at') DESC), '[]'::jsonb)
    INTO v_payment_lines
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'payment_id', p.id,
            'order_id', o.id,
            'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
            'method', p.method,
            'amount_paise', p.amount_paise,
            'upi_utr', p.upi_utr,
            'order_total_paise', o.total_paise,
            'completed_at', o.client_completed_at,
            'billing_session_id', o.billing_session_id,
            'delayed_offline', EXISTS (SELECT 1 FROM public.delayed_offline_orders d WHERE d.id = o.id),
            'corrected', EXISTS (SELECT 1 FROM public.payment_corrections c WHERE c.payment_id = p.id)
        ) AS line
        FROM public.payments p
        JOIN public.orders o ON o.id = p.order_id
        WHERE o.store_id = p_store_id
          AND o.business_date = v_date
          AND o.status = 'COMPLETED'
        ORDER BY o.client_completed_at DESC
        LIMIT 500
    ) AS lines;

    -- Consistent with compute_business_day_financials() and compute_finalized_sales_summary_internal():
    -- pending offline orders are bucketed strictly by authoritative server_received_date,
    -- while preserving distinct claimed_business_date, server_received_date, and approved_business_date.
    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', d.id,
        'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
        'total_paise', d.total_paise,
        'payments', d.payments,
        'client_completed_at', d.client_completed_at,
        'server_received_at', d.server_received_at,
        'server_received_date', d.server_received_date,
        'claimed_business_date', d.claimed_business_date,
        'claimed_business_date_valid', d.claimed_business_date_valid,
        'approved_business_date', d.approved_business_date,
        'billing_session_id', d.billing_session_id
    ) ORDER BY d.server_received_at ASC), '[]'::jsonb)
    INTO v_pending
    FROM public.delayed_offline_orders d
    WHERE d.store_id = p_store_id
      AND d.server_received_date = v_date
      AND d.review_status = 'PENDING_REVIEW';

    v_live_hash := public.business_day_financial_fingerprint(v_fin, nullif(v_cash->>'reconciliation_id', '')::UUID);

    RETURN pg_catalog.jsonb_build_object(
        'server_now', v_now,
        'store_id', p_store_id,
        'store_name', v_store_name,
        'current_business_date', v_current_date,
        'business_date', v_date,
        'open_business_day', CASE WHEN v_has_open THEN pg_catalog.jsonb_build_object(
            'id', v_open_day.id, 'business_date', v_open_day.business_date, 'opened_at', v_open_day.opened_at
        ) ELSE NULL END,
        'business_day', v_day_json,
        'financials', v_fin - 'order_ids',
        'cash_position', v_cash,
        'unresolved_items', v_items,
        'cash_reconciliations', v_recons,
        'z_reports', v_reports,
        'latest_report_matches_live', CASE WHEN v_latest_hash IS NULL THEN NULL ELSE v_latest_hash = v_live_hash END,
        'events', v_events,
        'payment_corrections', v_corrections,
        'payment_lines', v_payment_lines,
        'pending_delayed_orders', v_pending
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_business_day_overview(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_business_day_overview(UUID, DATE) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_owner_financial_dashboard(p_store_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ;
    v_current_date DATE;
    v_focus_date DATE;
    v_open_day public.business_days%ROWTYPE;
    v_has_open BOOLEAN := false;
    v_focus_day public.business_days%ROWTYPE;
    v_has_focus BOOLEAN := false;
    v_fin JSONB;
    v_cash JSONB;
    v_latest_report JSONB;
    v_pending_count INT;
    v_pending_total BIGINT;
    v_recent_approved JSONB;
    v_recent_rejected JSONB;
    v_recent_orders JSONB;
    v_recent_corrections JSONB;
    v_recon_discrepancies JSONB;
    v_amendments JSONB;
    v_amendment_pending INT;
BEGIN
    v_profile := public.assert_active_store_owner(p_store_id);
    v_now := pg_catalog.clock_timestamp();
    v_current_date := public.resolve_business_date(p_store_id, v_now);

    SELECT * INTO v_open_day FROM public.business_days WHERE store_id = p_store_id AND status = 'OPEN';
    v_has_open := FOUND;
    v_focus_date := CASE WHEN v_has_open THEN v_open_day.business_date ELSE v_current_date END;

    SELECT * INTO v_focus_day FROM public.business_days WHERE store_id = p_store_id AND business_date = v_focus_date;
    v_has_focus := FOUND;

    v_fin := public.compute_business_day_financials(p_store_id, v_focus_date);
    v_cash := public.business_day_cash_position(
        CASE WHEN v_has_focus THEN v_focus_day.id ELSE NULL END,
        CASE WHEN v_has_focus THEN v_focus_day.opening_float_paise ELSE 0 END,
        v_fin
    );

    SELECT pg_catalog.jsonb_build_object(
        'id', z.id, 'business_date', z.shift_date, 'version', z.version, 'report_type', z.report_type,
        'net_sales_paise', z.net_sales_paise, 'generated_at', z.generated_at,
        'amendment_pending', bd.amendment_pending,
        'matches_live', z.content_hash = public.business_day_financial_fingerprint(
            public.compute_business_day_financials(p_store_id, z.shift_date),
            (SELECT r.id FROM public.cash_reconciliations r WHERE r.business_day_id = bd.id ORDER BY r.revision DESC LIMIT 1)
        )
    )
    INTO v_latest_report
    FROM public.z_reports z
    JOIN public.business_days bd ON bd.id = z.business_day_id
    WHERE z.store_id = p_store_id
    ORDER BY z.shift_date DESC, z.version DESC
    LIMIT 1;

    -- Store-wide open pending review queue across all server_received_dates
    SELECT COUNT(*)::INT, COALESCE(SUM(total_paise), 0)::BIGINT
    INTO v_pending_count, v_pending_total
    FROM public.delayed_offline_orders
    WHERE store_id = p_store_id AND review_status = 'PENDING_REVIEW';

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'reviewed_at') DESC), '[]'::jsonb) INTO v_recent_approved
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', d.id,
            'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
            'business_date', COALESCE(d.approved_business_date, d.business_date),
            'approved_business_date', d.approved_business_date,
            'approved_business_date_choice', d.approved_business_date_choice,
            'server_received_date', d.server_received_date,
            'claimed_business_date', d.claimed_business_date,
            'total_paise', d.total_paise,
            'reviewed_at', d.reviewed_at,
            'reviewed_by_name', p.full_name
        ) AS x
        FROM public.delayed_offline_orders d
        LEFT JOIN public.profiles p ON p.id = d.reviewed_by
        WHERE d.store_id = p_store_id AND d.review_status = 'APPROVED'
        ORDER BY d.reviewed_at DESC
        LIMIT 5
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'reviewed_at') DESC), '[]'::jsonb) INTO v_recent_rejected
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', d.id,
            'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
            'business_date', d.server_received_date,
            'server_received_date', d.server_received_date,
            'claimed_business_date', d.claimed_business_date,
            'approved_business_date', d.approved_business_date,
            'total_paise', d.total_paise,
            'reviewed_at', d.reviewed_at,
            'reviewed_by_name', p.full_name,
            'rejection_reason', d.rejection_reason
        ) AS x
        FROM public.delayed_offline_orders d
        LEFT JOIN public.profiles p ON p.id = d.reviewed_by
        WHERE d.store_id = p_store_id AND d.review_status = 'REJECTED'
        ORDER BY d.reviewed_at DESC
        LIMIT 5
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'server_received_at') DESC), '[]'::jsonb) INTO v_recent_orders
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', o.id,
            'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
            'business_date', o.business_date,
            'total_paise', o.total_paise,
            'client_completed_at', o.client_completed_at,
            'server_received_at', o.server_received_at,
            'staff_member_name', sm.full_name,
            'methods', (SELECT pg_catalog.jsonb_agg(DISTINCT p.method) FROM public.payments p WHERE p.order_id = o.id)
        ) AS x
        FROM public.orders o
        LEFT JOIN public.staff_members sm ON sm.id = o.staff_member_id
        WHERE o.store_id = p_store_id AND o.status = 'COMPLETED'
        ORDER BY o.server_received_at DESC
        LIMIT 10
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'created_at') DESC), '[]'::jsonb) INTO v_recent_corrections
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', pc.id, 'order_id', pc.order_id,
            'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
            'business_date', o.business_date,
            'previous_method', pc.previous_method, 'new_method', pc.new_method,
            'amount_paise', pc.amount_paise, 'reason', pc.reason,
            'corrected_by_name', p.full_name, 'created_at', pc.created_at
        ) AS x
        FROM public.payment_corrections pc
        JOIN public.orders o ON o.id = pc.order_id
        LEFT JOIN public.profiles p ON p.id = pc.corrected_by
        WHERE o.store_id = p_store_id
        ORDER BY pc.created_at DESC
        LIMIT 10
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'created_at') DESC), '[]'::jsonb) INTO v_recon_discrepancies
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', r.id, 'business_date', r.business_date, 'revision', r.revision,
            'status', r.status, 'difference_paise', r.difference_paise,
            'expected_closing_cash_paise', r.expected_closing_cash_paise,
            'counted_cash_paise', r.counted_cash_paise,
            'created_at', r.created_at
        ) AS x
        FROM public.cash_reconciliations r
        WHERE r.store_id = p_store_id
          AND r.status <> 'BALANCED'
          AND r.revision = (SELECT MAX(r2.revision) FROM public.cash_reconciliations r2 WHERE r2.business_day_id = r.business_day_id)
        ORDER BY r.created_at DESC
        LIMIT 5
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'generated_at') DESC), '[]'::jsonb) INTO v_amendments
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', z.id, 'business_date', z.shift_date, 'version', z.version,
            'amendment_reason', z.amendment_reason, 'amendment_trigger', z.amendment_trigger,
            'net_sales_paise', z.net_sales_paise, 'generated_at', z.generated_at,
            'difference_net_sales_paise', (z.report_data->'amendment'->'difference'->>'net_sales_paise')::BIGINT
        ) AS x
        FROM public.z_reports z
        WHERE z.store_id = p_store_id AND z.report_type = 'AMENDED'
        ORDER BY z.generated_at DESC
        LIMIT 5
    ) s;

    SELECT COUNT(*)::INT INTO v_amendment_pending
    FROM public.business_days WHERE store_id = p_store_id AND amendment_pending;

    RETURN pg_catalog.jsonb_build_object(
        'server_now', v_now,
        'current_business_date', v_current_date,
        'focus_business_date', v_focus_date,
        'business_day', CASE WHEN v_has_focus THEN pg_catalog.jsonb_build_object(
            'id', v_focus_day.id, 'business_date', v_focus_day.business_date, 'status', v_focus_day.status,
            'opened_at', v_focus_day.opened_at, 'closed_at', v_focus_day.closed_at
        ) ELSE NULL END,
        'open_business_day', CASE WHEN v_has_open THEN pg_catalog.jsonb_build_object(
            'id', v_open_day.id, 'business_date', v_open_day.business_date, 'opened_at', v_open_day.opened_at
        ) ELSE NULL END,
        'sales', v_fin->'sales',
        'payments', (v_fin->'payments') - 'discrepancies',
        'delayed_for_date', v_fin->'delayed',
        'active_billing_sessions', v_fin->'active_billing_sessions',
        'cash_position', v_cash,
        'latest_z_report', v_latest_report,
        'pending_delayed_count', v_pending_count,
        'pending_delayed_total_paise', v_pending_total,
        'recent_approved_delayed', v_recent_approved,
        'recent_rejected_delayed', v_recent_rejected,
        'recent_orders', v_recent_orders,
        'recent_payment_corrections', v_recent_corrections,
        'reconciliation_discrepancies', v_recon_discrepancies,
        'latest_amendments', v_amendments,
        'amendment_pending_days', v_amendment_pending
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_owner_financial_dashboard(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_owner_financial_dashboard(UUID) TO authenticated, service_role;
