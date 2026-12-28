-- =============================================================================
-- EVERYTIME CREAMERY — PHASE 2: OWNER SALES & BUSINESS REPORTING (MIGRATION 22)
-- Migration: 20261222000022_owner_sales_reporting.sql
--
-- Scope (read-only reporting only — no schema table changes, no checkout changes):
--   1. public.compute_product_performance_for_range_internal(store, start, end)
--      - Aggregates PUBLIC.ORDER_ITEMS of finalized PUBLIC.ORDERS
--        (status = 'COMPLETED') by historical product identity.
--      - Preserves historical product_name and line prices stored on order_items.
--      - Variant and add-on pricing is already included in order_items.total_price_paise,
--        so it is not multiplied by extra joins.
--      - Order-level discounts are not stored per line item. They are allocated
--        proportionally to line totals using exact integer arithmetic; rounding
--        remainder paise are distributed one each to the lines with the largest
--        fractional remainders (deterministic order_item_id tie-break) so allocated
--        discounts sum exactly to orders.discount_paise without exceeding any line.
--   2. public.get_owner_sales_report(store, start_date, end_date)
--      - Owner-only, store-scoped, SECURITY DEFINER RPC with safe search_path.
--      - Reuses public.compute_finalized_sales_summary_internal() (Migration 17) for
--        finalized sales, finalized payments, pending/rejected review counts, and the
--        daily breakdown. Pending and rejected delayed offline orders are NEVER
--        included in finalized sales.
--      - Adds payment summary counts (per method + split-payment orders), GST summary
--        with integrity counters, product performance, and an explicit category
--        reporting limitation (historical category is not stored on order_items).
--
-- Invariants preserved:
--   - All money is BIGINT integer paise. No floating-point financial arithmetic.
--   - Historical orders, order items, payments, delayed offline orders, Z-reports,
--     business days and cash reconciliations are never modified.
--   - NO REFUNDS. No new tables, no RLS weakening, no historical data mutation.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. INTERNAL PRODUCT PERFORMANCE AGGREGATION (EXECUTE: service_role only)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.compute_product_performance_for_range_internal(
    p_store_id UUID,
    p_start_date DATE,
    p_end_date DATE
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_result JSONB;
BEGIN
    IF p_store_id IS NULL OR p_start_date IS NULL OR p_end_date IS NULL THEN
        RAISE EXCEPTION 'Validation error: Store, start date and end date are required for product reporting.';
    END IF;

    IF p_end_date < p_start_date THEN
        RAISE EXCEPTION 'Validation error: End date (%) cannot be earlier than start date (%).', p_end_date, p_start_date;
    END IF;

    IF (p_end_date - p_start_date) > 366 THEN
        RAISE EXCEPTION 'Validation error: Reporting date range cannot exceed 366 days.';
    END IF;

    WITH item_base AS (
        SELECT
            o.id AS order_id,
            o.subtotal_paise,
            o.discount_paise,
            oi.id AS order_item_id,
            COALESCE(oi.menu_item_id, '') AS menu_item_key,
            oi.product_name,
            oi.quantity,
            oi.total_price_paise
        FROM public.orders o
        JOIN public.order_items oi ON oi.order_id = o.id
        WHERE o.store_id = p_store_id
          AND o.status = 'COMPLETED'
          AND o.business_date BETWEEN p_start_date AND p_end_date
    ),
    item_alloc AS (
        SELECT
            b.*,
            CASE
                WHEN b.discount_paise > 0 AND b.subtotal_paise > 0
                    THEN (b.total_price_paise * b.discount_paise) / b.subtotal_paise
                ELSE 0
            END::BIGINT AS base_discount_paise,
            CASE
                WHEN b.discount_paise > 0 AND b.subtotal_paise > 0
                    THEN (b.total_price_paise * b.discount_paise) % b.subtotal_paise
                ELSE 0
            END::BIGINT AS discount_remainder
        FROM item_base b
    ),
    item_ranked AS (
        SELECT
            a.*,
            ROW_NUMBER() OVER (
                PARTITION BY a.order_id
                ORDER BY a.discount_remainder DESC, a.order_item_id ASC
            ) AS remainder_rank,
            SUM(a.base_discount_paise) OVER (PARTITION BY a.order_id) AS order_base_discount_sum
        FROM item_alloc a
    ),
    item_final AS (
        SELECT
            r.order_id,
            r.menu_item_key,
            r.product_name,
            r.quantity,
            r.total_price_paise,
            LEAST(
                r.total_price_paise,
                GREATEST(
                    0::BIGINT,
                    r.base_discount_paise
                    + CASE
                        WHEN r.discount_paise > 0
                         AND r.subtotal_paise > 0
                         AND r.discount_remainder > 0
                         AND r.remainder_rank <= (r.discount_paise - r.order_base_discount_sum)
                            THEN 1::BIGINT
                        ELSE 0::BIGINT
                    END
                )
            )::BIGINT AS allocated_discount_paise
        FROM item_ranked r
    ),
    grouped AS (
        SELECT
            f.menu_item_key,
            f.product_name,
            SUM(f.quantity)::BIGINT AS quantity_sold,
            SUM(f.total_price_paise)::BIGINT AS gross_sales_paise,
            SUM(f.allocated_discount_paise)::BIGINT AS allocated_discount_paise,
            (SUM(f.total_price_paise) - SUM(f.allocated_discount_paise))::BIGINT AS discounted_sales_paise,
            COUNT(DISTINCT f.order_id)::INT AS order_count
        FROM item_final f
        GROUP BY f.menu_item_key, f.product_name
    )
    SELECT pg_catalog.jsonb_build_object(
        'products', COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'menu_item_id', NULLIF(g.menu_item_key, ''),
                    'product_name', g.product_name,
                    'quantity_sold', g.quantity_sold,
                    'gross_sales_paise', g.gross_sales_paise,
                    'allocated_discount_paise', g.allocated_discount_paise,
                    'discounted_sales_paise', g.discounted_sales_paise,
                    'order_count', g.order_count
                )
                ORDER BY g.discounted_sales_paise DESC, g.product_name ASC, g.menu_item_key ASC
            ),
            '[]'::jsonb
        ),
        'totals', pg_catalog.jsonb_build_object(
            'quantity_sold', COALESCE(SUM(g.quantity_sold), 0)::BIGINT,
            'gross_sales_paise', COALESCE(SUM(g.gross_sales_paise), 0)::BIGINT,
            'allocated_discount_paise', COALESCE(SUM(g.allocated_discount_paise), 0)::BIGINT,
            'discounted_sales_paise', COALESCE(SUM(g.discounted_sales_paise), 0)::BIGINT
        )
    )
    INTO v_result
    FROM grouped g;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.compute_product_performance_for_range_internal(UUID, DATE, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_product_performance_for_range_internal(UUID, DATE, DATE) TO service_role;

-- -----------------------------------------------------------------------------
-- 2. OWNER-ONLY SALES & BUSINESS REPORT RPC (STATE: READ-ONLY)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_owner_sales_report(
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
    v_store_id UUID;
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
    v_current_date DATE;
    v_start DATE;
    v_end DATE;
    v_base JSONB;
    v_pay_counts RECORD;
    v_split RECORD;
    v_integrity RECORD;
    v_product_perf JSONB;
    v_cutoff_hour INT;
BEGIN
    v_actor_id := (SELECT auth.uid());
    IF v_actor_id IS NULL OR (SELECT auth.role()) IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: Authentication required to view sales reports.';
    END IF;

    SELECT id, store_id, role, is_active INTO v_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT COALESCE(v_profile.is_active, false) OR v_profile.role IS DISTINCT FROM 'owner' THEN
        RAISE EXCEPTION 'Unauthorized: Only an active owner may view sales reports.';
    END IF;

    IF v_profile.store_id IS NULL THEN
        RAISE EXCEPTION 'Forbidden: Owner account is not assigned to a store.';
    END IF;

    IF p_store_id IS NOT NULL AND p_store_id IS DISTINCT FROM v_profile.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Owner cannot access sales reports for another store.';
    END IF;

    v_store_id := v_profile.store_id;
    v_current_date := public.resolve_business_date(v_store_id, v_now);
    v_start := COALESCE(p_start_date, v_current_date);
    v_end := COALESCE(p_end_date, v_start);

    IF v_end < v_start THEN
        RAISE EXCEPTION 'Validation error: End date (%) cannot be earlier than start date (%).', v_end, v_start;
    END IF;

    IF (v_end - v_start) > 366 THEN
        RAISE EXCEPTION 'Validation error: Reporting date range cannot exceed 366 days.';
    END IF;

    -- Reuse the authoritative Migration 17 finalized sales/payments/daily aggregation.
    v_base := public.compute_finalized_sales_summary_internal(v_store_id, v_start, v_end);

    -- Payment transaction counts across finalized orders only (split payments counted per row).
    SELECT
        COUNT(p.id) FILTER (WHERE p.method = 'cash')::INT AS cash_payment_count,
        COUNT(p.id) FILTER (WHERE p.method = 'upi')::INT AS upi_payment_count,
        COUNT(p.id) FILTER (WHERE p.method = 'card')::INT AS card_payment_count,
        COUNT(p.id)::INT AS total_payment_count,
        COUNT(DISTINCT p.order_id)::INT AS paid_order_count
    INTO v_pay_counts
    FROM public.payments p
    JOIN public.orders o ON o.id = p.order_id
    WHERE o.store_id = v_store_id
      AND o.status = 'COMPLETED'
      AND o.business_date BETWEEN v_start AND v_end;

    WITH per_order AS (
        SELECT
            o.id,
            o.total_paise,
            COUNT(p.id)::INT AS payment_row_count
        FROM public.orders o
        JOIN public.payments p ON p.order_id = o.id
        WHERE o.store_id = v_store_id
          AND o.status = 'COMPLETED'
          AND o.business_date BETWEEN v_start AND v_end
        GROUP BY o.id, o.total_paise
    )
    SELECT
        (COUNT(*) FILTER (WHERE payment_row_count > 1))::INT AS split_order_count,
        COALESCE(SUM(total_paise) FILTER (WHERE payment_row_count > 1), 0)::BIGINT AS split_order_total_paise
    INTO v_split
    FROM per_order;

    SELECT
        (COUNT(*) FILTER (WHERE o.cgst_paise + o.sgst_paise <> o.tax_paise))::INT AS tax_split_mismatch_count,
        (COUNT(*) FILTER (WHERE (o.subtotal_paise - o.discount_paise) + o.tax_paise <> o.total_paise))::INT AS order_total_mismatch_count
    INTO v_integrity
    FROM public.orders o
    WHERE o.store_id = v_store_id
      AND o.status = 'COMPLETED'
      AND o.business_date BETWEEN v_start AND v_end;

    v_product_perf := public.compute_product_performance_for_range_internal(v_store_id, v_start, v_end);

    SELECT COALESCE(business_day_cutoff_hour, 0) INTO v_cutoff_hour
    FROM public.stores
    WHERE id = v_store_id;

    RETURN v_base || pg_catalog.jsonb_build_object(
        'gst_summary', pg_catalog.jsonb_build_object(
            'taxable_sales_paise', (v_base->'finalized_sales'->>'taxable_sales_paise')::BIGINT,
            'cgst_paise', (v_base->'finalized_sales'->>'cgst_paise')::BIGINT,
            'sgst_paise', (v_base->'finalized_sales'->>'sgst_paise')::BIGINT,
            'total_gst_paise', (v_base->'finalized_sales'->>'tax_paise')::BIGINT,
            'net_sales_paise', (v_base->'finalized_sales'->>'net_sales_paise')::BIGINT,
            'tax_split_mismatch_count', v_integrity.tax_split_mismatch_count,
            'order_total_mismatch_count', v_integrity.order_total_mismatch_count
        ),
        'payment_summary', pg_catalog.jsonb_build_object(
            'cash_paise', (v_base->'finalized_payments'->>'cash_paise')::BIGINT,
            'upi_paise', (v_base->'finalized_payments'->>'upi_paise')::BIGINT,
            'card_paise', (v_base->'finalized_payments'->>'card_paise')::BIGINT,
            'total_collected_paise', (v_base->'finalized_payments'->>'total_collected_paise')::BIGINT,
            'payment_count', v_pay_counts.total_payment_count,
            'cash_payment_count', v_pay_counts.cash_payment_count,
            'upi_payment_count', v_pay_counts.upi_payment_count,
            'card_payment_count', v_pay_counts.card_payment_count,
            'paid_order_count', v_pay_counts.paid_order_count,
            'split_payment_order_count', v_split.split_order_count,
            'split_payment_total_paise', v_split.split_order_total_paise,
            'collected_minus_net_paise',
                (v_base->'finalized_payments'->>'total_collected_paise')::BIGINT
                - (v_base->'finalized_sales'->>'net_sales_paise')::BIGINT
        ),
        'product_performance', v_product_perf->'products',
        'product_performance_totals', v_product_perf->'totals',
        'category_performance', pg_catalog.jsonb_build_object(
            'supported', false,
            'reason', 'Historical order items do not store the product category at the time of sale. Category attribution is not available for historical reporting and is not inferred from the current catalog.'
        ),
        'business_day_cutoff_hour', v_cutoff_hour
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_owner_sales_report(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_owner_sales_report(UUID, DATE, DATE) TO authenticated, service_role;
