-- =============================================================================
-- EVERYTIME CREAMERY — PHASE B: BUSINESS OPERATIONS & FINANCIAL MANAGEMENT ROLLBACK (MIGRATION 11)
-- Rollback: 20261129000011_business_operations_financials_rollback.sql
--
-- ROLLBACK SAFETY & IRREVERSIBLE FINANCIAL/AUDIT HISTORY INVARIANTS:
--   1. NO REFUNDS protections on public.refunds and H-2 terminal sync timestamp
--      restrictions on public.terminals.last_synced_at are PERMANENTLY PRESERVED.
--   2. Already-approved orders in public.orders and finalized Z-reports in
--      public.z_reports are NEVER deleted by this rollback.
--   3. The Phase B tables (public.cash_reconciliations, public.business_day_events,
--      public.business_days) are dropped ONLY if all three are completely empty
--      (zero rows). If any records exist, the tables, guard triggers, and RLS
--      policies are retained read-only to prevent silent loss of financial
--      audit history.
--   4. Restores the legacy z_reports_owner_only RLS policy if z_reports_owner_store_select
--      is dropped, while keeping z_reports immutable when non-empty.
-- =============================================================================

-- 1. Drop deferred amendment triggers on public.orders and public.payment_corrections
DROP TRIGGER IF EXISTS trg_orders_amend_closed_business_day ON public.orders;
DROP TRIGGER IF EXISTS trg_payment_corrections_amend_closed_business_day ON public.payment_corrections;

-- 2. Revoke and drop Phase B RPCs and helper functions
REVOKE EXECUTE ON FUNCTION public.get_owner_financial_dashboard(UUID) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.get_owner_financial_dashboard(UUID);

REVOKE EXECUTE ON FUNCTION public.list_business_days(UUID, INT) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.list_business_days(UUID, INT);

REVOKE EXECUTE ON FUNCTION public.get_business_day_overview(UUID, DATE) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.get_business_day_overview(UUID, DATE);

REVOKE EXECUTE ON FUNCTION public.generate_business_day_z_report(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.generate_business_day_z_report(UUID, TEXT);

REVOKE EXECUTE ON FUNCTION public.record_cash_reconciliation(UUID, BIGINT, UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.record_cash_reconciliation(UUID, BIGINT, UUID, TEXT);

REVOKE EXECUTE ON FUNCTION public.close_business_day(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.close_business_day(UUID, TEXT, BOOLEAN);

REVOKE EXECUTE ON FUNCTION public.open_business_day(UUID, DATE, BIGINT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.open_business_day(UUID, DATE, BIGINT, TEXT);

REVOKE EXECUTE ON FUNCTION public.resolve_business_date(UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.resolve_business_date(UUID, TIMESTAMPTZ);

DROP FUNCTION IF EXISTS public.trg_amend_closed_business_day();
DROP FUNCTION IF EXISTS public.generate_business_day_z_report_internal(UUID, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.log_business_day_event(UUID, UUID, TEXT, UUID, TEXT, JSONB);
DROP FUNCTION IF EXISTS public.business_day_unresolved_items(UUID, DATE, JSONB, JSONB);
DROP FUNCTION IF EXISTS public.business_day_cash_position(UUID, BIGINT, JSONB);
DROP FUNCTION IF EXISTS public.business_day_financial_fingerprint(JSONB, UUID);
DROP FUNCTION IF EXISTS public.compute_business_day_financials(UUID, DATE);
DROP FUNCTION IF EXISTS public.assert_active_store_owner(UUID);

-- 3. Safely remove Phase B tables and z_reports extensions ONLY when completely empty
DO $$
DECLARE
    v_days_count INT := 0;
    v_events_count INT := 0;
    v_recons_count INT := 0;
    v_z_count INT := 0;
BEGIN
    IF to_regclass('public.business_days') IS NOT NULL THEN
        SELECT COUNT(*) INTO v_days_count FROM public.business_days;
    END IF;
    IF to_regclass('public.business_day_events') IS NOT NULL THEN
        SELECT COUNT(*) INTO v_events_count FROM public.business_day_events;
    END IF;
    IF to_regclass('public.cash_reconciliations') IS NOT NULL THEN
        SELECT COUNT(*) INTO v_recons_count FROM public.cash_reconciliations;
    END IF;
    IF to_regclass('public.z_reports') IS NOT NULL THEN
        SELECT COUNT(*) INTO v_z_count FROM public.z_reports WHERE business_day_id IS NOT NULL;
    END IF;

    IF v_days_count = 0 AND v_events_count = 0 AND v_recons_count = 0 AND v_z_count = 0 THEN
        DROP POLICY IF EXISTS "z_reports_owner_store_select" ON public.z_reports;
        CREATE POLICY "z_reports_owner_only" ON public.z_reports
            FOR ALL TO authenticated
            USING (public.get_user_role() = 'owner');

        DROP TRIGGER IF EXISTS trg_protect_z_reports_integrity ON public.z_reports;
        DROP FUNCTION IF EXISTS public.trg_protect_z_reports_integrity();

        DROP INDEX IF EXISTS public.idx_z_reports_store_date;
        DROP INDEX IF EXISTS public.idx_z_reports_one_original_per_day;
        DROP INDEX IF EXISTS public.idx_z_reports_business_day_version;
        ALTER TABLE public.z_reports DROP CONSTRAINT IF EXISTS chk_z_report_business_day_versioning;

        ALTER TABLE public.z_reports
            DROP COLUMN IF EXISTS report_data,
            DROP COLUMN IF EXISTS generated_at,
            DROP COLUMN IF EXISTS generated_by,
            DROP COLUMN IF EXISTS content_hash,
            DROP COLUMN IF EXISTS amendment_trigger,
            DROP COLUMN IF EXISTS amendment_reason,
            DROP COLUMN IF EXISTS added_order_ids,
            DROP COLUMN IF EXISTS included_order_ids,
            DROP COLUMN IF EXISTS payment_discrepancy_count,
            DROP COLUMN IF EXISTS rejected_delayed_count,
            DROP COLUMN IF EXISTS approved_delayed_count,
            DROP COLUMN IF EXISTS pending_delayed_total_paise,
            DROP COLUMN IF EXISTS pending_delayed_count,
            DROP COLUMN IF EXISTS cash_reconciliation_status,
            DROP COLUMN IF EXISTS cash_reconciliation_id,
            DROP COLUMN IF EXISTS counted_cash_paise,
            DROP COLUMN IF EXISTS expected_cash_paise,
            DROP COLUMN IF EXISTS opening_float_paise,
            DROP COLUMN IF EXISTS average_order_value_paise,
            DROP COLUMN IF EXISTS total_collected_paise,
            DROP COLUMN IF EXISTS net_sales_paise,
            DROP COLUMN IF EXISTS sgst_paise,
            DROP COLUMN IF EXISTS cgst_paise,
            DROP COLUMN IF EXISTS tax_paise,
            DROP COLUMN IF EXISTS taxable_sales_paise,
            DROP COLUMN IF EXISTS discount_paise,
            DROP COLUMN IF EXISTS previous_report_id,
            DROP COLUMN IF EXISTS status,
            DROP COLUMN IF EXISTS report_type,
            DROP COLUMN IF EXISTS version,
            DROP COLUMN IF EXISTS business_day_id;

        DROP POLICY IF EXISTS "cash_reconciliations_owner_store_select" ON public.cash_reconciliations;
        DROP POLICY IF EXISTS "business_day_events_owner_store_select" ON public.business_day_events;
        DROP POLICY IF EXISTS "business_days_owner_store_select" ON public.business_days;

        DROP TRIGGER IF EXISTS trg_guard_cash_reconciliations ON public.cash_reconciliations;
        DROP FUNCTION IF EXISTS public.trg_guard_cash_reconciliations();

        DROP TRIGGER IF EXISTS trg_guard_business_day_events ON public.business_day_events;
        DROP FUNCTION IF EXISTS public.trg_guard_business_day_events();

        DROP TRIGGER IF EXISTS trg_protect_business_days_integrity ON public.business_days;
        DROP FUNCTION IF EXISTS public.trg_protect_business_days_integrity();

        DROP TABLE IF EXISTS public.cash_reconciliations;
        DROP TABLE IF EXISTS public.business_day_events;
        DROP TABLE IF EXISTS public.business_days;
    ELSE
        RAISE NOTICE 'Rollback safety notice: Retained business_days (% rows), business_day_events (% rows), cash_reconciliations (% rows), and versioned z_reports (% rows) read-only to preserve irreversible financial audit history.',
            v_days_count, v_events_count, v_recons_count, v_z_count;
    END IF;
END $$;
