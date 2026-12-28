-- =============================================================================
-- EVERYTIME CREAMERY — PHASE B: BUSINESS OPERATIONS & FINANCIAL MANAGEMENT (MIGRATION 11)
-- Migration: 20261129000011_business_operations_financials.sql
-- Status: REVIEW DRAFT — PENDING USER APPROVAL (DO NOT EXECUTE ON LIVE DB)
--
-- Scope:
--   1. public.resolve_business_date(): authoritative business-date resolution using the
--      store's existing business_day_cutoff_hour (default 04:00) in Asia/Kolkata (IST).
--      An order completed at 01:30 IST on 30 Nov belongs to business date 29 Nov.
--   2. public.business_days: explicit OPEN -> CLOSED lifecycle per store and business date.
--      Billing sessions remain fully independent (starting/stopping billing never opens or
--      closes a business day; nothing is closed automatically at 2:00 AM or at the cutoff).
--   3. public.business_day_events: append-only audit trail for every business-day decision.
--   4. public.cash_reconciliations: append-only, revisioned cash counts. Expected cash is
--      always computed in the database from finalized cash payments:
--         expected = opening float + finalized cash received - authorized payouts (0: no
--         payout workflow exists in this application)
--         difference = counted - expected
--   5. public.z_reports (EXISTING TABLE, EXTENDED — no duplicate reporting table):
--      business-day Z-reports with explicit versioning (v1 ORIGINAL, v2+ AMENDED),
--      immutable rows, content fingerprints for duplicate prevention, and full snapshots.
--   6. Amended Z-reports: when a completed order is added to (or a payment method is
--      corrected on) a business date that is already CLOSED — e.g. a delayed offline order
--      approved the following day — a DEFERRED constraint trigger generates a new AMENDED
--      Z-report version for the ORIGINAL business date inside the SAME transaction as the
--      approval. Approval and amendment either both commit or both roll back.
--      Earlier versions are never updated or deleted.
--   7. Owner-only, store-scoped SECURITY DEFINER RPCs with row locking for open/close,
--      reconciliation, report generation, and read models for the owner dashboard.
--
-- Invariants preserved:
--   - NO REFUNDS: public.refunds is not referenced for writes; no refund logic exists.
--   - Completed orders, order items, payments and payment amounts are never modified.
--   - Pending delayed offline orders live only in public.delayed_offline_orders and are
--     therefore never counted as finalized sales. Approved delayed orders are counted in
--     public.orders under their ORIGINAL business_date exactly once (orders.id PK).
--   - All money is BIGINT integer paise.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. AUTHORITATIVE BUSINESS DATE RESOLUTION
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.resolve_business_date(
    p_store_id UUID,
    p_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS DATE
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_cutoff INT;
BEGIN
    SELECT business_day_cutoff_hour INTO v_cutoff
    FROM public.stores
    WHERE id = p_store_id;

    v_cutoff := COALESCE(v_cutoff, 4);
    IF v_cutoff < 0 OR v_cutoff > 23 THEN
        v_cutoff := 4;
    END IF;

    RETURN ((COALESCE(p_at, pg_catalog.now()) AT TIME ZONE 'Asia/Kolkata')
            - pg_catalog.make_interval(hours => v_cutoff))::DATE;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. BUSINESS DAYS (EXPLICIT OPEN / CLOSED LIFECYCLE)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.business_days (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
    business_date DATE NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
    opening_float_paise BIGINT NOT NULL DEFAULT 0 CHECK (opening_float_paise >= 0 AND opening_float_paise <= 100000000000),
    opened_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    opened_by UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
    opening_notes TEXT CHECK (opening_notes IS NULL OR pg_catalog.char_length(opening_notes) <= 500),
    closed_at TIMESTAMPTZ,
    closed_by UUID REFERENCES public.profiles(id) ON DELETE RESTRICT,
    closing_notes TEXT CHECK (closing_notes IS NULL OR pg_catalog.char_length(closing_notes) <= 500),
    close_acknowledgements JSONB NOT NULL DEFAULT '[]'::jsonb,
    amendment_pending BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT unique_store_business_date UNIQUE (store_id, business_date),
    CONSTRAINT chk_business_day_state_valid CHECK (
        (status = 'OPEN' AND closed_at IS NULL AND closed_by IS NULL)
        OR
        (status = 'CLOSED' AND closed_at IS NOT NULL AND closed_by IS NOT NULL AND closed_at >= opened_at)
    )
);

-- Invariant: at most one OPEN business day per store at any time
CREATE UNIQUE INDEX IF NOT EXISTS idx_business_days_one_open_per_store
    ON public.business_days (store_id)
    WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_business_days_store_date
    ON public.business_days (store_id, business_date DESC);

CREATE OR REPLACE FUNCTION public.trg_protect_business_days_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Financial audit violation: Business days cannot be deleted (Business day ID: %).', OLD.id;
    END IF;

    IF pg_catalog.current_setting('app.business_day_rpc', true) IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Financial audit violation: Direct % on business_days is prohibited. Use open_business_day() / close_business_day().', TG_OP;
    END IF;

    IF TG_OP = 'INSERT' THEN
        RETURN NEW;
    END IF;

    IF OLD.id IS DISTINCT FROM NEW.id
       OR OLD.store_id IS DISTINCT FROM NEW.store_id
       OR OLD.business_date IS DISTINCT FROM NEW.business_date
       OR OLD.opening_float_paise IS DISTINCT FROM NEW.opening_float_paise
       OR OLD.opened_at IS DISTINCT FROM NEW.opened_at
       OR OLD.opened_by IS DISTINCT FROM NEW.opened_by
       OR OLD.opening_notes IS DISTINCT FROM NEW.opening_notes
       OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
        RAISE EXCEPTION 'Financial audit violation: Business day identity, date, opening float and opening attribution are immutable.';
    END IF;

    IF OLD.status = 'CLOSED' THEN
        IF NEW.status IS DISTINCT FROM 'CLOSED'
           OR OLD.closed_at IS DISTINCT FROM NEW.closed_at
           OR OLD.closed_by IS DISTINCT FROM NEW.closed_by
           OR OLD.closing_notes IS DISTINCT FROM NEW.closing_notes
           OR OLD.close_acknowledgements IS DISTINCT FROM NEW.close_acknowledgements THEN
            RAISE EXCEPTION 'Financial audit violation: A CLOSED business day cannot be reopened or have its closing record modified.';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_protect_business_days_integrity() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_protect_business_days_integrity ON public.business_days;
CREATE TRIGGER trg_protect_business_days_integrity
    BEFORE INSERT OR UPDATE OR DELETE ON public.business_days
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_protect_business_days_integrity();

-- -----------------------------------------------------------------------------
-- 3. APPEND-ONLY BUSINESS DAY EVENTS
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.business_day_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_day_id UUID NOT NULL REFERENCES public.business_days(id) ON DELETE RESTRICT,
    store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL CHECK (event_type IN (
        'OPENED',
        'CLOSED',
        'CASH_RECONCILED',
        'Z_REPORT_GENERATED',
        'Z_REPORT_AMENDED',
        'AMENDMENT_REQUIRED'
    )),
    actor_id UUID REFERENCES public.profiles(id) ON DELETE RESTRICT,
    actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'staff', 'system')),
    reason TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_business_day_events_day
    ON public.business_day_events (business_day_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_business_day_events_store
    ON public.business_day_events (store_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.trg_guard_business_day_events()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        RAISE EXCEPTION 'Audit violation: business_day_events records are strictly immutable and append-only.';
    END IF;

    IF pg_catalog.current_setting('app.business_day_rpc', true) IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Audit violation: Direct insertion into business_day_events is prohibited.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_guard_business_day_events() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_business_day_events ON public.business_day_events;
CREATE TRIGGER trg_guard_business_day_events
    BEFORE INSERT OR UPDATE OR DELETE ON public.business_day_events
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_guard_business_day_events();

-- -----------------------------------------------------------------------------
-- 4. APPEND-ONLY CASH RECONCILIATIONS (REVISIONED)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.cash_reconciliations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_day_id UUID NOT NULL REFERENCES public.business_days(id) ON DELETE RESTRICT,
    store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
    business_date DATE NOT NULL,
    revision INT NOT NULL CHECK (revision >= 1),
    opening_float_paise BIGINT NOT NULL CHECK (opening_float_paise >= 0),
    cash_sales_paise BIGINT NOT NULL CHECK (cash_sales_paise >= 0),
    authorized_payouts_paise BIGINT NOT NULL DEFAULT 0 CHECK (authorized_payouts_paise = 0),
    expected_closing_cash_paise BIGINT NOT NULL,
    counted_cash_paise BIGINT NOT NULL CHECK (counted_cash_paise >= 0 AND counted_cash_paise <= 100000000000),
    difference_paise BIGINT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('BALANCED', 'OVER', 'SHORT')),
    responsible_staff_member_id UUID REFERENCES public.staff_members(id) ON DELETE RESTRICT,
    notes TEXT CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 500),
    reconciled_by UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT unique_cash_reconciliation_revision UNIQUE (business_day_id, revision),
    CONSTRAINT chk_cash_expected_exact CHECK (
        expected_closing_cash_paise = opening_float_paise + cash_sales_paise - authorized_payouts_paise
    ),
    CONSTRAINT chk_cash_difference_exact CHECK (
        difference_paise = counted_cash_paise - expected_closing_cash_paise
    ),
    CONSTRAINT chk_cash_status_consistent CHECK (
        (status = 'BALANCED' AND difference_paise = 0)
        OR (status = 'OVER' AND difference_paise > 0)
        OR (status = 'SHORT' AND difference_paise < 0)
    )
);

CREATE INDEX IF NOT EXISTS idx_cash_reconciliations_day
    ON public.cash_reconciliations (business_day_id, revision DESC);

CREATE INDEX IF NOT EXISTS idx_cash_reconciliations_store_created
    ON public.cash_reconciliations (store_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.trg_guard_cash_reconciliations()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        RAISE EXCEPTION 'Financial audit violation: Cash reconciliation records are append-only and cannot be modified or deleted.';
    END IF;

    IF pg_catalog.current_setting('app.business_day_rpc', true) IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Financial audit violation: Direct insertion into cash_reconciliations is prohibited. Use record_cash_reconciliation().';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_guard_cash_reconciliations() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_cash_reconciliations ON public.cash_reconciliations;
CREATE TRIGGER trg_guard_cash_reconciliations
    BEFORE INSERT OR UPDATE OR DELETE ON public.cash_reconciliations
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_guard_cash_reconciliations();

-- -----------------------------------------------------------------------------
-- 5. EXTEND EXISTING public.z_reports FOR VERSIONED BUSINESS-DAY REPORTS
-- -----------------------------------------------------------------------------
-- Existing columns are reused: store_id, cashier_id (= responsible owner who generated
-- the version), shift_date (= business date), gross_sales_paise, cash/upi/card collected,
-- cash_discrepancy_paise, total_orders, created_at.

ALTER TABLE public.z_reports
    ADD COLUMN IF NOT EXISTS business_day_id UUID REFERENCES public.business_days(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS version INT,
    ADD COLUMN IF NOT EXISTS report_type TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT,
    ADD COLUMN IF NOT EXISTS previous_report_id UUID REFERENCES public.z_reports(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS discount_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS taxable_sales_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS tax_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cgst_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS sgst_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS net_sales_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_collected_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS average_order_value_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS opening_float_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS expected_cash_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS counted_cash_paise BIGINT,
    ADD COLUMN IF NOT EXISTS cash_reconciliation_id UUID REFERENCES public.cash_reconciliations(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS cash_reconciliation_status TEXT,
    ADD COLUMN IF NOT EXISTS pending_delayed_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pending_delayed_total_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS approved_delayed_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS rejected_delayed_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS payment_discrepancy_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS included_order_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
    ADD COLUMN IF NOT EXISTS added_order_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
    ADD COLUMN IF NOT EXISTS amendment_reason TEXT,
    ADD COLUMN IF NOT EXISTS amendment_trigger TEXT,
    ADD COLUMN IF NOT EXISTS content_hash TEXT,
    ADD COLUMN IF NOT EXISTS generated_by UUID REFERENCES public.profiles(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS generated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS report_data JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.z_reports DROP CONSTRAINT IF EXISTS chk_z_report_business_day_versioning;
ALTER TABLE public.z_reports ADD CONSTRAINT chk_z_report_business_day_versioning CHECK (
    business_day_id IS NULL
    OR (
        version IS NOT NULL AND version >= 1
        AND report_type IN ('ORIGINAL', 'AMENDED')
        AND status = 'FINALIZED'
        AND ((version = 1 AND report_type = 'ORIGINAL' AND previous_report_id IS NULL)
             OR (version > 1 AND report_type = 'AMENDED' AND previous_report_id IS NOT NULL
                 AND amendment_reason IS NOT NULL AND pg_catalog.char_length(pg_catalog.btrim(amendment_reason)) > 0))
        AND content_hash IS NOT NULL
        AND generated_by IS NOT NULL
        AND generated_at IS NOT NULL
        AND cgst_paise + sgst_paise = tax_paise
        AND taxable_sales_paise = gross_sales_paise - discount_paise
        AND net_sales_paise = taxable_sales_paise + tax_paise
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_z_reports_business_day_version
    ON public.z_reports (business_day_id, version)
    WHERE business_day_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_z_reports_one_original_per_day
    ON public.z_reports (business_day_id)
    WHERE business_day_id IS NOT NULL AND report_type = 'ORIGINAL';

CREATE INDEX IF NOT EXISTS idx_z_reports_store_date
    ON public.z_reports (store_id, shift_date DESC, version DESC);

-- Finalized Z-reports are immutable. Inserts only via report-generation RPCs.
CREATE OR REPLACE FUNCTION public.trg_protect_z_reports_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        RAISE EXCEPTION 'Financial audit violation: Finalized Z-reports are immutable and cannot be modified or deleted. Generate an amended version instead.';
    END IF;

    IF pg_catalog.current_setting('app.z_report_rpc', true) IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Financial audit violation: Direct insertion into z_reports is prohibited. Z-reports are generated by close_business_day() and generate_business_day_z_report().';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_protect_z_reports_integrity() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_protect_z_reports_integrity ON public.z_reports;
CREATE TRIGGER trg_protect_z_reports_integrity
    BEFORE INSERT OR UPDATE OR DELETE ON public.z_reports
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_protect_z_reports_integrity();

-- -----------------------------------------------------------------------------
-- 6. RLS & LEAST-PRIVILEGE GRANTS (OWNER-ONLY, STORE-SCOPED READS; RPC-ONLY WRITES)
-- -----------------------------------------------------------------------------

ALTER TABLE public.business_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_day_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cash_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.z_reports ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.business_days FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.business_day_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.cash_reconciliations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.z_reports FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.business_days TO authenticated;
GRANT SELECT ON public.business_day_events TO authenticated;
GRANT SELECT ON public.cash_reconciliations TO authenticated;
GRANT SELECT ON public.z_reports TO authenticated;

GRANT ALL ON public.business_days TO service_role;
GRANT ALL ON public.business_day_events TO service_role;
GRANT ALL ON public.cash_reconciliations TO service_role;
GRANT ALL ON public.z_reports TO service_role;

DROP POLICY IF EXISTS "business_days_owner_store_select" ON public.business_days;
CREATE POLICY "business_days_owner_store_select" ON public.business_days
    FOR SELECT TO authenticated
    USING (public.get_user_role() = 'owner' AND store_id = public.get_user_store_id());

DROP POLICY IF EXISTS "business_day_events_owner_store_select" ON public.business_day_events;
CREATE POLICY "business_day_events_owner_store_select" ON public.business_day_events
    FOR SELECT TO authenticated
    USING (public.get_user_role() = 'owner' AND store_id = public.get_user_store_id());

DROP POLICY IF EXISTS "cash_reconciliations_owner_store_select" ON public.cash_reconciliations;
CREATE POLICY "cash_reconciliations_owner_store_select" ON public.cash_reconciliations
    FOR SELECT TO authenticated
    USING (public.get_user_role() = 'owner' AND store_id = public.get_user_store_id());

-- Replace the legacy FOR ALL owner policy with a store-scoped read-only policy
DROP POLICY IF EXISTS "z_reports_owner_only" ON public.z_reports;
DROP POLICY IF EXISTS "z_reports_owner_store_select" ON public.z_reports;
CREATE POLICY "z_reports_owner_store_select" ON public.z_reports
    FOR SELECT TO authenticated
    USING (public.get_user_role() = 'owner' AND store_id = public.get_user_store_id());

-- -----------------------------------------------------------------------------
-- 7. INTERNAL HELPERS (NOT EXECUTABLE BY CLIENT ROLES)
-- -----------------------------------------------------------------------------

-- Authenticated, active owner assigned to exactly this store
CREATE OR REPLACE FUNCTION public.assert_active_store_owner(p_store_id UUID)
RETURNS public.profiles
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor_id UUID;
    v_profile public.profiles%ROWTYPE;
BEGIN
    v_actor_id := (SELECT auth.uid());

    IF v_actor_id IS NULL OR (SELECT auth.role()) IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: Business-day financial operations require an authenticated owner session.';
    END IF;

    SELECT * INTO v_profile FROM public.profiles WHERE id = v_actor_id;

    IF NOT FOUND OR v_profile.role IS DISTINCT FROM 'owner' OR NOT COALESCE(v_profile.is_active, false) THEN
        RAISE EXCEPTION 'Unauthorized: Only an active owner may manage business days, cash reconciliation and Z-reports.';
    END IF;

    IF p_store_id IS NULL OR v_profile.store_id IS NULL OR v_profile.store_id IS DISTINCT FROM p_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Owner cannot access business-day financial records for another store.';
    END IF;

    RETURN v_profile;
END;
$$;

-- Authoritative financial aggregation for one store and business date.
-- Sales come ONLY from public.orders (status COMPLETED). Payments are counted once per
-- payments row joined to its order by PK. Pending delayed offline orders are reported
-- separately and never included in sales or payment totals.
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

    SELECT
        (COUNT(*) FILTER (WHERE d.review_status = 'PENDING_REVIEW'))::INT AS pending_count,
        COALESCE(SUM(d.total_paise) FILTER (WHERE d.review_status = 'PENDING_REVIEW'), 0)::BIGINT AS pending_total,
        (COUNT(*) FILTER (WHERE d.review_status = 'APPROVED'))::INT AS approved_count,
        COALESCE(SUM(d.total_paise) FILTER (WHERE d.review_status = 'APPROVED'), 0)::BIGINT AS approved_total,
        (COUNT(*) FILTER (WHERE d.review_status = 'REJECTED'))::INT AS rejected_count,
        COALESCE(SUM(d.total_paise) FILTER (WHERE d.review_status = 'REJECTED'), 0)::BIGINT AS rejected_total
    INTO v_delayed
    FROM public.delayed_offline_orders d
    WHERE d.store_id = p_store_id
      AND d.business_date = p_business_date;

    SELECT
        COALESCE(SUM((pay->>'amount_paise')::BIGINT) FILTER (WHERE pay->>'method' = 'cash'), 0)::BIGINT AS cash,
        COALESCE(SUM((pay->>'amount_paise')::BIGINT) FILTER (WHERE pay->>'method' = 'upi'), 0)::BIGINT AS upi,
        COALESCE(SUM((pay->>'amount_paise')::BIGINT) FILTER (WHERE pay->>'method' = 'card'), 0)::BIGINT AS card
    INTO v_pending_pay
    FROM public.delayed_offline_orders d
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(d.payments) AS pay
    WHERE d.store_id = p_store_id
      AND d.business_date = p_business_date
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
        -- Integer half-up rounding: (2 * total + count) / (2 * count)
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

-- Deterministic fingerprint of the financially relevant content of a Z-report
CREATE OR REPLACE FUNCTION public.business_day_financial_fingerprint(
    p_financials JSONB,
    p_cash_reconciliation_id UUID
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT pg_catalog.md5(pg_catalog.jsonb_build_object(
        'order_ids', COALESCE(p_financials->'order_ids', '[]'::jsonb),
        'sales', p_financials->'sales',
        'cash_paise', p_financials->'payments'->'cash_paise',
        'upi_paise', p_financials->'payments'->'upi_paise',
        'card_paise', p_financials->'payments'->'card_paise',
        'total_collected_paise', p_financials->'payments'->'total_collected_paise',
        'cash_reconciliation_id', p_cash_reconciliation_id
    )::TEXT);
$$;

-- Cash position for a business day based on authoritative cash payments
CREATE OR REPLACE FUNCTION public.business_day_cash_position(
    p_business_day_id UUID,
    p_opening_float_paise BIGINT,
    p_financials JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_cash BIGINT;
    v_expected BIGINT;
    v_recon public.cash_reconciliations%ROWTYPE;
    v_has_recon BOOLEAN := false;
    v_status TEXT := 'NOT_RECONCILED';
    v_difference BIGINT := NULL;
BEGIN
    v_cash := COALESCE((p_financials->'payments'->>'cash_paise')::BIGINT, 0);
    v_expected := COALESCE(p_opening_float_paise, 0) + v_cash - 0;

    IF p_business_day_id IS NOT NULL THEN
        SELECT * INTO v_recon
        FROM public.cash_reconciliations
        WHERE business_day_id = p_business_day_id
        ORDER BY revision DESC
        LIMIT 1;
        v_has_recon := FOUND;
    END IF;

    IF v_has_recon THEN
        v_difference := v_recon.counted_cash_paise - v_expected;
        IF v_recon.expected_closing_cash_paise IS DISTINCT FROM v_expected THEN
            v_status := 'STALE';
        ELSE
            v_status := v_recon.status;
        END IF;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'opening_float_paise', COALESCE(p_opening_float_paise, 0),
        'cash_sales_paise', v_cash,
        'authorized_payouts_paise', 0,
        'payouts_supported', false,
        'expected_closing_cash_paise', v_expected,
        'counted_cash_paise', CASE WHEN v_has_recon THEN v_recon.counted_cash_paise ELSE NULL END,
        'difference_paise', v_difference,
        'status', v_status,
        'reconciliation_id', CASE WHEN v_has_recon THEN v_recon.id ELSE NULL END,
        'revision', CASE WHEN v_has_recon THEN v_recon.revision ELSE NULL END,
        'recorded_expected_paise', CASE WHEN v_has_recon THEN v_recon.expected_closing_cash_paise ELSE NULL END,
        'reconciled_at', CASE WHEN v_has_recon THEN v_recon.created_at ELSE NULL END,
        'reconciled_by', CASE WHEN v_has_recon THEN v_recon.reconciled_by ELSE NULL END
    );
END;
$$;

-- Unresolved financial items. BLOCKING items prevent closing; ACKNOWLEDGE items require
-- an explicit, audited acknowledgement on close (never silently ignored).
CREATE OR REPLACE FUNCTION public.business_day_unresolved_items(
    p_store_id UUID,
    p_business_date DATE,
    p_financials JSONB,
    p_cash_position JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_items JSONB := '[]'::jsonb;
    v_current_date DATE;
    v_active INT;
    v_disc INT;
    v_tax_mismatch INT;
    v_total_mismatch INT;
    v_pending INT;
    v_pending_total BIGINT;
    v_cash_status TEXT;
BEGIN
    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.now());
    v_active := COALESCE((p_financials->>'active_billing_sessions')::INT, 0);
    v_disc := COALESCE((p_financials->'payments'->>'discrepancy_count')::INT, 0);
    v_tax_mismatch := COALESCE((p_financials->'integrity'->>'tax_split_mismatch_count')::INT, 0);
    v_total_mismatch := COALESCE((p_financials->'integrity'->>'order_total_mismatch_count')::INT, 0);
    v_pending := COALESCE((p_financials->'delayed'->>'pending_count')::INT, 0);
    v_pending_total := COALESCE((p_financials->'delayed'->>'pending_total_paise')::BIGINT, 0);
    v_cash_status := COALESCE(p_cash_position->>'status', 'NOT_RECONCILED');

    -- Active billing can still create orders for the current business date
    IF v_active > 0 AND p_business_date >= v_current_date THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'ACTIVE_BILLING_SESSIONS',
            'severity', 'BLOCKING',
            'count', v_active,
            'message', 'Billing is still ON for ' || v_active || ' terminal(s). Stop billing before closing the current business day.'
        ));
    END IF;

    IF v_disc > 0 THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'PAYMENT_DISCREPANCIES',
            'severity', 'BLOCKING',
            'count', v_disc,
            'message', v_disc || ' completed order(s) have payment totals that do not equal the order total.'
        ));
    END IF;

    IF v_tax_mismatch > 0 OR v_total_mismatch > 0 THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'ORDER_TOTAL_INTEGRITY',
            'severity', 'BLOCKING',
            'count', v_tax_mismatch + v_total_mismatch,
            'message', 'Order tax split or total integrity check failed for ' || (v_tax_mismatch + v_total_mismatch) || ' order(s).'
        ));
    END IF;

    IF v_pending > 0 THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'PENDING_DELAYED_ORDERS',
            'severity', 'ACKNOWLEDGE',
            'count', v_pending,
            'amount_paise', v_pending_total,
            'message', v_pending || ' delayed offline order(s) are awaiting owner review and are NOT included in finalized sales. Approving them later generates an amended Z-report for this business date.'
        ));
    END IF;

    IF v_cash_status = 'NOT_RECONCILED' THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'CASH_NOT_RECONCILED',
            'severity', 'ACKNOWLEDGE',
            'count', 1,
            'message', 'No cash count has been recorded for this business day.'
        ));
    ELSIF v_cash_status = 'STALE' THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'CASH_RECONCILIATION_STALE',
            'severity', 'ACKNOWLEDGE',
            'count', 1,
            'message', 'Finalized cash sales changed after the latest cash count. Record a new cash count.'
        ));
    ELSIF v_cash_status IN ('OVER', 'SHORT') THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'CASH_DISCREPANCY',
            'severity', 'ACKNOWLEDGE',
            'count', 1,
            'amount_paise', COALESCE((p_cash_position->>'difference_paise')::BIGINT, 0),
            'message', 'Counted cash is ' || v_cash_status || ' by ' || pg_catalog.abs(COALESCE((p_cash_position->>'difference_paise')::BIGINT, 0)) || ' paise.'
        ));
    END IF;

    RETURN v_items;
END;
$$;

CREATE OR REPLACE FUNCTION public.log_business_day_event(
    p_business_day_id UUID,
    p_store_id UUID,
    p_event_type TEXT,
    p_actor_id UUID,
    p_reason TEXT,
    p_metadata JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_role TEXT := 'system';
BEGIN
    IF p_actor_id IS NOT NULL THEN
        SELECT role INTO v_role FROM public.profiles WHERE id = p_actor_id;
        v_role := COALESCE(v_role, 'system');
    END IF;

    PERFORM pg_catalog.set_config('app.business_day_rpc', 'true', true);
    INSERT INTO public.business_day_events (
        business_day_id, store_id, event_type, actor_id, actor_role, reason, metadata, created_at
    ) VALUES (
        p_business_day_id, p_store_id, p_event_type, p_actor_id, v_role,
        nullif(pg_catalog.btrim(COALESCE(p_reason, '')), ''),
        COALESCE(p_metadata, '{}'::jsonb),
        pg_catalog.clock_timestamp()
    );
    PERFORM pg_catalog.set_config('app.business_day_rpc', 'false', true);
END;
$$;

-- Internal Z-report version generator. Caller must hold authorization.
-- Idempotent: returns the latest version unchanged if the financial fingerprint matches.
CREATE OR REPLACE FUNCTION public.generate_business_day_z_report_internal(
    p_business_day_id UUID,
    p_actor_id UUID,
    p_trigger TEXT,
    p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_day public.business_days%ROWTYPE;
    v_store RECORD;
    v_fin JSONB;
    v_cash JSONB;
    v_latest public.z_reports%ROWTYPE;
    v_has_latest BOOLEAN := false;
    v_hash TEXT;
    v_version INT;
    v_type TEXT;
    v_reason TEXT;
    v_order_ids UUID[];
    v_added UUID[] := '{}'::uuid[];
    v_removed UUID[] := '{}'::uuid[];
    v_added_orders JSONB := '[]'::jsonb;
    v_previous_totals JSONB := NULL;
    v_difference JSONB := NULL;
    v_actor UUID;
    v_actor_name TEXT;
    v_opened_by_name TEXT;
    v_closed_by_name TEXT;
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
    v_report_id UUID := gen_random_uuid();
    v_recon_id UUID;
    v_counted BIGINT;
    v_cash_diff BIGINT;
BEGIN
    SELECT * INTO v_day FROM public.business_days WHERE id = p_business_day_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Business day % does not exist.', p_business_day_id;
    END IF;

    IF v_day.status IS DISTINCT FROM 'CLOSED' THEN
        RAISE EXCEPTION 'Validation error: Z-reports can only be generated for a CLOSED business day.';
    END IF;

    SELECT id, name, address, gstin INTO v_store FROM public.stores WHERE id = v_day.store_id;

    v_fin := public.compute_business_day_financials(v_day.store_id, v_day.business_date);
    v_cash := public.business_day_cash_position(v_day.id, v_day.opening_float_paise, v_fin);
    v_recon_id := nullif(v_cash->>'reconciliation_id', '')::UUID;
    v_hash := public.business_day_financial_fingerprint(v_fin, v_recon_id);

    SELECT * INTO v_latest
    FROM public.z_reports
    WHERE business_day_id = v_day.id
    ORDER BY version DESC
    LIMIT 1;
    v_has_latest := FOUND;

    IF v_has_latest AND v_latest.content_hash = v_hash THEN
        IF v_day.amendment_pending THEN
            PERFORM pg_catalog.set_config('app.business_day_rpc', 'true', true);
            UPDATE public.business_days SET amendment_pending = false, updated_at = v_now WHERE id = v_day.id;
            PERFORM pg_catalog.set_config('app.business_day_rpc', 'false', true);
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'created', false,
            'idempotent', true,
            'report_id', v_latest.id,
            'business_day_id', v_day.id,
            'business_date', v_day.business_date,
            'version', v_latest.version,
            'report_type', v_latest.report_type
        );
    END IF;

    v_version := CASE WHEN v_has_latest THEN v_latest.version + 1 ELSE 1 END;
    v_type := CASE WHEN v_version = 1 THEN 'ORIGINAL' ELSE 'AMENDED' END;
    v_reason := nullif(pg_catalog.btrim(COALESCE(p_reason, '')), '');

    IF v_type = 'AMENDED' AND v_reason IS NULL THEN
        RAISE EXCEPTION 'Validation error: An amendment reason is required to generate an amended Z-report.';
    END IF;

    SELECT COALESCE(pg_catalog.array_agg(x::UUID ORDER BY x::UUID), '{}'::uuid[])
    INTO v_order_ids
    FROM pg_catalog.jsonb_array_elements_text(v_fin->'order_ids') AS x;

    IF v_has_latest THEN
        SELECT COALESCE(pg_catalog.array_agg(u ORDER BY u), '{}'::uuid[]) INTO v_added
        FROM pg_catalog.unnest(v_order_ids) AS u
        WHERE NOT (u = ANY (v_latest.included_order_ids));

        SELECT COALESCE(pg_catalog.array_agg(u ORDER BY u), '{}'::uuid[]) INTO v_removed
        FROM pg_catalog.unnest(v_latest.included_order_ids) AS u
        WHERE NOT (u = ANY (v_order_ids));

        IF pg_catalog.cardinality(v_removed) > 0 THEN
            RAISE EXCEPTION 'Financial integrity error: % previously reported order(s) are missing from business date %. Report generation aborted.',
                pg_catalog.cardinality(v_removed), v_day.business_date;
        END IF;

        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'order_id', o.id,
            'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
            'business_date', o.business_date,
            'billing_session_id', o.billing_session_id,
            'terminal_id', o.terminal_id,
            'cashier_id', o.cashier_id,
            'staff_member_id', o.staff_member_id,
            'subtotal_paise', o.subtotal_paise,
            'discount_paise', o.discount_paise,
            'tax_paise', o.tax_paise,
            'cgst_paise', o.cgst_paise,
            'sgst_paise', o.sgst_paise,
            'total_paise', o.total_paise,
            'delayed_offline', d.id IS NOT NULL,
            'approved_by', d.reviewed_by,
            'approved_by_name', rp.full_name,
            'approved_at', d.reviewed_at,
            'payments', (
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                    'payment_id', p.id, 'method', p.method, 'amount_paise', p.amount_paise
                ) ORDER BY p.id), '[]'::jsonb)
                FROM public.payments p WHERE p.order_id = o.id
            )
        ) ORDER BY o.id), '[]'::jsonb)
        INTO v_added_orders
        FROM public.orders o
        LEFT JOIN public.delayed_offline_orders d ON d.id = o.id
        LEFT JOIN public.profiles rp ON rp.id = d.reviewed_by
        WHERE o.id = ANY (v_added);

        v_previous_totals := pg_catalog.jsonb_build_object(
            'version', v_latest.version,
            'order_count', v_latest.total_orders,
            'gross_sales_paise', v_latest.gross_sales_paise,
            'discount_paise', v_latest.discount_paise,
            'taxable_sales_paise', v_latest.taxable_sales_paise,
            'tax_paise', v_latest.tax_paise,
            'cgst_paise', v_latest.cgst_paise,
            'sgst_paise', v_latest.sgst_paise,
            'net_sales_paise', v_latest.net_sales_paise,
            'cash_paise', v_latest.cash_collected_paise,
            'upi_paise', v_latest.upi_collected_paise,
            'card_paise', v_latest.card_collected_paise,
            'total_collected_paise', v_latest.total_collected_paise
        );

        v_difference := pg_catalog.jsonb_build_object(
            'order_count', (v_fin->'sales'->>'order_count')::INT - v_latest.total_orders,
            'gross_sales_paise', (v_fin->'sales'->>'gross_sales_paise')::BIGINT - v_latest.gross_sales_paise,
            'discount_paise', (v_fin->'sales'->>'discount_paise')::BIGINT - v_latest.discount_paise,
            'taxable_sales_paise', (v_fin->'sales'->>'taxable_sales_paise')::BIGINT - v_latest.taxable_sales_paise,
            'tax_paise', (v_fin->'sales'->>'tax_paise')::BIGINT - v_latest.tax_paise,
            'cgst_paise', (v_fin->'sales'->>'cgst_paise')::BIGINT - v_latest.cgst_paise,
            'sgst_paise', (v_fin->'sales'->>'sgst_paise')::BIGINT - v_latest.sgst_paise,
            'net_sales_paise', (v_fin->'sales'->>'net_sales_paise')::BIGINT - v_latest.net_sales_paise,
            'cash_paise', (v_fin->'payments'->>'cash_paise')::BIGINT - v_latest.cash_collected_paise,
            'upi_paise', (v_fin->'payments'->>'upi_paise')::BIGINT - v_latest.upi_collected_paise,
            'card_paise', (v_fin->'payments'->>'card_paise')::BIGINT - v_latest.card_collected_paise,
            'total_collected_paise', (v_fin->'payments'->>'total_collected_paise')::BIGINT - v_latest.total_collected_paise
        );
    END IF;

    v_actor := COALESCE(p_actor_id, v_day.closed_by);
    SELECT full_name INTO v_actor_name FROM public.profiles WHERE id = v_actor;
    SELECT full_name INTO v_opened_by_name FROM public.profiles WHERE id = v_day.opened_by;
    SELECT full_name INTO v_closed_by_name FROM public.profiles WHERE id = v_day.closed_by;

    v_counted := nullif(v_cash->>'counted_cash_paise', '')::BIGINT;
    v_cash_diff := nullif(v_cash->>'difference_paise', '')::BIGINT;

    PERFORM pg_catalog.set_config('app.z_report_rpc', 'true', true);

    INSERT INTO public.z_reports (
        id, store_id, cashier_id, shift_id, shift_date,
        gross_sales_paise, cash_collected_paise, upi_collected_paise, card_collected_paise,
        cash_discrepancy_paise, total_orders, created_at,
        business_day_id, version, report_type, status, previous_report_id,
        discount_paise, taxable_sales_paise, tax_paise, cgst_paise, sgst_paise,
        net_sales_paise, total_collected_paise, average_order_value_paise,
        opening_float_paise, expected_cash_paise, counted_cash_paise,
        cash_reconciliation_id, cash_reconciliation_status,
        pending_delayed_count, pending_delayed_total_paise, approved_delayed_count, rejected_delayed_count,
        payment_discrepancy_count, included_order_ids, added_order_ids,
        amendment_reason, amendment_trigger, content_hash, generated_by, generated_at, report_data
    ) VALUES (
        v_report_id, v_day.store_id, v_actor, NULL, v_day.business_date,
        (v_fin->'sales'->>'gross_sales_paise')::BIGINT,
        (v_fin->'payments'->>'cash_paise')::BIGINT,
        (v_fin->'payments'->>'upi_paise')::BIGINT,
        (v_fin->'payments'->>'card_paise')::BIGINT,
        COALESCE(v_cash_diff, 0),
        (v_fin->'sales'->>'order_count')::INT,
        v_now,
        v_day.id, v_version, v_type, 'FINALIZED',
        CASE WHEN v_has_latest THEN v_latest.id ELSE NULL END,
        (v_fin->'sales'->>'discount_paise')::BIGINT,
        (v_fin->'sales'->>'taxable_sales_paise')::BIGINT,
        (v_fin->'sales'->>'tax_paise')::BIGINT,
        (v_fin->'sales'->>'cgst_paise')::BIGINT,
        (v_fin->'sales'->>'sgst_paise')::BIGINT,
        (v_fin->'sales'->>'net_sales_paise')::BIGINT,
        (v_fin->'payments'->>'total_collected_paise')::BIGINT,
        (v_fin->'sales'->>'average_order_value_paise')::BIGINT,
        v_day.opening_float_paise,
        (v_cash->>'expected_closing_cash_paise')::BIGINT,
        v_counted,
        v_recon_id,
        v_cash->>'status',
        (v_fin->'delayed'->>'pending_count')::INT,
        (v_fin->'delayed'->>'pending_total_paise')::BIGINT,
        (v_fin->'delayed'->>'approved_count')::INT,
        (v_fin->'delayed'->>'rejected_count')::INT,
        (v_fin->'payments'->>'discrepancy_count')::INT,
        v_order_ids,
        v_added,
        CASE WHEN v_type = 'AMENDED' THEN v_reason ELSE NULL END,
        COALESCE(nullif(pg_catalog.btrim(COALESCE(p_trigger, '')), ''), CASE WHEN v_type = 'ORIGINAL' THEN 'BUSINESS_DAY_CLOSED' ELSE 'MANUAL_REGENERATION' END),
        v_hash,
        v_actor,
        v_now,
        pg_catalog.jsonb_build_object(
            'business_day', pg_catalog.jsonb_build_object(
                'id', v_day.id,
                'store_id', v_day.store_id,
                'store_name', v_store.name,
                'store_address', v_store.address,
                'store_gstin', v_store.gstin,
                'business_date', v_day.business_date,
                'opened_at', v_day.opened_at,
                'opened_by', v_day.opened_by,
                'opened_by_name', v_opened_by_name,
                'closed_at', v_day.closed_at,
                'closed_by', v_day.closed_by,
                'closed_by_name', v_closed_by_name,
                'closing_notes', v_day.closing_notes,
                'close_acknowledgements', v_day.close_acknowledgements
            ),
            'sales', v_fin->'sales',
            'payments', v_fin->'payments',
            'delayed', v_fin->'delayed',
            'integrity', v_fin->'integrity',
            'cash_reconciliation', v_cash,
            'generated_by_name', v_actor_name,
            'amendment', CASE WHEN v_type = 'AMENDED' THEN pg_catalog.jsonb_build_object(
                'previous_report_id', v_latest.id,
                'previous_version', v_latest.version,
                'previous_totals', v_previous_totals,
                'difference', v_difference,
                'added_orders', v_added_orders,
                'reason', v_reason,
                'trigger', p_trigger
            ) ELSE NULL END
        )
    );

    PERFORM pg_catalog.set_config('app.z_report_rpc', 'false', true);

    PERFORM pg_catalog.set_config('app.business_day_rpc', 'true', true);
    UPDATE public.business_days SET amendment_pending = false, updated_at = v_now WHERE id = v_day.id;
    PERFORM pg_catalog.set_config('app.business_day_rpc', 'false', true);

    PERFORM public.log_business_day_event(
        v_day.id,
        v_day.store_id,
        CASE WHEN v_type = 'ORIGINAL' THEN 'Z_REPORT_GENERATED' ELSE 'Z_REPORT_AMENDED' END,
        v_actor,
        v_reason,
        pg_catalog.jsonb_build_object(
            'report_id', v_report_id,
            'version', v_version,
            'report_type', v_type,
            'trigger', p_trigger,
            'added_order_ids', pg_catalog.to_jsonb(v_added),
            'net_sales_paise', (v_fin->'sales'->>'net_sales_paise')::BIGINT,
            'difference', v_difference
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'created', true,
        'idempotent', false,
        'report_id', v_report_id,
        'business_day_id', v_day.id,
        'business_date', v_day.business_date,
        'version', v_version,
        'report_type', v_type,
        'added_order_ids', pg_catalog.to_jsonb(v_added),
        'difference', v_difference
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.assert_active_store_owner(UUID) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compute_business_day_financials(UUID, DATE) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.business_day_financial_fingerprint(JSONB, UUID) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.business_day_cash_position(UUID, BIGINT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.business_day_unresolved_items(UUID, DATE, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.log_business_day_event(UUID, UUID, TEXT, UUID, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.generate_business_day_z_report_internal(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 8. OWNER RPC: OPEN BUSINESS DAY
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.open_business_day(
    p_store_id UUID,
    p_business_date DATE DEFAULT NULL,
    p_opening_float_paise BIGINT DEFAULT 0,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_current_date DATE;
    v_date DATE;
    v_existing public.business_days%ROWTYPE;
    v_day public.business_days%ROWTYPE;
    v_notes TEXT;
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
    v_profile := public.assert_active_store_owner(p_store_id);

    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.now());
    v_date := COALESCE(p_business_date, v_current_date);

    IF v_date > v_current_date THEN
        RAISE EXCEPTION 'Validation error: Cannot open a future business date (%). The current business date is %.', v_date, v_current_date;
    END IF;

    IF p_opening_float_paise IS NULL OR p_opening_float_paise < 0 OR p_opening_float_paise > 100000000000 THEN
        RAISE EXCEPTION 'Validation error: Opening cash float must be a non-negative integer amount in paise.';
    END IF;

    v_notes := nullif(pg_catalog.btrim(COALESCE(p_notes, '')), '');
    IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'Validation error: Notes must be 500 characters or fewer.';
    END IF;

    -- Serialize all open/close operations for this store
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('business_day_store_' || p_store_id::TEXT));

    SELECT * INTO v_existing
    FROM public.business_days
    WHERE store_id = p_store_id AND business_date = v_date
    FOR UPDATE;

    IF FOUND THEN
        RAISE EXCEPTION 'Conflict: Business day % already exists for this store with status %.', v_date, v_existing.status;
    END IF;

    SELECT * INTO v_existing
    FROM public.business_days
    WHERE store_id = p_store_id AND status = 'OPEN'
    FOR UPDATE;

    IF FOUND THEN
        RAISE EXCEPTION 'Conflict: Business day % is still OPEN. Close it before opening another business day.', v_existing.business_date;
    END IF;

    PERFORM pg_catalog.set_config('app.business_day_rpc', 'true', true);
    INSERT INTO public.business_days (
        store_id, business_date, status, opening_float_paise, opened_at, opened_by, opening_notes, created_at, updated_at
    ) VALUES (
        p_store_id, v_date, 'OPEN', p_opening_float_paise, v_now, v_profile.id, v_notes, v_now, v_now
    )
    RETURNING * INTO v_day;
    PERFORM pg_catalog.set_config('app.business_day_rpc', 'false', true);

    PERFORM public.log_business_day_event(
        v_day.id, p_store_id, 'OPENED', v_profile.id, v_notes,
        pg_catalog.jsonb_build_object(
            'business_date', v_date,
            'opening_float_paise', p_opening_float_paise,
            'resolved_current_business_date', v_current_date
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'business_day_id', v_day.id,
        'store_id', v_day.store_id,
        'business_date', v_day.business_date,
        'status', v_day.status,
        'opening_float_paise', v_day.opening_float_paise,
        'opened_at', v_day.opened_at,
        'opened_by', v_day.opened_by,
        'opened_by_name', v_profile.full_name
    );
END;
$$;

-- -----------------------------------------------------------------------------
-- 9. OWNER RPC: CLOSE BUSINESS DAY (+ ORIGINAL Z-REPORT IN SAME TRANSACTION)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.close_business_day(
    p_business_day_id UUID,
    p_closing_notes TEXT DEFAULT NULL,
    p_acknowledge_unresolved BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_store_id UUID;
    v_profile public.profiles%ROWTYPE;
    v_day public.business_days%ROWTYPE;
    v_fin JSONB;
    v_cash JSONB;
    v_items JSONB;
    v_blocking JSONB;
    v_ack JSONB;
    v_notes TEXT;
    v_report JSONB;
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
    IF p_business_day_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Business day ID is required.';
    END IF;

    SELECT store_id INTO v_store_id FROM public.business_days WHERE id = p_business_day_id;
    IF NOT FOUND THEN
        -- Do not leak existence before authorization: authorize against caller's own store first
        PERFORM public.assert_active_store_owner(public.get_user_store_id());
        RAISE EXCEPTION 'Validation error: Business day % does not exist.', p_business_day_id;
    END IF;

    v_profile := public.assert_active_store_owner(v_store_id);

    v_notes := nullif(pg_catalog.btrim(COALESCE(p_closing_notes, '')), '');
    IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'Validation error: Notes must be 500 characters or fewer.';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('business_day_store_' || v_store_id::TEXT));

    SELECT * INTO v_day FROM public.business_days WHERE id = p_business_day_id FOR UPDATE;

    IF v_day.status = 'CLOSED' THEN
        RAISE EXCEPTION 'Conflict: Business day % is already CLOSED (closed at %).', v_day.business_date, v_day.closed_at;
    END IF;

    v_fin := public.compute_business_day_financials(v_day.store_id, v_day.business_date);
    v_cash := public.business_day_cash_position(v_day.id, v_day.opening_float_paise, v_fin);
    v_items := public.business_day_unresolved_items(v_day.store_id, v_day.business_date, v_fin, v_cash);

    SELECT COALESCE(pg_catalog.jsonb_agg(i), '[]'::jsonb) INTO v_blocking
    FROM pg_catalog.jsonb_array_elements(v_items) AS i
    WHERE i->>'severity' = 'BLOCKING';

    SELECT COALESCE(pg_catalog.jsonb_agg(i), '[]'::jsonb) INTO v_ack
    FROM pg_catalog.jsonb_array_elements(v_items) AS i
    WHERE i->>'severity' = 'ACKNOWLEDGE';

    IF pg_catalog.jsonb_array_length(v_blocking) > 0 THEN
        RAISE EXCEPTION 'Close blocked: %', (
            SELECT pg_catalog.string_agg(i->>'message', ' ')
            FROM pg_catalog.jsonb_array_elements(v_blocking) AS i
        );
    END IF;

    IF pg_catalog.jsonb_array_length(v_ack) > 0 AND NOT COALESCE(p_acknowledge_unresolved, false) THEN
        RAISE EXCEPTION 'Acknowledgement required: % unresolved financial item(s) must be explicitly acknowledged before closing: %',
            pg_catalog.jsonb_array_length(v_ack),
            (SELECT pg_catalog.string_agg(i->>'code', ', ') FROM pg_catalog.jsonb_array_elements(v_ack) AS i);
    END IF;

    PERFORM pg_catalog.set_config('app.business_day_rpc', 'true', true);
    UPDATE public.business_days
    SET status = 'CLOSED',
        closed_at = v_now,
        closed_by = v_profile.id,
        closing_notes = v_notes,
        close_acknowledgements = v_ack,
        updated_at = v_now
    WHERE id = v_day.id;
    PERFORM pg_catalog.set_config('app.business_day_rpc', 'false', true);

    PERFORM public.log_business_day_event(
        v_day.id, v_day.store_id, 'CLOSED', v_profile.id, v_notes,
        pg_catalog.jsonb_build_object(
            'business_date', v_day.business_date,
            'acknowledged_items', v_ack,
            'sales', v_fin->'sales',
            'payments', pg_catalog.jsonb_build_object(
                'cash_paise', v_fin->'payments'->'cash_paise',
                'upi_paise', v_fin->'payments'->'upi_paise',
                'card_paise', v_fin->'payments'->'card_paise',
                'total_collected_paise', v_fin->'payments'->'total_collected_paise'
            ),
            'cash_reconciliation', v_cash
        )
    );

    v_report := public.generate_business_day_z_report_internal(v_day.id, v_profile.id, 'BUSINESS_DAY_CLOSED', NULL);

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'business_day_id', v_day.id,
        'business_date', v_day.business_date,
        'status', 'CLOSED',
        'closed_at', v_now,
        'closed_by', v_profile.id,
        'closed_by_name', v_profile.full_name,
        'acknowledged_items', v_ack,
        'z_report', v_report
    );
END;
$$;

-- -----------------------------------------------------------------------------
-- 10. OWNER RPC: RECORD CASH RECONCILIATION (APPEND-ONLY REVISION)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_cash_reconciliation(
    p_business_day_id UUID,
    p_counted_cash_paise BIGINT,
    p_responsible_staff_member_id UUID DEFAULT NULL,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_store_id UUID;
    v_profile public.profiles%ROWTYPE;
    v_day public.business_days%ROWTYPE;
    v_fin JSONB;
    v_cash_sales BIGINT;
    v_expected BIGINT;
    v_difference BIGINT;
    v_status TEXT;
    v_revision INT;
    v_notes TEXT;
    v_staff RECORD;
    v_recon public.cash_reconciliations%ROWTYPE;
    v_report JSONB := NULL;
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
    IF p_business_day_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Business day ID is required.';
    END IF;

    SELECT store_id INTO v_store_id FROM public.business_days WHERE id = p_business_day_id;
    IF NOT FOUND THEN
        PERFORM public.assert_active_store_owner(public.get_user_store_id());
        RAISE EXCEPTION 'Validation error: Business day % does not exist.', p_business_day_id;
    END IF;

    v_profile := public.assert_active_store_owner(v_store_id);

    IF p_counted_cash_paise IS NULL OR p_counted_cash_paise < 0 OR p_counted_cash_paise > 100000000000 THEN
        RAISE EXCEPTION 'Validation error: Counted cash must be a non-negative integer amount in paise.';
    END IF;

    v_notes := nullif(pg_catalog.btrim(COALESCE(p_notes, '')), '');
    IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'Validation error: Notes must be 500 characters or fewer.';
    END IF;

    IF p_responsible_staff_member_id IS NOT NULL THEN
        SELECT id, store_id INTO v_staff FROM public.staff_members WHERE id = p_responsible_staff_member_id;
        IF NOT FOUND OR v_staff.store_id IS DISTINCT FROM v_store_id THEN
            RAISE EXCEPTION 'Validation error: Responsible employee does not belong to this store.';
        END IF;
    END IF;

    -- Serialize revisions and freeze the day row while computing expected cash
    SELECT * INTO v_day FROM public.business_days WHERE id = p_business_day_id FOR UPDATE;

    v_fin := public.compute_business_day_financials(v_day.store_id, v_day.business_date);
    v_cash_sales := (v_fin->'payments'->>'cash_paise')::BIGINT;
    v_expected := v_day.opening_float_paise + v_cash_sales - 0;
    v_difference := p_counted_cash_paise - v_expected;
    v_status := CASE WHEN v_difference = 0 THEN 'BALANCED' WHEN v_difference > 0 THEN 'OVER' ELSE 'SHORT' END;

    SELECT COALESCE(MAX(revision), 0) + 1 INTO v_revision
    FROM public.cash_reconciliations
    WHERE business_day_id = v_day.id;

    PERFORM pg_catalog.set_config('app.business_day_rpc', 'true', true);
    INSERT INTO public.cash_reconciliations (
        business_day_id, store_id, business_date, revision,
        opening_float_paise, cash_sales_paise, authorized_payouts_paise,
        expected_closing_cash_paise, counted_cash_paise, difference_paise, status,
        responsible_staff_member_id, notes, reconciled_by, created_at
    ) VALUES (
        v_day.id, v_day.store_id, v_day.business_date, v_revision,
        v_day.opening_float_paise, v_cash_sales, 0,
        v_expected, p_counted_cash_paise, v_difference, v_status,
        p_responsible_staff_member_id, v_notes, v_profile.id, v_now
    )
    RETURNING * INTO v_recon;
    PERFORM pg_catalog.set_config('app.business_day_rpc', 'false', true);

    PERFORM public.log_business_day_event(
        v_day.id, v_day.store_id, 'CASH_RECONCILED', v_profile.id, v_notes,
        pg_catalog.jsonb_build_object(
            'reconciliation_id', v_recon.id,
            'revision', v_revision,
            'opening_float_paise', v_day.opening_float_paise,
            'cash_sales_paise', v_cash_sales,
            'expected_closing_cash_paise', v_expected,
            'counted_cash_paise', p_counted_cash_paise,
            'difference_paise', v_difference,
            'status', v_status,
            'responsible_staff_member_id', p_responsible_staff_member_id
        )
    );

    -- A cash count recorded after close is part of the financial record: amend the Z-report
    IF v_day.status = 'CLOSED' THEN
        v_report := public.generate_business_day_z_report_internal(
            v_day.id, v_profile.id, 'CASH_RECONCILIATION_AFTER_CLOSE',
            'Cash reconciliation revision ' || v_revision || ' recorded after business day close (' || v_status || ').'
        );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'reconciliation_id', v_recon.id,
        'business_day_id', v_day.id,
        'business_date', v_day.business_date,
        'revision', v_revision,
        'opening_float_paise', v_day.opening_float_paise,
        'cash_sales_paise', v_cash_sales,
        'authorized_payouts_paise', 0,
        'expected_closing_cash_paise', v_expected,
        'counted_cash_paise', p_counted_cash_paise,
        'difference_paise', v_difference,
        'status', v_status,
        'reconciled_by', v_profile.id,
        'reconciled_by_name', v_profile.full_name,
        'created_at', v_now,
        'z_report', v_report
    );
END;
$$;

-- -----------------------------------------------------------------------------
-- 11. OWNER RPC: GENERATE / AMEND Z-REPORT (SAFE, IDEMPOTENT RETRY PATH)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.generate_business_day_z_report(
    p_business_day_id UUID,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_store_id UUID;
    v_profile public.profiles%ROWTYPE;
    v_reason TEXT;
BEGIN
    IF p_business_day_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Business day ID is required.';
    END IF;

    SELECT store_id INTO v_store_id FROM public.business_days WHERE id = p_business_day_id;
    IF NOT FOUND THEN
        PERFORM public.assert_active_store_owner(public.get_user_store_id());
        RAISE EXCEPTION 'Validation error: Business day % does not exist.', p_business_day_id;
    END IF;

    v_profile := public.assert_active_store_owner(v_store_id);

    v_reason := nullif(pg_catalog.btrim(COALESCE(p_reason, '')), '');
    IF v_reason IS NOT NULL AND pg_catalog.char_length(v_reason) > 500 THEN
        RAISE EXCEPTION 'Validation error: Reason must be 500 characters or fewer.';
    END IF;

    RETURN public.generate_business_day_z_report_internal(
        p_business_day_id, v_profile.id, 'MANUAL_REGENERATION', v_reason
    );
END;
$$;

-- -----------------------------------------------------------------------------
-- 12. DEFERRED AMENDMENT TRIGGERS (ATOMIC WITH APPROVAL / CORRECTION)
-- -----------------------------------------------------------------------------
-- DEFERRABLE INITIALLY DEFERRED constraint triggers fire at COMMIT, after the order's
-- items and payments have been inserted by the same RPC, so the amended report sees the
-- complete order. Failure aborts the whole transaction (no partial financial state).

CREATE OR REPLACE FUNCTION public.trg_amend_closed_business_day()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_store_id UUID;
    v_business_date DATE;
    v_order_id UUID;
    v_day public.business_days%ROWTYPE;
    v_delayed RECORD;
    v_actor UUID;
    v_trigger TEXT;
    v_reason TEXT;
    v_token TEXT;
    v_total BIGINT;
BEGIN
    IF TG_TABLE_NAME = 'orders' THEN
        v_order_id := NEW.id;
        v_store_id := NEW.store_id;
        v_business_date := NEW.business_date;
        v_total := NEW.total_paise;
        v_token := NEW.token_terminal || '-' || pg_catalog.lpad(NEW.token_seq::TEXT, 3, '0');
    ELSE
        v_order_id := NEW.order_id;
        SELECT store_id, business_date, total_paise,
               token_terminal || '-' || pg_catalog.lpad(token_seq::TEXT, 3, '0')
        INTO v_store_id, v_business_date, v_total, v_token
        FROM public.orders WHERE id = NEW.order_id;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
    END IF;

    SELECT * INTO v_day
    FROM public.business_days
    WHERE store_id = v_store_id AND business_date = v_business_date
    FOR UPDATE;

    IF NOT FOUND OR v_day.status IS DISTINCT FROM 'CLOSED' THEN
        RETURN NULL;
    END IF;

    v_actor := (SELECT auth.uid());

    IF TG_TABLE_NAME = 'orders' THEN
        SELECT d.id, d.reviewed_by, d.reviewed_at, d.billing_session_id
        INTO v_delayed
        FROM public.delayed_offline_orders d
        WHERE d.id = v_order_id AND d.review_status = 'APPROVED';

        IF FOUND THEN
            v_trigger := 'DELAYED_ORDER_APPROVED';
            v_actor := COALESCE(v_delayed.reviewed_by, v_actor);
            v_reason := 'Delayed offline order ' || v_token || ' (' || v_total || ' paise) approved after business day close; included in original business date ' || v_business_date || '.';
        ELSE
            v_trigger := 'LATE_ORDER';
            v_reason := 'Completed order ' || v_token || ' (' || v_total || ' paise) recorded for business date ' || v_business_date || ' after it was closed.';
        END IF;
    ELSE
        v_trigger := 'PAYMENT_CORRECTION';
        v_actor := COALESCE(NEW.corrected_by, v_actor);
        v_reason := 'Payment method for order ' || v_token || ' corrected from ' || NEW.previous_method || ' to ' || NEW.new_method || ' after business day close: ' || NEW.reason;
    END IF;

    -- Durable amendment-pending state (cleared by the generator in this same transaction)
    PERFORM pg_catalog.set_config('app.business_day_rpc', 'true', true);
    UPDATE public.business_days SET amendment_pending = true, updated_at = pg_catalog.clock_timestamp() WHERE id = v_day.id;
    PERFORM pg_catalog.set_config('app.business_day_rpc', 'false', true);

    PERFORM public.log_business_day_event(
        v_day.id, v_day.store_id, 'AMENDMENT_REQUIRED', v_actor, v_reason,
        pg_catalog.jsonb_build_object('order_id', v_order_id, 'trigger', v_trigger)
    );

    PERFORM public.generate_business_day_z_report_internal(v_day.id, v_actor, v_trigger, v_reason);

    RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_amend_closed_business_day() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_orders_amend_closed_business_day ON public.orders;
CREATE CONSTRAINT TRIGGER trg_orders_amend_closed_business_day
    AFTER INSERT ON public.orders
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_amend_closed_business_day();

DROP TRIGGER IF EXISTS trg_payment_corrections_amend_closed_business_day ON public.payment_corrections;
CREATE CONSTRAINT TRIGGER trg_payment_corrections_amend_closed_business_day
    AFTER INSERT ON public.payment_corrections
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_amend_closed_business_day();

-- -----------------------------------------------------------------------------
-- 13. OWNER READ MODELS
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_business_day_overview(
    p_store_id UUID,
    p_business_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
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
    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.now());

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
    v_items := public.business_day_unresolved_items(p_store_id, v_date, v_fin, v_cash);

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

    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', d.id,
        'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
        'total_paise', d.total_paise,
        'payments', d.payments,
        'server_received_at', d.server_received_at,
        'billing_session_id', d.billing_session_id
    ) ORDER BY d.server_received_at ASC), '[]'::jsonb)
    INTO v_pending
    FROM public.delayed_offline_orders d
    WHERE d.store_id = p_store_id
      AND d.business_date = v_date
      AND d.review_status = 'PENDING_REVIEW';

    v_live_hash := public.business_day_financial_fingerprint(v_fin, nullif(v_cash->>'reconciliation_id', '')::UUID);

    RETURN pg_catalog.jsonb_build_object(
        'server_now', pg_catalog.now(),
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

CREATE OR REPLACE FUNCTION public.list_business_days(
    p_store_id UUID,
    p_limit INT DEFAULT 60
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_limit INT;
    v_rows JSONB;
BEGIN
    v_profile := public.assert_active_store_owner(p_store_id);
    v_limit := LEAST(GREATEST(COALESCE(p_limit, 60), 1), 366);

    SELECT COALESCE(pg_catalog.jsonb_agg(row_json ORDER BY (row_json->>'business_date') DESC), '[]'::jsonb)
    INTO v_rows
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', bd.id,
            'business_date', bd.business_date,
            'status', bd.status,
            'opened_at', bd.opened_at,
            'opened_by_name', op.full_name,
            'closed_at', bd.closed_at,
            'closed_by_name', cp.full_name,
            'amendment_pending', bd.amendment_pending,
            'opening_float_paise', bd.opening_float_paise,
            'latest_report', (
                SELECT pg_catalog.jsonb_build_object(
                    'id', z.id, 'version', z.version, 'report_type', z.report_type,
                    'net_sales_paise', z.net_sales_paise, 'total_orders', z.total_orders,
                    'generated_at', z.generated_at, 'cash_reconciliation_status', z.cash_reconciliation_status
                )
                FROM public.z_reports z
                WHERE z.business_day_id = bd.id
                ORDER BY z.version DESC
                LIMIT 1
            ),
            'report_count', (SELECT COUNT(*) FROM public.z_reports z WHERE z.business_day_id = bd.id),
            'latest_cash_status', (
                SELECT r.status FROM public.cash_reconciliations r
                WHERE r.business_day_id = bd.id ORDER BY r.revision DESC LIMIT 1
            )
        ) AS row_json
        FROM public.business_days bd
        LEFT JOIN public.profiles op ON op.id = bd.opened_by
        LEFT JOIN public.profiles cp ON cp.id = bd.closed_by
        WHERE bd.store_id = p_store_id
        ORDER BY bd.business_date DESC
        LIMIT v_limit
    ) AS rows;

    RETURN v_rows;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_owner_financial_dashboard(p_store_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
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
    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.now());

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

    SELECT COUNT(*)::INT, COALESCE(SUM(total_paise), 0)::BIGINT
    INTO v_pending_count, v_pending_total
    FROM public.delayed_offline_orders
    WHERE store_id = p_store_id AND review_status = 'PENDING_REVIEW';

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'reviewed_at') DESC), '[]'::jsonb) INTO v_recent_approved
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', d.id, 'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
            'business_date', d.business_date, 'total_paise', d.total_paise,
            'reviewed_at', d.reviewed_at, 'reviewed_by_name', p.full_name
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
            'id', d.id, 'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
            'business_date', d.business_date, 'total_paise', d.total_paise,
            'reviewed_at', d.reviewed_at, 'reviewed_by_name', p.full_name,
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
        'server_now', pg_catalog.now(),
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

-- -----------------------------------------------------------------------------
-- 14. FUNCTION GRANTS & REALTIME
-- -----------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public.resolve_business_date(UUID, TIMESTAMPTZ) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.open_business_day(UUID, DATE, BIGINT, TEXT) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.close_business_day(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.record_cash_reconciliation(UUID, BIGINT, UUID, TEXT) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.generate_business_day_z_report(UUID, TEXT) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_business_day_overview(UUID, DATE) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.list_business_days(UUID, INT) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_owner_financial_dashboard(UUID) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.resolve_business_date(UUID, TIMESTAMPTZ) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.open_business_day(UUID, DATE, BIGINT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.close_business_day(UUID, TEXT, BOOLEAN) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_cash_reconciliation(UUID, BIGINT, UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.generate_business_day_z_report(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_business_day_overview(UUID, DATE) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.list_business_days(UUID, INT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_owner_financial_dashboard(UUID) TO authenticated, service_role;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'business_days'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.business_days;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'z_reports'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.z_reports;
        END IF;
    END IF;
END $$;
