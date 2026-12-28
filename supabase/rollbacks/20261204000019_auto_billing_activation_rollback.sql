-- =============================================================================
-- ROLLBACK FOR MIGRATION 19:
-- AUTOMATIC BILLING ACTIVATION & AUTHORIZED CLOSING
-- Rollback Script: 20261204000019_auto_billing_activation_rollback.sql
--
-- Scope:
--   1. Drops Migration 19 RPCs:
--      - public.close_business_day_and_stop_billing(UUID, TEXT, BOOLEAN, TEXT)
--      - public.ensure_active_billing_session_as_staff(TEXT, UUID)
--      - public.ensure_active_billing_session(UUID, UUID, UUID)
--      - public.ensure_active_billing_session_internal(UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
--   2. Restores Pre-M15/M14b definitions and grants of:
--      - public.stop_billing_session(UUID, TEXT)
--      - public.stop_billing_session_as_staff(TEXT, UUID, TEXT)
--
-- Safety & Non-Destructive Guarantees:
--   - Never drops tables, columns, or historical billing_sessions /
--     billing_session_events / orders / business_days / z_reports rows.
--   - Preserves SECURITY DEFINER, SET search_path = '', canonical lock order,
--     RLS policies, immutability triggers, and NO REFUNDS protections.
--   - Idempotent: safe to run repeatedly before re-applying Migration 19.
-- =============================================================================

DROP FUNCTION IF EXISTS public.close_business_day_and_stop_billing(UUID, TEXT, BOOLEAN, TEXT);
DROP FUNCTION IF EXISTS public.ensure_active_billing_session_as_staff(TEXT, UUID);
DROP FUNCTION IF EXISTS public.ensure_active_billing_session(UUID, UUID, UUID);
DROP FUNCTION IF EXISTS public.ensure_active_billing_session_internal(
    UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT
);

-- -----------------------------------------------------------------------------
-- RESTORE M14b stop_billing_session()
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.stop_billing_session(
    p_session_id UUID,
    p_stop_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor_id UUID;
    v_actor_profile RECORD;
    v_terminal_id UUID;
    v_session RECORD;
    v_staff_member RECORD;
    v_now TIMESTAMPTZ;
    v_reason TEXT;
    v_order_count INT;
    v_sales_total BIGINT;
BEGIN
    v_actor_id := (SELECT auth.uid());
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Stopping billing session requires an authenticated actor.';
    END IF;

    SELECT id, store_id, role, full_name, is_active
    INTO v_actor_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT v_actor_profile.is_active OR v_actor_profile.role NOT IN ('staff', 'owner') THEN
        RAISE EXCEPTION 'Unauthorized: Active staff or owner profile is required to stop billing.';
    END IF;

    IF p_session_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Session ID is required.';
    END IF;

    SELECT terminal_id INTO v_terminal_id
    FROM public.billing_sessions
    WHERE id = p_session_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_session_id;
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_terminal_id::text)
    );

    PERFORM 1
    FROM public.terminals
    WHERE id = v_terminal_id
    FOR UPDATE;

    SELECT *
    INTO v_session
    FROM public.billing_sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_session_id;
    END IF;

    IF v_session.status = 'STOPPED' THEN
        RAISE EXCEPTION 'Conflict: Billing session % is already stopped.', p_session_id;
    END IF;

    IF v_actor_profile.role = 'staff' AND v_actor_profile.store_id IS DISTINCT FROM v_session.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Staff member cannot stop billing for another store.';
    END IF;

    IF v_session.staff_member_id IS NOT NULL THEN
        SELECT full_name, cashier_code
        INTO v_staff_member
        FROM public.staff_members
        WHERE id = v_session.staff_member_id;
    END IF;

    v_now := GREATEST(pg_catalog.clock_timestamp(), v_session.started_at);
    v_reason := nullif(pg_catalog.btrim(COALESCE(p_stop_reason, '')), '');

    UPDATE public.billing_sessions
    SET status = 'STOPPED',
        stopped_at = v_now,
        stopped_by = v_actor_id,
        stop_reason = v_reason,
        updated_at = v_now
    WHERE id = p_session_id;

    SELECT COALESCE(COUNT(*), 0), COALESCE(SUM(total_paise), 0)
    INTO v_order_count, v_sales_total
    FROM public.orders
    WHERE billing_session_id = p_session_id
      AND status = 'COMPLETED';

    INSERT INTO public.billing_session_events (
        id, session_id, store_id, terminal_id, event_type, actor_id, staff_member_id, reason, metadata, created_at
    ) VALUES (
        gen_random_uuid(), p_session_id, v_session.store_id, v_session.terminal_id, 'SESSION_STOPPED',
        v_actor_id, v_session.staff_member_id, v_reason,
        pg_catalog.jsonb_build_object(
            'actor_name', v_actor_profile.full_name,
            'staff_name', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE NULL END,
            'cashier_code', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE NULL END,
            'duration_seconds', EXTRACT(EPOCH FROM (v_now - v_session.started_at))::INT,
            'order_count', v_order_count,
            'sales_total_paise', v_sales_total
        ),
        v_now
    );

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_now
    WHERE id = v_session.terminal_id
      AND store_id = v_session.store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'session_id', p_session_id,
        'store_id', v_session.store_id,
        'terminal_id', v_session.terminal_id,
        'status', 'STOPPED',
        'started_at', v_session.started_at,
        'stopped_at', v_now,
        'started_by', v_session.started_by,
        'stopped_by', v_actor_id,
        'stopped_by_name', v_actor_profile.full_name,
        'staff_member_id', v_session.staff_member_id,
        'staff_member_name', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE NULL END,
        'cashier_code', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE NULL END,
        'stop_reason', v_reason,
        'order_count', v_order_count,
        'sales_total_paise', v_sales_total,
        'last_synced_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.stop_billing_session(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stop_billing_session(UUID, TEXT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- RESTORE M14b stop_billing_session_as_staff()
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.stop_billing_session_as_staff(
    p_session_token_hash TEXT,
    p_session_id UUID,
    p_stop_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_staff_session RECORD;
    v_terminal_id UUID;
    v_session RECORD;
    v_staff_member RECORD;
    v_now TIMESTAMPTZ;
    v_reason TEXT;
    v_order_count INT;
    v_sales_total BIGINT;
BEGIN
    SELECT * INTO v_staff_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    IF p_session_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Session ID is required.';
    END IF;

    SELECT terminal_id INTO v_terminal_id
    FROM public.billing_sessions
    WHERE id = p_session_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_session_id;
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_terminal_id::text)
    );

    PERFORM 1
    FROM public.terminals
    WHERE id = v_terminal_id
    FOR UPDATE;

    SELECT * INTO v_session
    FROM public.billing_sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_session_id;
    END IF;

    IF v_session.status = 'STOPPED' THEN
        RAISE EXCEPTION 'Conflict: Billing session % is already stopped.', p_session_id;
    END IF;

    IF v_session.store_id IS DISTINCT FROM v_staff_session.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Staff member cannot stop billing for another store.';
    END IF;

    IF v_session.staff_member_id IS NOT NULL THEN
        SELECT full_name, cashier_code
        INTO v_staff_member
        FROM public.staff_members
        WHERE id = v_session.staff_member_id;
    END IF;

    v_now := GREATEST(pg_catalog.clock_timestamp(), v_session.started_at);
    v_reason := nullif(pg_catalog.btrim(COALESCE(p_stop_reason, '')), '');

    UPDATE public.billing_sessions
    SET status = 'STOPPED',
        stopped_at = v_now,
        stopped_by = NULL,
        stopped_by_staff_member_id = v_staff_session.staff_member_id,
        stop_reason = v_reason,
        updated_at = v_now
    WHERE id = p_session_id;

    SELECT COALESCE(COUNT(*), 0), COALESCE(SUM(total_paise), 0)
    INTO v_order_count, v_sales_total
    FROM public.orders
    WHERE billing_session_id = p_session_id
      AND status = 'COMPLETED';

    INSERT INTO public.billing_session_events (
        id, session_id, store_id, terminal_id, event_type, actor_id, staff_member_id, reason, metadata, created_at
    ) VALUES (
        gen_random_uuid(), p_session_id, v_session.store_id, v_session.terminal_id, 'SESSION_STOPPED',
        NULL, v_staff_session.staff_member_id, v_reason,
        pg_catalog.jsonb_build_object(
            'actor_name', v_staff_session.full_name,
            'staff_name', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE v_staff_session.full_name END,
            'cashier_code', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE v_staff_session.cashier_code END,
            'duration_seconds', EXTRACT(EPOCH FROM (v_now - v_session.started_at))::INT,
            'order_count', v_order_count,
            'sales_total_paise', v_sales_total,
            'auth_type', 'staff_pin'
        ),
        v_now
    );

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_now
    WHERE id = v_session.terminal_id
      AND store_id = v_session.store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'session_id', p_session_id,
        'store_id', v_session.store_id,
        'terminal_id', v_session.terminal_id,
        'status', 'STOPPED',
        'started_at', v_session.started_at,
        'stopped_at', v_now,
        'started_by', COALESCE(v_session.started_by, v_session.staff_member_id),
        'stopped_by', v_staff_session.staff_member_id,
        'stopped_by_name', v_staff_session.full_name,
        'staff_member_id', v_session.staff_member_id,
        'staff_member_name', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE NULL END,
        'cashier_code', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE NULL END,
        'stop_reason', v_reason,
        'order_count', v_order_count,
        'sales_total_paise', v_sales_total,
        'last_synced_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.stop_billing_session_as_staff(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stop_billing_session_as_staff(TEXT, UUID, TEXT) TO service_role;
