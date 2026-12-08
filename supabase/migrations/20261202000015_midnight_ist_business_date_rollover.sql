-- =============================================================================
-- EVERYTIME CREAMERY — REVISION 6 MIGRATION 15: MIDNIGHT IST BUSINESS-DATE ROLLOVER
-- Migration: 20261202000015_midnight_ist_business_date_rollover.sql
--
-- Scope:
--   1. Transition business-date rollover from 04:00 AM IST to 12:00 AM (Midnight)
--      Asia/Kolkata (UTC+05:30, cutoff hour = 0).
--   2. Snapshot prior public.stores.business_day_cutoff_hour values into an isolated,
--      RLS-enabled, non-API-exposed private.migration_15_store_cutoff_backups table
--      for exact lossless rollback (ON CONFLICT DO NOTHING for idempotency).
--   3. Update public.stores.business_day_cutoff_hour default and rows to 0.
--   4. Update public.resolve_business_date(p_store_id, p_at) to VOLATILE and resolve
--      strictly to the calendar date in Asia/Kolkata using clock_timestamp() when
--      p_at IS NULL.
--   5. Update public.get_terminal_billing_status() and
--      public.get_terminal_billing_status_as_staff() to resolve server_now and
--      current_business_date using clock_timestamp() and expose current_business_date.
--   6. Update lock-sensitive Migration 11 business-day functions:
--      - public.open_business_day(): acquires the store advisory lock first, then
--        captures post-lock clock_timestamp() and resolves v_current_date / v_date
--        (instead of pre-lock clock_timestamp() and transaction-start now()).
--      - public.compute_business_day_unresolved_items(): deterministic internal
--        helper accepting an already-resolved current business date so callers
--        that capture server time once (such as get_business_day_overview())
--        never re-read the clock mid-response.
--      - public.business_day_unresolved_items(): switched to VOLATILE using
--        clock_timestamp() and delegating to compute_business_day_unresolved_items()
--        so close_business_day() evaluates the post-lock IST date after acquiring
--        store advisory and business_days FOR UPDATE locks.
--   7. Update read-only Migration 11 business-day RPCs (no row/advisory locks):
--      - public.get_business_day_overview() and public.get_owner_financial_dashboard():
--        switched to VOLATILE using one captured clock_timestamp() for server_now
--        and one resolved current_business_date consistently across the entire
--        response (including unresolved_items in get_business_day_overview()).
--
-- Invariants preserved:
--   - Historical orders in public.orders are NEVER modified or deleted.
--   - Billing remains ON across midnight; billing sessions are NEVER auto-stopped.
--   - Migration 14 backup tables (private.migration_14_*) and product data untouched.
--   - NO REFUNDS, financial immutability, RLS, and least-privilege grants preserved.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. PRIVATE BACKUP TABLE & STORE CUTOFF HOUR TRANSITION (4 -> 0)
-- -----------------------------------------------------------------------------

DO $$
BEGIN
    CREATE SCHEMA IF NOT EXISTS private;
    REVOKE ALL ON SCHEMA private FROM PUBLIC;

    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON SCHEMA private FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON SCHEMA private FROM authenticated';
    END IF;

    CREATE TABLE IF NOT EXISTS private.migration_15_store_cutoff_backups (
        store_id UUID PRIMARY KEY,
        prev_business_day_cutoff_hour INT NOT NULL,
        migrated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
    );

    ALTER TABLE private.migration_15_store_cutoff_backups ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE private.migration_15_store_cutoff_backups FROM PUBLIC;

    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON TABLE private.migration_15_store_cutoff_backups FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON TABLE private.migration_15_store_cutoff_backups FROM authenticated';
    END IF;

    -- Capture original store cutoff hours once (idempotent on re-run)
    INSERT INTO private.migration_15_store_cutoff_backups (store_id, prev_business_day_cutoff_hour)
    SELECT id, business_day_cutoff_hour
    FROM public.stores
    ON CONFLICT (store_id) DO NOTHING;

    -- Set column default and existing stores to Midnight IST (0)
    ALTER TABLE public.stores
        ALTER COLUMN business_day_cutoff_hour SET DEFAULT 0;

    UPDATE public.stores
    SET business_day_cutoff_hour = 0
    WHERE business_day_cutoff_hour IS DISTINCT FROM 0;
END $$;

-- -----------------------------------------------------------------------------
-- 2. AUTHORITATIVE MIDNIGHT IST BUSINESS DATE RESOLUTION
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.resolve_business_date(
    p_store_id UUID,
    p_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS DATE
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_ts TIMESTAMPTZ;
BEGIN
    -- Authoritative midnight rollover at 12:00 AM Asia/Kolkata (UTC+05:30).
    -- Uses clock_timestamp() when p_at IS NULL so transactions waiting on locks
    -- across midnight resolve to the post-lock IST calendar date.
    v_ts := COALESCE(p_at, pg_catalog.clock_timestamp());
    RETURN (v_ts AT TIME ZONE 'Asia/Kolkata')::DATE;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.resolve_business_date(UUID, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_business_date(UUID, TIMESTAMPTZ) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. TERMINAL BILLING STATUS RPCs: EXPOSE AUTHORITATIVE MIDNIGHT IST BUSINESS DATE
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_terminal_billing_status(
    p_terminal_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor_id UUID;
    v_actor_profile RECORD;
    v_terminal RECORD;
    v_store RECORD;
    v_active_session RECORD;
    v_prev_session RECORD;
    v_active_orders INT := 0;
    v_active_sales BIGINT := 0;
    v_prev_orders INT := 0;
    v_prev_sales BIGINT := 0;
    v_cashiers JSONB := '[]'::jsonb;
    v_now TIMESTAMPTZ;
    v_current_business_date DATE;
BEGIN
    v_actor_id := (SELECT auth.uid());
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Authentication required.';
    END IF;

    SELECT id, store_id, role, full_name, cashier_code, is_active
    INTO v_actor_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT v_actor_profile.is_active OR v_actor_profile.role NOT IN ('staff', 'owner') THEN
        RAISE EXCEPTION 'Unauthorized: Active staff or owner profile required.';
    END IF;

    IF p_terminal_id IS NULL THEN
        SELECT id, store_id, terminal_number, device_name
        INTO v_terminal
        FROM public.terminals
        WHERE store_id = v_actor_profile.store_id
        ORDER BY created_at ASC
        LIMIT 1;
    ELSE
        SELECT id, store_id, terminal_number, device_name
        INTO v_terminal
        FROM public.terminals
        WHERE id = p_terminal_id;
    END IF;

    IF NOT FOUND OR v_terminal.id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Terminal not found for store.';
    END IF;

    IF v_actor_profile.role = 'staff' AND v_terminal.store_id IS DISTINCT FROM v_actor_profile.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Terminal does not belong to your assigned store.';
    END IF;

    v_now := pg_catalog.clock_timestamp();
    v_current_business_date := public.resolve_business_date(v_terminal.store_id, v_now);

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_now
    WHERE id = v_terminal.id
      AND store_id = v_terminal.store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    SELECT id, name INTO v_store FROM public.stores WHERE id = v_terminal.store_id;

    SELECT s.*, sm.full_name AS staff_name, sm.cashier_code AS code,
           COALESCE(p.full_name, sm.full_name) AS starter_name
    INTO v_active_session
    FROM public.billing_sessions s
    LEFT JOIN public.staff_members sm ON sm.id = s.staff_member_id
    LEFT JOIN public.profiles p ON p.id = s.started_by
    WHERE s.terminal_id = v_terminal.id
      AND s.status = 'ACTIVE'
    LIMIT 1;

    IF FOUND THEN
        SELECT COALESCE(COUNT(*), 0), COALESCE(SUM(total_paise), 0)
        INTO v_active_orders, v_active_sales
        FROM public.orders
        WHERE billing_session_id = v_active_session.id
          AND status = 'COMPLETED';
    END IF;

    SELECT s.*, sm.full_name AS staff_name, sm.cashier_code AS code,
           COALESCE(p1.full_name, sm.full_name) AS starter_name,
           COALESCE(p2.full_name, sm2.full_name) AS stopper_name
    INTO v_prev_session
    FROM public.billing_sessions s
    LEFT JOIN public.staff_members sm ON sm.id = s.staff_member_id
    LEFT JOIN public.profiles p1 ON p1.id = s.started_by
    LEFT JOIN public.profiles p2 ON p2.id = s.stopped_by
    LEFT JOIN public.staff_members sm2 ON sm2.id = s.stopped_by_staff_member_id
    WHERE s.terminal_id = v_terminal.id
      AND s.status = 'STOPPED'
    ORDER BY s.stopped_at DESC
    LIMIT 1;

    IF FOUND THEN
        SELECT COALESCE(COUNT(*), 0), COALESCE(SUM(total_paise), 0)
        INTO v_prev_orders, v_prev_sales
        FROM public.orders
        WHERE billing_session_id = v_prev_session.id
          AND status = 'COMPLETED';
    END IF;

    v_cashiers := public.list_store_active_cashiers(v_terminal.store_id);

    RETURN pg_catalog.jsonb_build_object(
        'server_now', v_now,
        'current_business_date', v_current_business_date,
        'store', pg_catalog.jsonb_build_object('id', v_store.id, 'name', v_store.name),
        'terminal', pg_catalog.jsonb_build_object(
            'id', v_terminal.id,
            'store_id', v_terminal.store_id,
            'terminal_number', v_terminal.terminal_number,
            'device_name', v_terminal.device_name,
            'last_synced_at', v_now
        ),
        'actor', pg_catalog.jsonb_build_object(
            'id', v_actor_profile.id,
            'full_name', v_actor_profile.full_name,
            'role', v_actor_profile.role,
            'cashier_code', v_actor_profile.cashier_code
        ),
        'active', v_active_session.id IS NOT NULL,
        'active_session', CASE
            WHEN v_active_session.id IS NOT NULL THEN pg_catalog.jsonb_build_object(
                'session_id', v_active_session.id,
                'store_id', v_active_session.store_id,
                'terminal_id', v_active_session.terminal_id,
                'staff_member_id', v_active_session.staff_member_id,
                'staff_member_name', v_active_session.staff_name,
                'cashier_code', v_active_session.code,
                'started_at', v_active_session.started_at,
                'started_by', COALESCE(v_active_session.started_by, v_active_session.staff_member_id),
                'started_by_name', v_active_session.starter_name,
                'status', 'ACTIVE',
                'order_count', v_active_orders,
                'sales_total_paise', v_active_sales
            )
            ELSE NULL
        END,
        'previous_session', CASE
            WHEN v_prev_session.id IS NOT NULL THEN pg_catalog.jsonb_build_object(
                'session_id', v_prev_session.id,
                'store_id', v_prev_session.store_id,
                'terminal_id', v_prev_session.terminal_id,
                'staff_member_id', v_prev_session.staff_member_id,
                'staff_member_name', v_prev_session.staff_name,
                'cashier_code', v_prev_session.code,
                'started_at', v_prev_session.started_at,
                'stopped_at', v_prev_session.stopped_at,
                'started_by', COALESCE(v_prev_session.started_by, v_prev_session.staff_member_id),
                'started_by_name', v_prev_session.starter_name,
                'stopped_by', COALESCE(v_prev_session.stopped_by, v_prev_session.stopped_by_staff_member_id),
                'stopped_by_name', v_prev_session.stopper_name,
                'stop_reason', v_prev_session.stop_reason,
                'status', 'STOPPED',
                'order_count', v_prev_orders,
                'sales_total_paise', v_prev_sales
            )
            ELSE NULL
        END,
        'active_cashiers', v_cashiers
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_terminal_billing_status(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_terminal_billing_status(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_terminal_billing_status_as_staff(
    p_session_token_hash TEXT,
    p_terminal_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_staff_session RECORD;
    v_terminal RECORD;
    v_store RECORD;
    v_active_session RECORD;
    v_prev_session RECORD;
    v_active_orders INT := 0;
    v_active_sales BIGINT := 0;
    v_prev_orders INT := 0;
    v_prev_sales BIGINT := 0;
    v_cashiers JSONB := '[]'::jsonb;
    v_now TIMESTAMPTZ;
    v_current_business_date DATE;
BEGIN
    SELECT * INTO v_staff_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    IF p_terminal_id IS NULL THEN
        SELECT id, store_id, terminal_number, device_name
        INTO v_terminal
        FROM public.terminals
        WHERE store_id = v_staff_session.store_id
        ORDER BY created_at ASC
        LIMIT 1;
    ELSE
        SELECT id, store_id, terminal_number, device_name
        INTO v_terminal
        FROM public.terminals
        WHERE id = p_terminal_id;
    END IF;

    IF NOT FOUND OR v_terminal.id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Terminal not found for store.';
    END IF;

    IF v_terminal.store_id IS DISTINCT FROM v_staff_session.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Terminal does not belong to your assigned store.';
    END IF;

    v_now := pg_catalog.clock_timestamp();
    v_current_business_date := public.resolve_business_date(v_terminal.store_id, v_now);

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_now
    WHERE id = v_terminal.id
      AND store_id = v_terminal.store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    SELECT id, name INTO v_store FROM public.stores WHERE id = v_terminal.store_id;

    SELECT s.*, sm.full_name AS staff_name, sm.cashier_code AS code,
           COALESCE(p.full_name, sm.full_name) AS starter_name
    INTO v_active_session
    FROM public.billing_sessions s
    LEFT JOIN public.staff_members sm ON sm.id = s.staff_member_id
    LEFT JOIN public.profiles p ON p.id = s.started_by
    WHERE s.terminal_id = v_terminal.id
      AND s.status = 'ACTIVE'
    LIMIT 1;

    IF FOUND THEN
        SELECT COALESCE(COUNT(*), 0), COALESCE(SUM(total_paise), 0)
        INTO v_active_orders, v_active_sales
        FROM public.orders
        WHERE billing_session_id = v_active_session.id
          AND status = 'COMPLETED';
    END IF;

    SELECT s.*, sm.full_name AS staff_name, sm.cashier_code AS code,
           COALESCE(p1.full_name, sm.full_name) AS starter_name,
           COALESCE(p2.full_name, sm2.full_name) AS stopper_name
    INTO v_prev_session
    FROM public.billing_sessions s
    LEFT JOIN public.staff_members sm ON sm.id = s.staff_member_id
    LEFT JOIN public.profiles p1 ON p1.id = s.started_by
    LEFT JOIN public.profiles p2 ON p2.id = s.stopped_by
    LEFT JOIN public.staff_members sm2 ON sm2.id = s.stopped_by_staff_member_id
    WHERE s.terminal_id = v_terminal.id
      AND s.status = 'STOPPED'
    ORDER BY s.stopped_at DESC
    LIMIT 1;

    IF FOUND THEN
        SELECT COALESCE(COUNT(*), 0), COALESCE(SUM(total_paise), 0)
        INTO v_prev_orders, v_prev_sales
        FROM public.orders
        WHERE billing_session_id = v_prev_session.id
          AND status = 'COMPLETED';
    END IF;

    v_cashiers := public.list_store_active_cashiers_as_staff(p_session_token_hash);

    RETURN pg_catalog.jsonb_build_object(
        'server_now', v_now,
        'current_business_date', v_current_business_date,
        'store', pg_catalog.jsonb_build_object('id', v_store.id, 'name', v_store.name),
        'terminal', pg_catalog.jsonb_build_object(
            'id', v_terminal.id,
            'store_id', v_terminal.store_id,
            'terminal_number', v_terminal.terminal_number,
            'device_name', v_terminal.device_name,
            'last_synced_at', v_now
        ),
        'actor', pg_catalog.jsonb_build_object(
            'id', v_staff_session.staff_member_id,
            'full_name', v_staff_session.full_name,
            'role', 'staff',
            'cashier_code', v_staff_session.cashier_code
        ),
        'active', v_active_session.id IS NOT NULL,
        'active_session', CASE
            WHEN v_active_session.id IS NOT NULL THEN pg_catalog.jsonb_build_object(
                'session_id', v_active_session.id,
                'store_id', v_active_session.store_id,
                'terminal_id', v_active_session.terminal_id,
                'staff_member_id', v_active_session.staff_member_id,
                'staff_member_name', v_active_session.staff_name,
                'cashier_code', v_active_session.code,
                'started_at', v_active_session.started_at,
                'started_by', COALESCE(v_active_session.started_by, v_active_session.staff_member_id),
                'started_by_name', v_active_session.starter_name,
                'status', 'ACTIVE',
                'order_count', v_active_orders,
                'sales_total_paise', v_active_sales
            )
            ELSE NULL
        END,
        'previous_session', CASE
            WHEN v_prev_session.id IS NOT NULL THEN pg_catalog.jsonb_build_object(
                'session_id', v_prev_session.id,
                'store_id', v_prev_session.store_id,
                'terminal_id', v_prev_session.terminal_id,
                'staff_member_id', v_prev_session.staff_member_id,
                'staff_member_name', v_prev_session.staff_name,
                'cashier_code', v_prev_session.code,
                'started_at', v_prev_session.started_at,
                'stopped_at', v_prev_session.stopped_at,
                'started_by', COALESCE(v_prev_session.started_by, v_prev_session.staff_member_id),
                'started_by_name', v_prev_session.starter_name,
                'stopped_by', COALESCE(v_prev_session.stopped_by, v_prev_session.stopped_by_staff_member_id),
                'stopped_by_name', v_prev_session.stopper_name,
                'stop_reason', v_prev_session.stop_reason,
                'status', 'STOPPED',
                'order_count', v_prev_orders,
                'sales_total_paise', v_prev_sales
            )
            ELSE NULL
        END,
        'active_cashiers', v_cashiers
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_terminal_billing_status_as_staff(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_terminal_billing_status_as_staff(TEXT, UUID) TO service_role;

-- -----------------------------------------------------------------------------
-- 4. BUSINESS-DAY FUNCTIONS (MIGRATION 11): POST-LOCK & LIVE CLOCK_TIMESTAMP()
-- -----------------------------------------------------------------------------

-- Deterministic internal helper evaluating unresolved items against a caller-
-- supplied resolved current business date (no extra clock_timestamp() read).
CREATE OR REPLACE FUNCTION public.compute_business_day_unresolved_items(
    p_store_id UUID,
    p_business_date DATE,
    p_financials JSONB,
    p_cash_position JSONB,
    p_current_business_date DATE
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_items JSONB := '[]'::jsonb;
    v_active INT;
    v_disc INT;
    v_tax_mismatch INT;
    v_total_mismatch INT;
    v_pending INT;
    v_pending_total BIGINT;
    v_cash_status TEXT;
BEGIN
    IF p_current_business_date IS NULL THEN
        RAISE EXCEPTION 'Validation error: Current business date is required to evaluate unresolved business-day items.';
    END IF;

    v_active := COALESCE((p_financials->>'active_billing_sessions')::INT, 0);
    v_disc := COALESCE((p_financials->'payments'->>'discrepancy_count')::INT, 0);
    v_tax_mismatch := COALESCE((p_financials->'integrity'->>'tax_split_mismatch_count')::INT, 0);
    v_total_mismatch := COALESCE((p_financials->'integrity'->>'order_total_mismatch_count')::INT, 0);
    v_pending := COALESCE((p_financials->'delayed'->>'pending_count')::INT, 0);
    v_pending_total := COALESCE((p_financials->'delayed'->>'pending_total_paise')::BIGINT, 0);
    v_cash_status := COALESCE(p_cash_position->>'status', 'NOT_RECONCILED');

    -- Active billing can still create orders for the current business date
    IF v_active > 0 AND p_business_date >= p_current_business_date THEN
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

REVOKE EXECUTE ON FUNCTION public.compute_business_day_unresolved_items(UUID, DATE, JSONB, JSONB, DATE) FROM PUBLIC, anon, authenticated;

-- Internal helper called by close_business_day() AFTER acquiring store advisory
-- and business_days FOR UPDATE locks. Uses VOLATILE + clock_timestamp() so lock
-- waits across IST midnight evaluate against the new IST calendar date rather
-- than stale transaction-start now().
CREATE OR REPLACE FUNCTION public.business_day_unresolved_items(
    p_store_id UUID,
    p_business_date DATE,
    p_financials JSONB,
    p_cash_position JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_current_date DATE;
BEGIN
    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.clock_timestamp());
    RETURN public.compute_business_day_unresolved_items(
        p_store_id,
        p_business_date,
        p_financials,
        p_cash_position,
        v_current_date
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.business_day_unresolved_items(UUID, DATE, JSONB, JSONB) FROM PUBLIC, anon, authenticated;

-- Owner RPC: acquires store advisory lock BEFORE capturing post-lock clock_timestamp()
-- and resolving v_current_date / v_date, preventing stale pre-midnight dates when
-- waiting on a concurrent close_business_day() / open_business_day() across IST midnight.
CREATE OR REPLACE FUNCTION public.open_business_day(
    p_store_id UUID,
    p_business_date DATE DEFAULT NULL,
    p_opening_float_paise BIGINT DEFAULT 0,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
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
    v_now TIMESTAMPTZ;
BEGIN
    v_profile := public.assert_active_store_owner(p_store_id);

    IF p_opening_float_paise IS NULL OR p_opening_float_paise < 0 OR p_opening_float_paise > 100000000000 THEN
        RAISE EXCEPTION 'Validation error: Opening cash float must be a non-negative integer amount in paise.';
    END IF;

    v_notes := nullif(pg_catalog.btrim(COALESCE(p_notes, '')), '');
    IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'Validation error: Notes must be 500 characters or fewer.';
    END IF;

    -- Serialize all open/close operations for this store BEFORE resolving current IST date
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('business_day_store_' || p_store_id::TEXT));

    v_now := pg_catalog.clock_timestamp();
    v_current_date := public.resolve_business_date(p_store_id, v_now);
    v_date := COALESCE(p_business_date, v_current_date);

    IF v_date > v_current_date THEN
        RAISE EXCEPTION 'Validation error: Cannot open a future business date (%). The current business date is %.', v_date, v_current_date;
    END IF;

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

REVOKE EXECUTE ON FUNCTION public.open_business_day(UUID, DATE, BIGINT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.open_business_day(UUID, DATE, BIGINT, TEXT) TO authenticated, service_role;

-- Read-only Owner RPC (no row/advisory locks): VOLATILE + clock_timestamp() for
-- consistent server_now, current_business_date, and unresolved_items evaluation.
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

-- Read-only Owner RPC (no row/advisory locks): VOLATILE + clock_timestamp() for
-- consistent server_now and current_business_date across multi-statement transactions.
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
