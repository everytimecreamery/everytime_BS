-- =============================================================================
-- EVERYTIME CREAMERY — REVISION 6 PRE-MIGRATION 15: BILLING LOCK-ORDER FIX
-- Migration: 20261202000014_pre_m15_billing_lock_order_fix.sql
--
-- Scope:
--   1. Establish a single strict total lock-acquisition order (DAG) across ALL
--      billing session, checkout, and delayed-review RPCs to eliminate lock-order
--      inversion deadlocks under concurrency:
--
--        Level 1: pg_advisory_xact_lock('pos_checkout_order_' || order_id)
--        Level 2: Row lock on public.orders / public.delayed_offline_orders (same order_id)
--        Level 3: pg_advisory_xact_lock('billing_session_terminal_' || terminal_id)
--        Level 4: Row lock on public.terminals (terminal_id) FOR UPDATE
--        Level 5: Row lock on public.billing_sessions FOR UPDATE
--
--      Previously:
--        - start_billing_session() acquired Level 3 -> Level 4 -> Level 5
--        - start_billing_session_as_staff() acquired Level 4 -> Level 3 -> Level 5
--        - stop_billing_session[_as_staff]() acquired Level 5 -> Level 3
--        - complete_pos_checkout[_as_staff]() acquired Level 1 -> Level 2 -> Level 4 -> Level 3 -> Level 5
--        - review_delayed_offline_order() acquired Level 1 -> Level 2 -> Level 4 (skipped Level 3)
--
--   2. Use post-lock pg_catalog.clock_timestamp() for all authoritative write
--      timestamps after acquiring locks so transactions that wait on lock contention
--      never stamp stale transaction-start timestamps.
--
-- Invariants preserved:
--   - Zero schema/table drops; zero changes to Migration 14 backup tables or catalog data.
--   - All RLS policies, triggers, financial immutability, NO REFUNDS protections,
--     and least-privilege function grants remain intact.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. start_billing_session() — Level 3 -> Level 4 -> Level 5 + post-lock clock_timestamp()
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.start_billing_session(
    p_store_id UUID,
    p_terminal_id UUID,
    p_staff_member_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor_id UUID;
    v_actor_profile RECORD;
    v_terminal RECORD;
    v_staff_member RECORD;
    v_existing_session RECORD;
    v_new_session_id UUID;
    v_now TIMESTAMPTZ;
BEGIN
    v_actor_id := (SELECT auth.uid());
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Starting billing session requires an authenticated actor.';
    END IF;

    SELECT id, store_id, role, full_name, is_active
    INTO v_actor_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT v_actor_profile.is_active OR v_actor_profile.role NOT IN ('staff', 'owner') THEN
        RAISE EXCEPTION 'Unauthorized: Active staff or owner profile is required to start billing.';
    END IF;

    IF p_store_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Store ID is required.';
    END IF;

    IF p_terminal_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Terminal ID is required.';
    END IF;

    IF v_actor_profile.role = 'staff' AND v_actor_profile.store_id IS DISTINCT FROM p_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Staff member cannot start billing for another store.';
    END IF;

    -- Level 3: Terminal advisory lock FIRST
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || p_terminal_id::text)
    );

    -- Level 4: Terminal row lock
    SELECT id, store_id, terminal_number, device_name
    INTO v_terminal
    FROM public.terminals
    WHERE id = p_terminal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Terminal % does not exist.', p_terminal_id;
    END IF;

    IF v_terminal.store_id IS DISTINCT FROM p_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Terminal does not belong to specified store.';
    END IF;

    -- Level 5: Active billing_sessions row lock
    SELECT id, started_at, started_by, staff_member_id
    INTO v_existing_session
    FROM public.billing_sessions
    WHERE terminal_id = p_terminal_id
      AND status = 'ACTIVE'
    FOR UPDATE;

    IF FOUND THEN
        RAISE EXCEPTION 'Conflict: Terminal already has an active billing session (session_id: %).', v_existing_session.id;
    END IF;

    IF p_staff_member_id IS NOT NULL THEN
        SELECT id, store_id, full_name, cashier_code, is_active
        INTO v_staff_member
        FROM public.staff_members
        WHERE id = p_staff_member_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Staff member % does not exist.', p_staff_member_id;
        END IF;

        IF NOT v_staff_member.is_active THEN
            RAISE EXCEPTION 'Validation error: Selected staff member is inactive.';
        END IF;

        IF v_staff_member.store_id IS DISTINCT FROM p_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Selected staff member does not belong to this store.';
        END IF;
    END IF;

    -- Post-lock authoritative write timestamp
    v_now := pg_catalog.clock_timestamp();
    v_new_session_id := gen_random_uuid();

    INSERT INTO public.billing_sessions (
        id, store_id, terminal_id, staff_member_id, started_at, stopped_at,
        started_by, stopped_by, status, stop_reason, created_at, updated_at
    ) VALUES (
        v_new_session_id, p_store_id, p_terminal_id, p_staff_member_id, v_now, NULL,
        v_actor_id, NULL, 'ACTIVE', NULL, v_now, v_now
    );

    INSERT INTO public.billing_session_events (
        id, session_id, store_id, terminal_id, event_type, actor_id, staff_member_id, reason, metadata, created_at
    ) VALUES (
        gen_random_uuid(), v_new_session_id, p_store_id, p_terminal_id, 'SESSION_STARTED',
        v_actor_id, p_staff_member_id, NULL,
        pg_catalog.jsonb_build_object(
            'actor_name', v_actor_profile.full_name,
            'staff_name', CASE WHEN p_staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE NULL END,
            'cashier_code', CASE WHEN p_staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE NULL END,
            'terminal_number', v_terminal.terminal_number
        ),
        v_now
    );

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_now
    WHERE id = p_terminal_id
      AND store_id = p_store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'session_id', v_new_session_id,
        'store_id', p_store_id,
        'terminal_id', p_terminal_id,
        'status', 'ACTIVE',
        'started_at', v_now,
        'started_by', v_actor_id,
        'started_by_name', v_actor_profile.full_name,
        'staff_member_id', p_staff_member_id,
        'staff_member_name', CASE WHEN p_staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE NULL END,
        'cashier_code', CASE WHEN p_staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE NULL END,
        'order_count', 0,
        'sales_total_paise', 0,
        'last_synced_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.start_billing_session(UUID, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_billing_session(UUID, UUID, UUID) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. start_billing_session_as_staff() — Level 3 -> Level 4 -> Level 5 + post-lock clock_timestamp()
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.start_billing_session_as_staff(
    p_session_token_hash TEXT,
    p_terminal_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_session RECORD;
    v_resolved_terminal_id UUID;
    v_terminal RECORD;
    v_existing_session RECORD;
    v_new_session_id UUID;
    v_now TIMESTAMPTZ;
BEGIN
    SELECT * INTO v_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    -- Non-locking lookup of terminal ID first so Level 3 advisory lock is ALWAYS acquired before Level 4 row lock
    IF p_terminal_id IS NULL THEN
        SELECT id INTO v_resolved_terminal_id
        FROM public.terminals
        WHERE store_id = v_session.store_id
        ORDER BY created_at ASC
        LIMIT 1;

        IF NOT FOUND OR v_resolved_terminal_id IS NULL THEN
            RAISE EXCEPTION 'Validation error: No terminal registered for store %.', v_session.store_id;
        END IF;
    ELSE
        v_resolved_terminal_id := p_terminal_id;
    END IF;

    -- Level 3: Terminal advisory lock FIRST
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_resolved_terminal_id::text)
    );

    -- Level 4: Terminal row lock
    SELECT id, store_id, terminal_number, device_name
    INTO v_terminal
    FROM public.terminals
    WHERE id = v_resolved_terminal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Terminal % does not exist.', v_resolved_terminal_id;
    END IF;

    IF v_terminal.store_id IS DISTINCT FROM v_session.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Terminal does not belong to assigned store.';
    END IF;

    -- Level 5: Active billing_sessions row lock
    SELECT id INTO v_existing_session
    FROM public.billing_sessions
    WHERE terminal_id = v_terminal.id
      AND status = 'ACTIVE'
    FOR UPDATE;

    IF FOUND THEN
        RAISE EXCEPTION 'Conflict: Terminal already has an active billing session (session_id: %).', v_existing_session.id;
    END IF;

    -- Post-lock authoritative write timestamp
    v_now := pg_catalog.clock_timestamp();
    v_new_session_id := gen_random_uuid();

    INSERT INTO public.billing_sessions (
        id, store_id, terminal_id, staff_member_id, started_at, stopped_at,
        started_by, stopped_by, stopped_by_staff_member_id, status, stop_reason, created_at, updated_at
    ) VALUES (
        v_new_session_id, v_session.store_id, v_terminal.id, v_session.staff_member_id, v_now, NULL,
        NULL, NULL, NULL, 'ACTIVE', NULL, v_now, v_now
    );

    INSERT INTO public.billing_session_events (
        id, session_id, store_id, terminal_id, event_type, actor_id, staff_member_id, reason, metadata, created_at
    ) VALUES (
        gen_random_uuid(), v_new_session_id, v_session.store_id, v_terminal.id, 'SESSION_STARTED',
        NULL, v_session.staff_member_id, NULL,
        pg_catalog.jsonb_build_object(
            'actor_name', v_session.full_name,
            'staff_name', v_session.full_name,
            'cashier_code', v_session.cashier_code,
            'terminal_number', v_terminal.terminal_number,
            'auth_type', 'staff_pin'
        ),
        v_now
    );

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_now
    WHERE id = v_terminal.id
      AND store_id = v_session.store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'session_id', v_new_session_id,
        'store_id', v_session.store_id,
        'terminal_id', v_terminal.id,
        'status', 'ACTIVE',
        'started_at', v_now,
        'started_by', v_session.staff_member_id,
        'started_by_name', v_session.full_name,
        'staff_member_id', v_session.staff_member_id,
        'staff_member_name', v_session.full_name,
        'cashier_code', v_session.cashier_code,
        'order_count', 0,
        'sales_total_paise', 0,
        'last_synced_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.start_billing_session_as_staff(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_billing_session_as_staff(TEXT, UUID) TO service_role;

-- -----------------------------------------------------------------------------
-- 3. stop_billing_session() — Level 3 -> Level 4 -> Level 5 + post-lock clock_timestamp()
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

    -- Non-locking lookup of terminal_id first to preserve canonical lock order
    SELECT terminal_id INTO v_terminal_id
    FROM public.billing_sessions
    WHERE id = p_session_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_session_id;
    END IF;

    -- Level 3: Terminal advisory lock FIRST
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_terminal_id::text)
    );

    -- Level 4: Terminal row lock
    PERFORM 1
    FROM public.terminals
    WHERE id = v_terminal_id
    FOR UPDATE;

    -- Level 5: Billing session row lock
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

    -- Post-lock authoritative write timestamp (never earlier than started_at)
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
-- 4. stop_billing_session_as_staff() — Level 3 -> Level 4 -> Level 5 + post-lock clock_timestamp()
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

    -- Non-locking lookup of terminal_id first to preserve canonical lock order
    SELECT terminal_id INTO v_terminal_id
    FROM public.billing_sessions
    WHERE id = p_session_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_session_id;
    END IF;

    -- Level 3: Terminal advisory lock FIRST
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_terminal_id::text)
    );

    -- Level 4: Terminal row lock
    PERFORM 1
    FROM public.terminals
    WHERE id = v_terminal_id
    FOR UPDATE;

    -- Level 5: Billing session row lock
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

    -- Post-lock authoritative write timestamp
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

-- -----------------------------------------------------------------------------
-- 5. review_delayed_offline_order() — Level 1 -> Level 2 -> Level 3 -> Level 4 + clock_timestamp()
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.review_delayed_offline_order(
    p_delayed_order_id UUID,
    p_decision TEXT,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT;
    v_actor_id UUID;
    v_owner_profile RECORD;
    v_delayed public.delayed_offline_orders%ROWTYPE;
    v_existing_order public.orders%ROWTYPE;
    v_terminal RECORD;
    v_session RECORD;
    v_decision TEXT;
    v_reason TEXT;
    v_now TIMESTAMPTZ;
    v_token_seq INT;
    v_item JSONB;
    v_pay JSONB;
    v_calc_subtotal BIGINT := 0;
    v_calc_discount BIGINT := 0;
    v_calc_discounted_sub BIGINT := 0;
    v_calc_tax BIGINT := 0;
    v_calc_cgst BIGINT := 0;
    v_calc_sgst BIGINT := 0;
    v_calc_total BIGINT := 0;
    v_calc_payment_sum BIGINT := 0;
    v_basis_points BIGINT := 0;
BEGIN
    v_jwt_role := (SELECT auth.role());
    v_actor_id := (SELECT auth.uid());

    IF v_actor_id IS NULL OR v_jwt_role IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: Delayed offline order review requires an authenticated owner session.';
    END IF;

    SELECT id, store_id, role, full_name, is_active
    INTO v_owner_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT v_owner_profile.is_active OR v_owner_profile.role IS DISTINCT FROM 'owner' THEN
        RAISE EXCEPTION 'Unauthorized: Only an active owner may approve or reject delayed offline orders.';
    END IF;

    IF v_owner_profile.store_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Owner profile is not assigned to a store.';
    END IF;

    IF p_delayed_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Delayed order ID is required.';
    END IF;

    v_decision := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_decision, '')));
    IF v_decision NOT IN ('APPROVE', 'APPROVED', 'REJECT', 'REJECTED') THEN
        RAISE EXCEPTION 'Validation error: Decision must be APPROVED or REJECTED.';
    END IF;
    v_decision := CASE WHEN v_decision IN ('APPROVE', 'APPROVED') THEN 'APPROVED' ELSE 'REJECTED' END;

    v_reason := nullif(pg_catalog.btrim(COALESCE(p_reason, '')), '');
    IF v_decision = 'REJECTED' AND v_reason IS NULL THEN
        RAISE EXCEPTION 'Validation error: A rejection reason is mandatory when rejecting a delayed offline order.';
    END IF;

    -- Level 1: Order advisory lock
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_delayed_order_id::text));

    -- Level 2: Delayed order row lock
    SELECT * INTO v_delayed
    FROM public.delayed_offline_orders
    WHERE id = p_delayed_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Delayed offline order % does not exist.', p_delayed_order_id;
    END IF;

    IF v_owner_profile.store_id IS DISTINCT FROM v_delayed.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Owner cannot approve or reject a delayed offline order for another store.';
    END IF;

    IF v_delayed.review_status = 'APPROVED' THEN
        IF v_decision = 'APPROVED' THEN
            SELECT * INTO v_existing_order
            FROM public.orders
            WHERE id = v_delayed.id;

            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'delayed_order_id', v_delayed.id,
                'order_id', v_delayed.approved_order_id,
                'billing_session_id', v_delayed.billing_session_id,
                'terminal_id', v_delayed.terminal_id,
                'store_id', v_delayed.store_id,
                'review_status', 'APPROVED',
                'reviewed_by', v_delayed.reviewed_by,
                'reviewed_at', v_delayed.reviewed_at,
                'token_terminal', COALESCE(v_existing_order.token_terminal, v_delayed.token_terminal),
                'token_seq', COALESCE(v_existing_order.token_seq, v_delayed.token_seq),
                'total_paise', v_delayed.total_paise,
                'idempotent', true
            );
        END IF;

        RAISE EXCEPTION 'Conflict: Delayed offline order % has already been APPROVED and cannot be rejected.', p_delayed_order_id;
    END IF;

    IF v_delayed.review_status = 'REJECTED' THEN
        IF v_decision = 'REJECTED' THEN
            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'delayed_order_id', v_delayed.id,
                'billing_session_id', v_delayed.billing_session_id,
                'terminal_id', v_delayed.terminal_id,
                'store_id', v_delayed.store_id,
                'review_status', 'REJECTED',
                'reviewed_by', v_delayed.reviewed_by,
                'reviewed_at', v_delayed.reviewed_at,
                'rejection_reason', v_delayed.rejection_reason,
                'total_paise', v_delayed.total_paise,
                'idempotent', true
            );
        END IF;

        RAISE EXCEPTION 'Conflict: Delayed offline order % has already been REJECTED and cannot be approved.', p_delayed_order_id;
    END IF;

    -- Level 3: Terminal advisory lock BEFORE Level 4 terminal row lock
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_delayed.terminal_id::text)
    );

    -- Level 4: Terminal row lock
    SELECT id, store_id INTO v_terminal
    FROM public.terminals
    WHERE id = v_delayed.terminal_id
    FOR UPDATE;

    IF NOT FOUND OR v_terminal.store_id IS DISTINCT FROM v_delayed.store_id THEN
        RAISE EXCEPTION 'Validation error: Original terminal % does not match store %.', v_delayed.terminal_id, v_delayed.store_id;
    END IF;

    SELECT id, store_id, terminal_id, status INTO v_session
    FROM public.billing_sessions
    WHERE id = v_delayed.billing_session_id;

    IF NOT FOUND
       OR v_session.store_id IS DISTINCT FROM v_delayed.store_id
       OR v_session.terminal_id IS DISTINCT FROM v_delayed.terminal_id THEN
        RAISE EXCEPTION 'Validation error: Original billing session % does not match store or terminal.', v_delayed.billing_session_id;
    END IF;

    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(v_delayed.items)
    LOOP
        IF ((v_item->>'unit_price_paise')::BIGINT + (v_item->>'addon_price_paise')::BIGINT) * ((v_item->>'quantity')::INT)
           IS DISTINCT FROM (v_item->>'total_price_paise')::BIGINT THEN
            RAISE EXCEPTION 'Financial integrity error: Delayed order line item total does not match unit price * quantity.';
        END IF;
        v_calc_subtotal := v_calc_subtotal + (v_item->>'total_price_paise')::BIGINT;
    END LOOP;

    v_basis_points := pg_catalog.floor(COALESCE(v_delayed.discount_percent, 0) * 100.0 + 0.5)::BIGINT;
    IF v_basis_points > 0 THEN
        v_calc_discount := LEAST(
            v_calc_subtotal,
            GREATEST(0, (v_calc_subtotal * v_basis_points + 5000) / 10000)
        );
    ELSE
        v_calc_discount := 0;
    END IF;

    v_calc_discounted_sub := GREATEST(0, v_calc_subtotal - v_calc_discount);
    v_calc_tax := (v_calc_discounted_sub * 500 + 5000) / 10000;
    v_calc_cgst := (v_calc_tax + 1) / 2;
    v_calc_sgst := v_calc_tax - v_calc_cgst;
    v_calc_total := v_calc_discounted_sub + v_calc_tax;

    FOR v_pay IN SELECT * FROM pg_catalog.jsonb_array_elements(v_delayed.payments)
    LOOP
        v_calc_payment_sum := v_calc_payment_sum + (v_pay->>'amount_paise')::BIGINT;
    END LOOP;

    IF v_calc_subtotal IS DISTINCT FROM v_delayed.subtotal_paise
       OR v_calc_discount IS DISTINCT FROM v_delayed.discount_paise
       OR v_calc_tax IS DISTINCT FROM v_delayed.tax_paise
       OR v_calc_cgst IS DISTINCT FROM v_delayed.cgst_paise
       OR v_calc_sgst IS DISTINCT FROM v_delayed.sgst_paise
       OR v_calc_total IS DISTINCT FROM v_delayed.total_paise
       OR v_calc_payment_sum IS DISTINCT FROM v_delayed.total_paise THEN
        RAISE EXCEPTION 'Financial integrity error: Delayed order financial totals failed authoritative server recalculation.';
    END IF;

    -- Post-lock authoritative write timestamp
    v_now := pg_catalog.clock_timestamp();

    IF v_decision = 'REJECTED' THEN
        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'true', true);

        UPDATE public.delayed_offline_orders
        SET review_status = 'REJECTED',
            reviewed_by = v_actor_id,
            reviewed_at = v_now,
            rejection_reason = v_reason,
            updated_at = v_now
        WHERE id = v_delayed.id;

        INSERT INTO public.delayed_offline_order_events (
            id, delayed_order_id, store_id, terminal_id, billing_session_id,
            event_type, actor_id, actor_role, reason, metadata, created_at
        ) VALUES (
            gen_random_uuid(), v_delayed.id, v_delayed.store_id, v_delayed.terminal_id, v_delayed.billing_session_id,
            'REJECTED', v_actor_id, 'owner', v_reason,
            pg_catalog.jsonb_build_object(
                'reviewer_name', v_owner_profile.full_name,
                'total_paise', v_delayed.total_paise,
                'client_completed_at', v_delayed.client_completed_at,
                'client_timestamp_untrusted', true
            ),
            v_now
        );

        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'false', true);

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'delayed_order_id', v_delayed.id,
            'billing_session_id', v_delayed.billing_session_id,
            'terminal_id', v_delayed.terminal_id,
            'store_id', v_delayed.store_id,
            'review_status', 'REJECTED',
            'reviewed_by', v_actor_id,
            'reviewed_by_name', v_owner_profile.full_name,
            'reviewed_at', v_now,
            'rejection_reason', v_reason,
            'total_paise', v_delayed.total_paise,
            'idempotent', false
        );
    END IF;

    IF EXISTS (SELECT 1 FROM public.orders WHERE id = v_delayed.id) THEN
        RAISE EXCEPTION 'Conflict: Finalized order % already exists in public.orders.', v_delayed.id;
    END IF;

    IF v_delayed.token_seq IS NOT NULL AND v_delayed.token_seq > 0 THEN
        IF EXISTS (
            SELECT 1 FROM public.orders
            WHERE terminal_id = v_delayed.terminal_id
              AND business_date = v_delayed.business_date
              AND token_seq = v_delayed.token_seq
        ) THEN
            SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
            FROM public.orders
            WHERE terminal_id = v_delayed.terminal_id
              AND business_date = v_delayed.business_date;
        ELSE
            v_token_seq := v_delayed.token_seq;
        END IF;
    ELSE
        SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
        FROM public.orders
        WHERE terminal_id = v_delayed.terminal_id
          AND business_date = v_delayed.business_date;
    END IF;

    PERFORM pg_catalog.set_config('app.checkout_rpc', 'true', true);
    PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'true', true);

    INSERT INTO public.orders (
        id, store_id, terminal_id, cashier_id, billing_session_id, staff_member_id,
        token_terminal, token_seq, status, subtotal_paise, discount_paise,
        discount_type, discount_reason, discount_approved_by,
        tax_paise, cgst_paise, sgst_paise, total_paise,
        client_completed_at, server_received_at, business_date
    ) VALUES (
        v_delayed.id, v_delayed.store_id, v_delayed.terminal_id, v_delayed.cashier_id,
        v_delayed.billing_session_id, v_delayed.staff_member_id,
        v_delayed.token_terminal, v_token_seq, 'COMPLETED', v_delayed.subtotal_paise,
        v_delayed.discount_paise, v_delayed.discount_type, v_delayed.discount_reason,
        CASE WHEN v_delayed.discount_paise > 0 THEN v_actor_id ELSE NULL END,
        v_delayed.tax_paise, v_delayed.cgst_paise, v_delayed.sgst_paise, v_delayed.total_paise,
        v_delayed.client_completed_at, v_delayed.server_received_at, v_delayed.business_date
    );

    INSERT INTO public.order_items (
        id, order_id, menu_item_id, product_name, variant_label, addon_label,
        quantity, unit_price_paise, addon_price_paise, total_price_paise
    )
    SELECT
        gen_random_uuid(), v_delayed.id, ri->>'menu_item_id', ri->>'product_name',
        nullif(ri->>'variant_label', ''), nullif(ri->>'addon_label', ''),
        (ri->>'quantity')::INT, (ri->>'unit_price_paise')::BIGINT,
        (ri->>'addon_price_paise')::BIGINT, (ri->>'total_price_paise')::BIGINT
    FROM pg_catalog.jsonb_array_elements(v_delayed.items) AS ri;

    FOR v_pay IN SELECT * FROM pg_catalog.jsonb_array_elements(v_delayed.payments)
    LOOP
        INSERT INTO public.payments (
            id, order_id, method, amount_paise, upi_utr, created_at
        ) VALUES (
            gen_random_uuid(), v_delayed.id, v_pay->>'method',
            (v_pay->>'amount_paise')::BIGINT,
            nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), ''),
            v_delayed.client_completed_at
        );
    END LOOP;

    UPDATE public.delayed_offline_orders
    SET review_status = 'APPROVED',
        reviewed_by = v_actor_id,
        reviewed_at = v_now,
        approved_order_id = v_delayed.id,
        token_seq = v_token_seq,
        updated_at = v_now
    WHERE id = v_delayed.id;

    INSERT INTO public.delayed_offline_order_events (
        id, delayed_order_id, store_id, terminal_id, billing_session_id,
        event_type, actor_id, actor_role, reason, metadata, created_at
    ) VALUES (
        gen_random_uuid(), v_delayed.id, v_delayed.store_id, v_delayed.terminal_id, v_delayed.billing_session_id,
        'APPROVED', v_actor_id, 'owner', v_reason,
        pg_catalog.jsonb_build_object(
            'reviewer_name', v_owner_profile.full_name,
            'approved_order_id', v_delayed.id,
            'token_terminal', v_delayed.token_terminal,
            'token_seq', v_token_seq,
            'total_paise', v_delayed.total_paise,
            'client_completed_at', v_delayed.client_completed_at,
            'client_timestamp_untrusted', true
        ),
        v_now
    );

    PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'false', true);
    PERFORM pg_catalog.set_config('app.checkout_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'delayed_order_id', v_delayed.id,
        'order_id', v_delayed.id,
        'billing_session_id', v_delayed.billing_session_id,
        'terminal_id', v_delayed.terminal_id,
        'store_id', v_delayed.store_id,
        'review_status', 'APPROVED',
        'reviewed_by', v_actor_id,
        'reviewed_by_name', v_owner_profile.full_name,
        'reviewed_at', v_now,
        'token_terminal', v_delayed.token_terminal,
        'token_seq', v_token_seq,
        'total_paise', v_delayed.total_paise,
        'idempotent', false
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.review_delayed_offline_order(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_delayed_offline_order(UUID, TEXT, TEXT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. complete_pos_checkout() — Level 1 -> Level 2 -> Level 3 -> Level 4 -> Level 5 + clock_timestamp()
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.complete_pos_checkout(
    p_order_id UUID,
    p_terminal_id UUID DEFAULT NULL,
    p_token_terminal TEXT DEFAULT 'T1',
    p_token_seq INT DEFAULT NULL,
    p_items JSONB DEFAULT '[]'::jsonb,
    p_discount_percent NUMERIC DEFAULT 0,
    p_discount_type TEXT DEFAULT NULL,
    p_discount_reason TEXT DEFAULT NULL,
    p_payments JSONB DEFAULT '[]'::jsonb,
    p_client_completed_at TIMESTAMPTZ DEFAULT NULL,
    p_business_date DATE DEFAULT NULL,
    p_cashier_id UUID DEFAULT NULL,
    p_expected_subtotal_paise BIGINT DEFAULT NULL,
    p_expected_total_paise BIGINT DEFAULT NULL,
    p_staff_member_id UUID DEFAULT NULL,
    p_billing_session_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT;
    v_actor_id UUID;
    v_profile RECORD;
    v_store_id UUID;
    v_resolved_terminal_id UUID;
    v_terminal RECORD;
    v_billing_session RECORD;
    v_active_terminal_session RECORD;
    v_resolved_staff_member_id UUID;
    v_staff_member RECORD;
    v_existing_order public.orders%ROWTYPE;
    v_existing_delayed public.delayed_offline_orders%ROWTYPE;
    v_token_terminal TEXT;
    v_token_seq INT;
    v_completed_at TIMESTAMPTZ;
    v_business_date DATE;
    v_discount_percent NUMERIC;
    v_discount_basis_points BIGINT := 0;
    v_discount_type TEXT;

    v_item JSONB;
    v_menu_item_id TEXT;
    v_variant_id TEXT;
    v_addon_id TEXT;
    v_qty_raw TEXT;
    v_quantity INT;
    v_expected_unit_raw TEXT;
    v_expected_unit_price BIGINT;

    v_db_item public.menu_items%ROWTYPE;
    v_cat_active BOOLEAN;
    v_cat_archived BOOLEAN;
    v_db_variant public.menu_variants%ROWTYPE;
    v_db_addon public.menu_addons%ROWTYPE;
    v_has_active_variants BOOLEAN;

    v_unit_price_paise BIGINT;
    v_addon_price_paise BIGINT;
    v_effective_unit_paise BIGINT;
    v_variant_label TEXT;
    v_addon_label TEXT;
    v_line_total_paise BIGINT;

    v_resolved_items JSONB := '[]'::jsonb;
    v_normalized_payments JSONB := '[]'::jsonb;
    v_subtotal_paise BIGINT := 0;
    v_discount_paise BIGINT := 0;
    v_discounted_subtotal BIGINT := 0;
    v_tax_paise BIGINT := 0;
    v_cgst_paise BIGINT := 0;
    v_sgst_paise BIGINT := 0;
    v_total_paise BIGINT := 0;

    v_pay JSONB;
    v_pay_method TEXT;
    v_pay_amount_raw TEXT;
    v_pay_amount BIGINT;
    v_pay_utr TEXT;
    v_payment_sum BIGINT := 0;
    v_server_now TIMESTAMPTZ;
BEGIN
    v_jwt_role := (SELECT auth.role());
    v_actor_id := (SELECT auth.uid());

    IF v_actor_id IS NULL OR v_jwt_role IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: POS checkout requires a valid authenticated cashier session.';
    END IF;

    IF p_cashier_id IS NOT NULL AND p_cashier_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'Unauthorized: Cashier impersonation denied.';
    END IF;

    SELECT id, store_id, role, full_name, is_active
    INTO v_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT v_profile.is_active OR v_profile.role NOT IN ('staff', 'owner') THEN
        RAISE EXCEPTION 'Unauthorized: Active staff or owner profile is required for POS checkout.';
    END IF;

    IF v_profile.store_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Cashier profile is not assigned to a store.';
    END IF;

    v_store_id := v_profile.store_id;

    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Order ID is required.';
    END IF;

    IF p_client_completed_at IS NOT NULL AND p_client_completed_at > (pg_catalog.clock_timestamp() + INTERVAL '15 minutes') THEN
        RAISE EXCEPTION 'Validation error: Client completion timestamp cannot be in the future.';
    END IF;

    v_discount_percent := COALESCE(p_discount_percent, 0);
    IF v_discount_percent = 'NaN'::numeric OR NOT (v_discount_percent >= 0 AND v_discount_percent < 100) THEN
        RAISE EXCEPTION 'Validation error: Discount percentage must be >= 0 and less than 100 (100%% complimentary orders are not supported).';
    END IF;

    v_discount_basis_points := pg_catalog.floor(v_discount_percent * 100.0 + 0.5)::BIGINT;
    v_discount_type := CASE
        WHEN v_discount_basis_points > 0 THEN COALESCE(nullif(pg_catalog.btrim(p_discount_type), ''), 'PERCENTAGE')
        ELSE NULL
    END;

    IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Validation error: Checkout requires at least one order item.';
    END IF;
    IF pg_catalog.jsonb_array_length(p_items) > 200 THEN
        RAISE EXCEPTION 'Validation error: Order cannot exceed 200 line items.';
    END IF;

    IF p_payments IS NULL OR pg_catalog.jsonb_typeof(p_payments) <> 'array' OR pg_catalog.jsonb_array_length(p_payments) = 0 THEN
        RAISE EXCEPTION 'Payment validation failed: At least one payment tender is required.';
    END IF;
    IF pg_catalog.jsonb_array_length(p_payments) > 20 THEN
        RAISE EXCEPTION 'Payment validation failed: Too many split payment tenders.';
    END IF;

    FOR v_pay IN SELECT * FROM pg_catalog.jsonb_array_elements(p_payments)
    LOOP
        IF pg_catalog.jsonb_typeof(v_pay) <> 'object' THEN
            RAISE EXCEPTION 'Payment validation failed: Each payment tender must be a JSON object.';
        END IF;

        v_pay_method := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_pay->>'method', '')));
        IF v_pay_method NOT IN ('cash', 'upi', 'card') THEN
            RAISE EXCEPTION 'Payment validation failed: Invalid payment method "%".', v_pay->>'method';
        END IF;

        v_pay_amount_raw := pg_catalog.btrim(COALESCE(v_pay->>'amount_paise', ''));
        IF v_pay_amount_raw !~ '^[0-9]+$' OR pg_catalog.char_length(v_pay_amount_raw) > 12 THEN
            RAISE EXCEPTION 'Payment validation failed: Payment amount must be a valid positive integer in paise.';
        END IF;

        v_pay_amount := v_pay_amount_raw::BIGINT;
        IF v_pay_amount <= 0 THEN
            RAISE EXCEPTION 'Payment validation failed: Payment amount must be greater than zero.';
        END IF;

        v_pay_utr := nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), '');
        v_payment_sum := v_payment_sum + v_pay_amount;

        v_normalized_payments := v_normalized_payments || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object('method', v_pay_method, 'amount_paise', v_pay_amount, 'upi_utr', v_pay_utr)
        );
    END LOOP;

    -- Level 1: Order advisory lock
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_order_id::text));

    -- Level 2: Existing order / delayed order check
    SELECT * INTO v_existing_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing_order.store_id IS DISTINCT FROM v_store_id
           OR (v_existing_order.cashier_id IS DISTINCT FROM v_actor_id AND v_profile.role IS DISTINCT FROM 'owner') THEN
            RAISE EXCEPTION 'Unauthorized: Order ID % belongs to another store or cashier.', p_order_id;
        END IF;

        IF v_existing_order.status = 'COMPLETED' THEN
            IF p_expected_subtotal_paise IS NOT NULL AND p_expected_subtotal_paise IS DISTINCT FROM v_existing_order.subtotal_paise THEN
                RAISE EXCEPTION 'Total manipulation rejected: Existing completed order subtotal does not match submitted payload.';
            END IF;
            IF p_expected_total_paise IS NOT NULL AND p_expected_total_paise IS DISTINCT FROM v_existing_order.total_paise THEN
                RAISE EXCEPTION 'Total manipulation rejected: Existing completed order total does not match submitted payload.';
            END IF;
            IF v_payment_sum IS DISTINCT FROM v_existing_order.total_paise THEN
                RAISE EXCEPTION 'Total manipulation rejected: Existing completed order total does not match submitted payload.';
            END IF;
            IF p_billing_session_id IS NOT NULL AND p_billing_session_id IS DISTINCT FROM v_existing_order.billing_session_id THEN
                RAISE EXCEPTION 'Billing session attribution mismatch: Existing completed order belongs to billing session %, not %.',
                    v_existing_order.billing_session_id, p_billing_session_id;
            END IF;

            PERFORM pg_catalog.pg_advisory_xact_lock(
                pg_catalog.hashtext('billing_session_terminal_' || v_existing_order.terminal_id::text)
            );
            v_server_now := pg_catalog.clock_timestamp();
            PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
            UPDATE public.terminals
            SET last_synced_at = v_server_now
            WHERE id = v_existing_order.terminal_id
              AND store_id = v_store_id;
            PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

            RETURN pg_catalog.jsonb_build_object(
                'order_id', v_existing_order.id,
                'cashier_id', v_existing_order.cashier_id,
                'staff_member_id', v_existing_order.staff_member_id,
                'store_id', v_existing_order.store_id,
                'terminal_id', v_existing_order.terminal_id,
                'billing_session_id', v_existing_order.billing_session_id,
                'token_terminal', v_existing_order.token_terminal,
                'token_seq', v_existing_order.token_seq,
                'business_date', v_existing_order.business_date,
                'status', v_existing_order.status,
                'subtotal_paise', v_existing_order.subtotal_paise,
                'discount_paise', v_existing_order.discount_paise,
                'tax_paise', v_existing_order.tax_paise,
                'cgst_paise', v_existing_order.cgst_paise,
                'sgst_paise', v_existing_order.sgst_paise,
                'total_paise', v_existing_order.total_paise,
                'last_synced_at', v_server_now,
                'idempotent', true
            );
        END IF;

        RAISE EXCEPTION 'Financial audit violation: Order ID % already exists with status %.', p_order_id, v_existing_order.status;
    END IF;

    SELECT * INTO v_existing_delayed
    FROM public.delayed_offline_orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing_delayed.store_id IS DISTINCT FROM v_store_id
           OR (v_existing_delayed.cashier_id IS DISTINCT FROM v_actor_id AND v_profile.role IS DISTINCT FROM 'owner') THEN
            RAISE EXCEPTION 'Unauthorized: Delayed order ID % belongs to another store or cashier.', p_order_id;
        END IF;

        IF p_expected_subtotal_paise IS NOT NULL AND p_expected_subtotal_paise IS DISTINCT FROM v_existing_delayed.subtotal_paise THEN
            RAISE EXCEPTION 'Total manipulation rejected: Existing delayed order subtotal does not match submitted payload.';
        END IF;
        IF p_expected_total_paise IS NOT NULL AND p_expected_total_paise IS DISTINCT FROM v_existing_delayed.total_paise THEN
            RAISE EXCEPTION 'Total manipulation rejected: Existing delayed order total does not match submitted payload.';
        END IF;
        IF v_payment_sum IS DISTINCT FROM v_existing_delayed.total_paise THEN
            RAISE EXCEPTION 'Total manipulation rejected: Existing delayed order total does not match submitted payload.';
        END IF;
        IF p_billing_session_id IS NOT NULL AND p_billing_session_id IS DISTINCT FROM v_existing_delayed.billing_session_id THEN
            RAISE EXCEPTION 'Billing session attribution mismatch: Existing delayed order belongs to billing session %, not %.',
                v_existing_delayed.billing_session_id, p_billing_session_id;
        END IF;

        IF v_existing_delayed.review_status = 'REJECTED' THEN
            RETURN pg_catalog.jsonb_build_object(
                'order_id', v_existing_delayed.id,
                'cashier_id', v_existing_delayed.cashier_id,
                'staff_member_id', v_existing_delayed.staff_member_id,
                'store_id', v_existing_delayed.store_id,
                'terminal_id', v_existing_delayed.terminal_id,
                'billing_session_id', v_existing_delayed.billing_session_id,
                'token_terminal', v_existing_delayed.token_terminal,
                'token_seq', v_existing_delayed.token_seq,
                'business_date', v_existing_delayed.business_date,
                'status', 'REJECTED',
                'review_status', 'REJECTED',
                'delayed_review', true,
                'rejection_reason', v_existing_delayed.rejection_reason,
                'reviewed_at', v_existing_delayed.reviewed_at,
                'subtotal_paise', v_existing_delayed.subtotal_paise,
                'discount_paise', v_existing_delayed.discount_paise,
                'tax_paise', v_existing_delayed.tax_paise,
                'cgst_paise', v_existing_delayed.cgst_paise,
                'sgst_paise', v_existing_delayed.sgst_paise,
                'total_paise', v_existing_delayed.total_paise,
                'idempotent', true
            );
        END IF;

        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtext('billing_session_terminal_' || v_existing_delayed.terminal_id::text)
        );
        v_server_now := pg_catalog.clock_timestamp();
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
        UPDATE public.terminals
        SET last_synced_at = v_server_now
        WHERE id = v_existing_delayed.terminal_id
          AND store_id = v_store_id;
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

        RETURN pg_catalog.jsonb_build_object(
            'order_id', v_existing_delayed.id,
            'cashier_id', v_existing_delayed.cashier_id,
            'staff_member_id', v_existing_delayed.staff_member_id,
            'store_id', v_existing_delayed.store_id,
            'terminal_id', v_existing_delayed.terminal_id,
            'billing_session_id', v_existing_delayed.billing_session_id,
            'token_terminal', v_existing_delayed.token_terminal,
            'token_seq', v_existing_delayed.token_seq,
            'business_date', v_existing_delayed.business_date,
            'status', 'PENDING_OWNER_REVIEW',
            'review_status', v_existing_delayed.review_status,
            'delayed_review', true,
            'client_timestamp_untrusted', true,
            'server_received_at', v_existing_delayed.server_received_at,
            'subtotal_paise', v_existing_delayed.subtotal_paise,
            'discount_paise', v_existing_delayed.discount_paise,
            'tax_paise', v_existing_delayed.tax_paise,
            'cgst_paise', v_existing_delayed.cgst_paise,
            'sgst_paise', v_existing_delayed.sgst_paise,
            'total_paise', v_existing_delayed.total_paise,
            'last_synced_at', v_server_now,
            'idempotent', true
        );
    END IF;

    -- Non-locking lookup of terminal ID first so Level 3 precedes Level 4
    IF p_terminal_id IS NULL THEN
        SELECT id INTO v_resolved_terminal_id
        FROM public.terminals
        WHERE store_id = v_store_id
        ORDER BY created_at ASC
        LIMIT 1;

        IF NOT FOUND OR v_resolved_terminal_id IS NULL THEN
            RAISE EXCEPTION 'Validation error: No terminal registered for store %.', v_store_id;
        END IF;
    ELSE
        v_resolved_terminal_id := p_terminal_id;
    END IF;

    -- Level 3: Terminal advisory lock BEFORE Level 4 terminal row lock
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_resolved_terminal_id::text)
    );

    -- Level 4: Terminal row lock
    SELECT id, store_id INTO v_terminal
    FROM public.terminals
    WHERE id = v_resolved_terminal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Terminal % does not exist.', v_resolved_terminal_id;
    END IF;

    IF v_terminal.store_id IS DISTINCT FROM v_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Terminal % does not belong to cashier''s assigned store.', v_resolved_terminal_id;
    END IF;

    IF p_billing_session_id IS NULL THEN
        SELECT id INTO v_active_terminal_session
        FROM public.billing_sessions
        WHERE terminal_id = v_terminal.id
          AND status = 'ACTIVE'
        LIMIT 1;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Billing session inactive: Billing is currently STOPPED for terminal %. Staff must start a manual billing session before processing orders.',
                v_terminal.id;
        END IF;

        RAISE EXCEPTION 'Billing session attribution required: p_billing_session_id is missing. Orders cannot be automatically attributed to whichever session is currently active.';
    END IF;

    -- Level 5: Billing session row lock
    SELECT id, store_id, terminal_id, staff_member_id, status, started_at, stopped_at
    INTO v_billing_session
    FROM public.billing_sessions
    WHERE id = p_billing_session_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_billing_session_id;
    END IF;
    IF v_billing_session.store_id IS DISTINCT FROM v_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Billing session % does not belong to store %.', p_billing_session_id, v_store_id;
    END IF;
    IF v_billing_session.terminal_id IS DISTINCT FROM v_terminal.id THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not belong to terminal %.', p_billing_session_id, v_terminal.id;
    END IF;

    IF v_billing_session.status = 'ACTIVE' THEN
        SELECT id INTO v_active_terminal_session
        FROM public.billing_sessions
        WHERE terminal_id = v_terminal.id
          AND status = 'ACTIVE'
        LIMIT 1;

        IF NOT FOUND OR v_active_terminal_session.id IS DISTINCT FROM v_billing_session.id THEN
            RAISE EXCEPTION 'Billing session inactive: Billing session % is not currently active for terminal %.',
                v_billing_session.id, v_terminal.id;
        END IF;
    ELSIF v_billing_session.status <> 'STOPPED' THEN
        RAISE EXCEPTION 'Validation error: Billing session % has invalid status %.',
            v_billing_session.id, v_billing_session.status;
    END IF;

    v_resolved_staff_member_id := COALESCE(p_staff_member_id, v_billing_session.staff_member_id);

    IF v_resolved_staff_member_id IS NOT NULL THEN
        SELECT id, store_id, full_name, cashier_code, is_active
        INTO v_staff_member
        FROM public.staff_members
        WHERE id = v_resolved_staff_member_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Selected staff member % does not exist.', v_resolved_staff_member_id;
        END IF;
        IF NOT v_staff_member.is_active THEN
            RAISE EXCEPTION 'Validation error: Selected staff member is inactive and cannot process orders.';
        END IF;
        IF v_staff_member.store_id IS DISTINCT FROM v_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Selected staff member does not belong to this store.';
        END IF;
    END IF;

    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
    LOOP
        IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'Validation error: Each item must be a JSON object.';
        END IF;

        v_menu_item_id := nullif(pg_catalog.btrim(COALESCE(v_item->>'menu_item_id', '')), '');
        v_variant_id := nullif(pg_catalog.btrim(COALESCE(v_item->>'variant_id', '')), '');
        v_addon_id := nullif(pg_catalog.btrim(COALESCE(v_item->>'addon_id', '')), '');
        v_qty_raw := pg_catalog.btrim(COALESCE(v_item->>'quantity', ''));

        IF v_menu_item_id IS NULL THEN
            RAISE EXCEPTION 'Validation error: Each item must include menu_item_id.';
        END IF;
        IF v_qty_raw !~ '^[0-9]+$' OR pg_catalog.char_length(v_qty_raw) > 6 THEN
            RAISE EXCEPTION 'Validation error: Item quantity must be a positive integer within allowed bounds.';
        END IF;
        v_quantity := v_qty_raw::INT;
        IF v_quantity <= 0 OR v_quantity > 10000 THEN
            RAISE EXCEPTION 'Validation error: Item quantity must be between 1 and 10000.';
        END IF;

        v_expected_unit_raw := nullif(pg_catalog.btrim(COALESCE(v_item->>'expected_unit_price_paise', '')), '');
        IF v_expected_unit_raw IS NOT NULL THEN
            IF v_expected_unit_raw !~ '^-?[0-9]+$' OR pg_catalog.char_length(v_expected_unit_raw) > 12 THEN
                RAISE EXCEPTION 'Validation error: Invalid expected unit price format.';
            END IF;
            v_expected_unit_price := v_expected_unit_raw::BIGINT;
        ELSE
            v_expected_unit_price := NULL;
        END IF;

        SELECT * INTO v_db_item FROM public.menu_items WHERE id = v_menu_item_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Menu item "%" does not exist.', v_menu_item_id;
        END IF;
        IF v_db_item.is_archived THEN
            RAISE EXCEPTION 'Validation error: Menu item "%" is archived and cannot be sold.', v_db_item.name;
        END IF;
        IF NOT v_db_item.is_available THEN
            RAISE EXCEPTION 'Validation error: Menu item "%" is currently unavailable.', v_db_item.name;
        END IF;

        SELECT is_active, is_archived INTO v_cat_active, v_cat_archived
        FROM public.categories WHERE id = v_db_item.category_id;
        IF NOT FOUND OR v_cat_archived OR NOT v_cat_active THEN
            RAISE EXCEPTION 'Validation error: Category "%" for item "%" is inactive or archived.', v_db_item.category_id, v_db_item.name;
        END IF;

        IF v_db_item.category_id = 'gelato' THEN
            IF v_variant_id IS NOT NULL AND v_variant_id NOT IN ('85ml', 'cup-85ml') THEN
                RAISE EXCEPTION 'Validation error: Invalid variant "%" for single-scoop gelato "%".', v_variant_id, v_db_item.name;
            END IF;
            v_unit_price_paise := v_db_item.base_price_paise;
            v_variant_label := CASE WHEN v_variant_id IS NOT NULL THEN '85ml' ELSE NULL END;
        ELSIF v_variant_id IS NOT NULL THEN
            SELECT * INTO v_db_variant
            FROM public.menu_variants
            WHERE menu_item_id = v_db_item.id
              AND is_archived = false
              AND (id = v_variant_id OR label = v_variant_id)
            ORDER BY (id = v_variant_id) DESC
            LIMIT 1;

            IF NOT FOUND THEN
                SELECT * INTO v_db_variant FROM public.menu_variants WHERE id = v_variant_id;
                IF FOUND THEN
                    IF v_db_variant.menu_item_id IS DISTINCT FROM v_db_item.id THEN
                        RAISE EXCEPTION 'Validation error: Variant "%" belongs to a different menu item.', v_variant_id;
                    END IF;
                    IF v_db_variant.is_archived THEN
                        RAISE EXCEPTION 'Validation error: Variant "%" is archived.', v_db_variant.label;
                    END IF;
                END IF;
                RAISE EXCEPTION 'Validation error: Variant "%" not found or archived for item "%".', v_variant_id, v_db_item.name;
            END IF;

            v_unit_price_paise := v_db_variant.price_paise;
            v_variant_label := v_db_variant.label;
        ELSE
            SELECT EXISTS (
                SELECT 1 FROM public.menu_variants WHERE menu_item_id = v_db_item.id AND is_archived = false
            ) INTO v_has_active_variants;
            IF v_has_active_variants THEN
                RAISE EXCEPTION 'Validation error: Variant selection is required for "%".', v_db_item.name;
            END IF;
            v_unit_price_paise := v_db_item.base_price_paise;
            v_variant_label := NULL;
        END IF;

        IF v_unit_price_paise IS NULL OR v_unit_price_paise <= 0 THEN
            RAISE EXCEPTION 'Validation error: Invalid catalog price for item "%".', v_db_item.name;
        END IF;

        IF v_addon_id IS NULL OR v_addon_id = 'scoop-none' THEN
            v_addon_price_paise := 0;
            v_addon_label := NULL;
        ELSE
            SELECT * INTO v_db_addon FROM public.menu_addons WHERE id = v_addon_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Validation error: Add-on "%" is invalid or does not exist.', v_addon_id;
            END IF;
            IF v_db_addon.is_archived THEN
                RAISE EXCEPTION 'Validation error: Add-on "%" is archived.', v_db_addon.label;
            END IF;
            IF NOT v_db_addon.is_available THEN
                RAISE EXCEPTION 'Validation error: Add-on "%" is currently unavailable.', v_db_addon.label;
            END IF;
            IF v_db_addon.category_id IS NOT NULL AND v_db_addon.category_id IS DISTINCT FROM v_db_item.category_id THEN
                RAISE EXCEPTION 'Validation error: Add-on "%" is not valid for item category "%".', v_db_addon.label, v_db_item.category_id;
            END IF;
            IF v_db_addon.price_paise < 0 THEN
                RAISE EXCEPTION 'Validation error: Invalid catalog price for add-on "%".', v_db_addon.label;
            END IF;
            v_addon_price_paise := v_db_addon.price_paise;
            v_addon_label := CASE WHEN v_db_addon.price_paise = 0 THEN NULL ELSE v_db_addon.label END;
        END IF;

        v_effective_unit_paise := v_unit_price_paise + v_addon_price_paise;
        IF v_expected_unit_price IS NOT NULL AND v_expected_unit_price IS DISTINCT FROM v_effective_unit_paise THEN
            RAISE EXCEPTION 'Price manipulation rejected: Client price % paise does not match catalog price % paise for "%".',
                v_expected_unit_price, v_effective_unit_paise, v_db_item.name;
        END IF;

        v_line_total_paise := v_effective_unit_paise * v_quantity;
        v_subtotal_paise := v_subtotal_paise + v_line_total_paise;

        v_resolved_items := v_resolved_items || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
                'menu_item_id', v_db_item.id,
                'product_name', v_db_item.name,
                'variant_label', v_variant_label,
                'addon_label', v_addon_label,
                'quantity', v_quantity,
                'unit_price_paise', v_unit_price_paise,
                'addon_price_paise', v_addon_price_paise,
                'total_price_paise', v_line_total_paise
            )
        );
    END LOOP;

    IF v_discount_basis_points > 0 THEN
        v_discount_paise := LEAST(v_subtotal_paise, GREATEST(0, (v_subtotal_paise * v_discount_basis_points + 5000) / 10000));
    ELSE
        v_discount_paise := 0;
    END IF;

    v_discounted_subtotal := GREATEST(0, v_subtotal_paise - v_discount_paise);
    v_tax_paise := (v_discounted_subtotal * 500 + 5000) / 10000;
    v_cgst_paise := (v_tax_paise + 1) / 2;
    v_sgst_paise := v_tax_paise - v_cgst_paise;
    v_total_paise := v_discounted_subtotal + v_tax_paise;

    IF v_total_paise <= 0 THEN
        RAISE EXCEPTION 'Validation error: Authoritative order total must be greater than zero (complimentary orders are not supported).';
    END IF;
    IF p_expected_subtotal_paise IS NOT NULL AND p_expected_subtotal_paise IS DISTINCT FROM v_subtotal_paise THEN
        RAISE EXCEPTION 'Total manipulation rejected: Client subtotal % paise does not match server subtotal % paise.',
            p_expected_subtotal_paise, v_subtotal_paise;
    END IF;
    IF p_expected_total_paise IS NOT NULL AND p_expected_total_paise IS DISTINCT FROM v_total_paise THEN
        RAISE EXCEPTION 'Total manipulation rejected: Client total % paise does not match server total % paise.',
            p_expected_total_paise, v_total_paise;
    END IF;
    IF v_payment_sum IS DISTINCT FROM v_total_paise THEN
        RAISE EXCEPTION 'Payment validation failed: Tendered payment total % paise does not match authoritative order total % paise.',
            v_payment_sum, v_total_paise;
    END IF;

    -- Post-lock authoritative write timestamp
    v_server_now := pg_catalog.clock_timestamp();
    v_completed_at := COALESCE(p_client_completed_at, v_server_now);
    v_business_date := public.resolve_business_date(v_store_id, v_completed_at);
    v_token_terminal := COALESCE(nullif(pg_catalog.btrim(p_token_terminal), ''), 'T1');

    IF v_billing_session.status = 'STOPPED' THEN
        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'true', true);

        INSERT INTO public.delayed_offline_orders (
            id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id,
            token_terminal, token_seq, subtotal_paise, discount_paise, discount_percent,
            discount_type, discount_reason, tax_paise, cgst_paise, sgst_paise, total_paise,
            items, payments, client_completed_at, client_timestamp_untrusted, business_date,
            server_received_at, review_status, created_at, updated_at
        ) VALUES (
            p_order_id, v_store_id, v_terminal.id, v_billing_session.id, v_actor_id, v_resolved_staff_member_id,
            v_token_terminal, CASE WHEN p_token_seq IS NOT NULL AND p_token_seq > 0 THEN p_token_seq ELSE NULL END,
            v_subtotal_paise, v_discount_paise, v_discount_percent, v_discount_type,
            nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''),
            v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
            v_resolved_items, v_normalized_payments, v_completed_at, true, v_business_date,
            v_server_now, 'PENDING_REVIEW', v_server_now, v_server_now
        );

        INSERT INTO public.delayed_offline_order_events (
            id, delayed_order_id, store_id, terminal_id, billing_session_id, event_type,
            actor_id, actor_role, reason, metadata, created_at
        ) VALUES (
            gen_random_uuid(), p_order_id, v_store_id, v_terminal.id, v_billing_session.id,
            'QUEUED_FOR_REVIEW', v_actor_id, v_profile.role,
            'Original billing session was already STOPPED when offline order synchronized.',
            pg_catalog.jsonb_build_object(
                'client_completed_at', v_completed_at,
                'client_timestamp_untrusted', true,
                'session_started_at', v_billing_session.started_at,
                'session_stopped_at', v_billing_session.stopped_at,
                'total_paise', v_total_paise
            ),
            v_server_now
        );

        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'false', true);

        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
        UPDATE public.terminals SET last_synced_at = v_server_now WHERE id = v_terminal.id AND store_id = v_store_id;
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

        RETURN pg_catalog.jsonb_build_object(
            'order_id', p_order_id,
            'cashier_id', v_actor_id,
            'staff_member_id', v_resolved_staff_member_id,
            'store_id', v_store_id,
            'terminal_id', v_terminal.id,
            'billing_session_id', v_billing_session.id,
            'token_terminal', v_token_terminal,
            'token_seq', CASE WHEN p_token_seq IS NOT NULL AND p_token_seq > 0 THEN p_token_seq ELSE NULL END,
            'business_date', v_business_date,
            'status', 'PENDING_OWNER_REVIEW',
            'review_status', 'PENDING_REVIEW',
            'delayed_review', true,
            'client_timestamp_untrusted', true,
            'server_received_at', v_server_now,
            'subtotal_paise', v_subtotal_paise,
            'discount_paise', v_discount_paise,
            'tax_paise', v_tax_paise,
            'cgst_paise', v_cgst_paise,
            'sgst_paise', v_sgst_paise,
            'total_paise', v_total_paise,
            'last_synced_at', v_server_now,
            'idempotent', false
        );
    END IF;

    IF p_token_seq IS NOT NULL AND p_token_seq > 0 THEN
        IF EXISTS (
            SELECT 1 FROM public.orders
            WHERE terminal_id = v_terminal.id AND business_date = v_business_date AND token_seq = p_token_seq
        ) THEN
            SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
            FROM public.orders WHERE terminal_id = v_terminal.id AND business_date = v_business_date;
        ELSE
            v_token_seq := p_token_seq;
        END IF;
    ELSE
        SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
        FROM public.orders WHERE terminal_id = v_terminal.id AND business_date = v_business_date;
    END IF;

    PERFORM pg_catalog.set_config('app.checkout_rpc', 'true', true);

    INSERT INTO public.orders (
        id, store_id, terminal_id, cashier_id, billing_session_id, staff_member_id,
        token_terminal, token_seq, status, subtotal_paise, discount_paise,
        discount_type, discount_reason, discount_approved_by,
        tax_paise, cgst_paise, sgst_paise, total_paise,
        client_completed_at, server_received_at, business_date
    ) VALUES (
        p_order_id, v_store_id, v_terminal.id, v_actor_id, v_billing_session.id, v_resolved_staff_member_id,
        v_token_terminal, v_token_seq, 'COMPLETED', v_subtotal_paise, v_discount_paise,
        v_discount_type, nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''), NULL,
        v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
        v_completed_at, v_server_now, v_business_date
    );

    INSERT INTO public.order_items (
        id, order_id, menu_item_id, product_name, variant_label, addon_label,
        quantity, unit_price_paise, addon_price_paise, total_price_paise
    )
    SELECT
        gen_random_uuid(), p_order_id, ri->>'menu_item_id', ri->>'product_name',
        nullif(ri->>'variant_label', ''), nullif(ri->>'addon_label', ''),
        (ri->>'quantity')::INT, (ri->>'unit_price_paise')::BIGINT,
        (ri->>'addon_price_paise')::BIGINT, (ri->>'total_price_paise')::BIGINT
    FROM pg_catalog.jsonb_array_elements(v_resolved_items) AS ri;

    FOR v_pay IN SELECT * FROM pg_catalog.jsonb_array_elements(v_normalized_payments)
    LOOP
        INSERT INTO public.payments (id, order_id, method, amount_paise, upi_utr, created_at)
        VALUES (
            gen_random_uuid(), p_order_id, v_pay->>'method', (v_pay->>'amount_paise')::BIGINT,
            nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), ''), v_completed_at
        );
    END LOOP;

    PERFORM pg_catalog.set_config('app.checkout_rpc', 'false', true);

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals SET last_synced_at = v_server_now WHERE id = v_terminal.id AND store_id = v_store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'order_id', p_order_id,
        'cashier_id', v_actor_id,
        'staff_member_id', v_resolved_staff_member_id,
        'store_id', v_store_id,
        'terminal_id', v_terminal.id,
        'billing_session_id', v_billing_session.id,
        'token_terminal', v_token_terminal,
        'token_seq', v_token_seq,
        'business_date', v_business_date,
        'status', 'COMPLETED',
        'subtotal_paise', v_subtotal_paise,
        'discount_paise', v_discount_paise,
        'tax_paise', v_tax_paise,
        'cgst_paise', v_cgst_paise,
        'sgst_paise', v_sgst_paise,
        'total_paise', v_total_paise,
        'last_synced_at', v_server_now,
        'idempotent', false
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.complete_pos_checkout(
    UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, UUID, BIGINT, BIGINT, UUID, UUID
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_pos_checkout(
    UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, UUID, BIGINT, BIGINT, UUID, UUID
) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 7. complete_pos_checkout_as_staff() — Level 1 -> Level 2 -> Level 3 -> Level 4 -> Level 5 + clock_timestamp()
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.complete_pos_checkout_as_staff(
    p_session_token_hash TEXT,
    p_order_id UUID,
    p_terminal_id UUID DEFAULT NULL,
    p_token_terminal TEXT DEFAULT 'T1',
    p_token_seq INT DEFAULT NULL,
    p_items JSONB DEFAULT '[]'::jsonb,
    p_discount_percent NUMERIC DEFAULT 0,
    p_discount_type TEXT DEFAULT NULL,
    p_discount_reason TEXT DEFAULT NULL,
    p_payments JSONB DEFAULT '[]'::jsonb,
    p_client_completed_at TIMESTAMPTZ DEFAULT NULL,
    p_business_date DATE DEFAULT NULL,
    p_expected_subtotal_paise BIGINT DEFAULT NULL,
    p_expected_total_paise BIGINT DEFAULT NULL,
    p_staff_member_id UUID DEFAULT NULL,
    p_billing_session_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_staff_session RECORD;
    v_store_id UUID;
    v_resolved_terminal_id UUID;
    v_terminal RECORD;
    v_billing_session RECORD;
    v_active_terminal_session RECORD;
    v_resolved_staff_member_id UUID;
    v_staff_member RECORD;
    v_existing_order public.orders%ROWTYPE;
    v_existing_delayed public.delayed_offline_orders%ROWTYPE;
    v_token_terminal TEXT;
    v_token_seq INT;
    v_completed_at TIMESTAMPTZ;
    v_business_date DATE;
    v_discount_percent NUMERIC;
    v_discount_basis_points BIGINT := 0;
    v_discount_type TEXT;

    v_item JSONB;
    v_menu_item_id TEXT;
    v_variant_id TEXT;
    v_addon_id TEXT;
    v_qty_raw TEXT;
    v_quantity INT;
    v_expected_unit_raw TEXT;
    v_expected_unit_price BIGINT;

    v_db_item public.menu_items%ROWTYPE;
    v_cat_active BOOLEAN;
    v_cat_archived BOOLEAN;
    v_db_variant public.menu_variants%ROWTYPE;
    v_db_addon public.menu_addons%ROWTYPE;
    v_has_active_variants BOOLEAN;

    v_unit_price_paise BIGINT;
    v_addon_price_paise BIGINT;
    v_effective_unit_paise BIGINT;
    v_variant_label TEXT;
    v_addon_label TEXT;
    v_line_total_paise BIGINT;

    v_resolved_items JSONB := '[]'::jsonb;
    v_normalized_payments JSONB := '[]'::jsonb;
    v_subtotal_paise BIGINT := 0;
    v_discount_paise BIGINT := 0;
    v_discounted_subtotal BIGINT := 0;
    v_tax_paise BIGINT := 0;
    v_cgst_paise BIGINT := 0;
    v_sgst_paise BIGINT := 0;
    v_total_paise BIGINT := 0;

    v_pay JSONB;
    v_pay_method TEXT;
    v_pay_amount_raw TEXT;
    v_pay_amount BIGINT;
    v_pay_utr TEXT;
    v_payment_sum BIGINT := 0;
    v_server_now TIMESTAMPTZ;
BEGIN
    SELECT * INTO v_staff_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    v_store_id := v_staff_session.store_id;

    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Order ID is required.';
    END IF;

    IF p_client_completed_at IS NOT NULL AND p_client_completed_at > (pg_catalog.clock_timestamp() + INTERVAL '15 minutes') THEN
        RAISE EXCEPTION 'Validation error: Client completion timestamp cannot be in the future.';
    END IF;

    v_discount_percent := COALESCE(p_discount_percent, 0);
    IF v_discount_percent = 'NaN'::numeric OR NOT (v_discount_percent >= 0 AND v_discount_percent < 100) THEN
        RAISE EXCEPTION 'Validation error: Discount percentage must be >= 0 and less than 100 (100%% complimentary orders are not supported).';
    END IF;

    v_discount_basis_points := pg_catalog.floor(v_discount_percent * 100.0 + 0.5)::BIGINT;
    v_discount_type := CASE
        WHEN v_discount_basis_points > 0 THEN COALESCE(nullif(pg_catalog.btrim(p_discount_type), ''), 'PERCENTAGE')
        ELSE NULL
    END;

    IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Validation error: Checkout requires at least one order item.';
    END IF;
    IF pg_catalog.jsonb_array_length(p_items) > 200 THEN
        RAISE EXCEPTION 'Validation error: Order cannot exceed 200 line items.';
    END IF;

    IF p_payments IS NULL OR pg_catalog.jsonb_typeof(p_payments) <> 'array' OR pg_catalog.jsonb_array_length(p_payments) = 0 THEN
        RAISE EXCEPTION 'Payment validation failed: At least one payment tender is required.';
    END IF;
    IF pg_catalog.jsonb_array_length(p_payments) > 20 THEN
        RAISE EXCEPTION 'Payment validation failed: Too many split payment tenders.';
    END IF;

    FOR v_pay IN SELECT * FROM pg_catalog.jsonb_array_elements(p_payments)
    LOOP
        IF pg_catalog.jsonb_typeof(v_pay) <> 'object' THEN
            RAISE EXCEPTION 'Payment validation failed: Each payment tender must be a JSON object.';
        END IF;

        v_pay_method := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_pay->>'method', '')));
        IF v_pay_method NOT IN ('cash', 'upi', 'card') THEN
            RAISE EXCEPTION 'Payment validation failed: Invalid payment method "%".', v_pay->>'method';
        END IF;

        v_pay_amount_raw := pg_catalog.btrim(COALESCE(v_pay->>'amount_paise', ''));
        IF v_pay_amount_raw !~ '^[0-9]+$' OR pg_catalog.char_length(v_pay_amount_raw) > 12 THEN
            RAISE EXCEPTION 'Payment validation failed: Payment amount must be a valid positive integer in paise.';
        END IF;

        v_pay_amount := v_pay_amount_raw::BIGINT;
        IF v_pay_amount <= 0 THEN
            RAISE EXCEPTION 'Payment validation failed: Payment amount must be greater than zero.';
        END IF;

        v_pay_utr := nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), '');
        v_payment_sum := v_payment_sum + v_pay_amount;

        v_normalized_payments := v_normalized_payments || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object('method', v_pay_method, 'amount_paise', v_pay_amount, 'upi_utr', v_pay_utr)
        );
    END LOOP;

    -- Level 1: Order advisory lock
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_order_id::text));

    -- Level 2: Existing order / delayed order check
    SELECT * INTO v_existing_order FROM public.orders WHERE id = p_order_id FOR UPDATE;

    IF FOUND THEN
        IF v_existing_order.store_id IS DISTINCT FROM v_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Order ID % belongs to another store.', p_order_id;
        END IF;

        IF v_existing_order.status = 'COMPLETED' THEN
            IF p_expected_subtotal_paise IS NOT NULL AND p_expected_subtotal_paise IS DISTINCT FROM v_existing_order.subtotal_paise THEN
                RAISE EXCEPTION 'Total manipulation rejected: Existing completed order subtotal does not match submitted payload.';
            END IF;
            IF p_expected_total_paise IS NOT NULL AND p_expected_total_paise IS DISTINCT FROM v_existing_order.total_paise THEN
                RAISE EXCEPTION 'Total manipulation rejected: Existing completed order total does not match submitted payload.';
            END IF;
            IF v_payment_sum IS DISTINCT FROM v_existing_order.total_paise THEN
                RAISE EXCEPTION 'Total manipulation rejected: Existing completed order total does not match submitted payload.';
            END IF;
            IF p_billing_session_id IS NOT NULL AND p_billing_session_id IS DISTINCT FROM v_existing_order.billing_session_id THEN
                RAISE EXCEPTION 'Billing session attribution mismatch: Existing completed order belongs to billing session %, not %.',
                    v_existing_order.billing_session_id, p_billing_session_id;
            END IF;

            PERFORM pg_catalog.pg_advisory_xact_lock(
                pg_catalog.hashtext('billing_session_terminal_' || v_existing_order.terminal_id::text)
            );
            v_server_now := pg_catalog.clock_timestamp();
            PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
            UPDATE public.terminals SET last_synced_at = v_server_now WHERE id = v_existing_order.terminal_id AND store_id = v_store_id;
            PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

            RETURN pg_catalog.jsonb_build_object(
                'order_id', v_existing_order.id,
                'cashier_id', v_existing_order.cashier_id,
                'staff_member_id', v_existing_order.staff_member_id,
                'store_id', v_existing_order.store_id,
                'terminal_id', v_existing_order.terminal_id,
                'billing_session_id', v_existing_order.billing_session_id,
                'token_terminal', v_existing_order.token_terminal,
                'token_seq', v_existing_order.token_seq,
                'business_date', v_existing_order.business_date,
                'status', v_existing_order.status,
                'subtotal_paise', v_existing_order.subtotal_paise,
                'discount_paise', v_existing_order.discount_paise,
                'tax_paise', v_existing_order.tax_paise,
                'cgst_paise', v_existing_order.cgst_paise,
                'sgst_paise', v_existing_order.sgst_paise,
                'total_paise', v_existing_order.total_paise,
                'last_synced_at', v_server_now,
                'idempotent', true
            );
        END IF;

        RAISE EXCEPTION 'Financial audit violation: Order ID % already exists with status %.', p_order_id, v_existing_order.status;
    END IF;

    SELECT * INTO v_existing_delayed FROM public.delayed_offline_orders WHERE id = p_order_id FOR UPDATE;

    IF FOUND THEN
        IF v_existing_delayed.store_id IS DISTINCT FROM v_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Delayed order ID % belongs to another store.', p_order_id;
        END IF;
        IF p_expected_subtotal_paise IS NOT NULL AND p_expected_subtotal_paise IS DISTINCT FROM v_existing_delayed.subtotal_paise THEN
            RAISE EXCEPTION 'Total manipulation rejected: Existing delayed order subtotal does not match submitted payload.';
        END IF;
        IF p_expected_total_paise IS NOT NULL AND p_expected_total_paise IS DISTINCT FROM v_existing_delayed.total_paise THEN
            RAISE EXCEPTION 'Total manipulation rejected: Existing delayed order total does not match submitted payload.';
        END IF;
        IF v_payment_sum IS DISTINCT FROM v_existing_delayed.total_paise THEN
            RAISE EXCEPTION 'Total manipulation rejected: Existing delayed order total does not match submitted payload.';
        END IF;
        IF p_billing_session_id IS NOT NULL AND p_billing_session_id IS DISTINCT FROM v_existing_delayed.billing_session_id THEN
            RAISE EXCEPTION 'Billing session attribution mismatch: Existing delayed order belongs to billing session %, not %.',
                v_existing_delayed.billing_session_id, p_billing_session_id;
        END IF;

        IF v_existing_delayed.review_status = 'REJECTED' THEN
            RETURN pg_catalog.jsonb_build_object(
                'order_id', v_existing_delayed.id,
                'cashier_id', v_existing_delayed.cashier_id,
                'staff_member_id', v_existing_delayed.staff_member_id,
                'store_id', v_existing_delayed.store_id,
                'terminal_id', v_existing_delayed.terminal_id,
                'billing_session_id', v_existing_delayed.billing_session_id,
                'token_terminal', v_existing_delayed.token_terminal,
                'token_seq', v_existing_delayed.token_seq,
                'business_date', v_existing_delayed.business_date,
                'status', 'REJECTED',
                'review_status', 'REJECTED',
                'delayed_review', true,
                'rejection_reason', v_existing_delayed.rejection_reason,
                'reviewed_at', v_existing_delayed.reviewed_at,
                'subtotal_paise', v_existing_delayed.subtotal_paise,
                'discount_paise', v_existing_delayed.discount_paise,
                'tax_paise', v_existing_delayed.tax_paise,
                'cgst_paise', v_existing_delayed.cgst_paise,
                'sgst_paise', v_existing_delayed.sgst_paise,
                'total_paise', v_existing_delayed.total_paise,
                'idempotent', true
            );
        END IF;

        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtext('billing_session_terminal_' || v_existing_delayed.terminal_id::text)
        );
        v_server_now := pg_catalog.clock_timestamp();
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
        UPDATE public.terminals SET last_synced_at = v_server_now WHERE id = v_existing_delayed.terminal_id AND store_id = v_store_id;
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

        RETURN pg_catalog.jsonb_build_object(
            'order_id', v_existing_delayed.id,
            'cashier_id', v_existing_delayed.cashier_id,
            'staff_member_id', v_existing_delayed.staff_member_id,
            'store_id', v_existing_delayed.store_id,
            'terminal_id', v_existing_delayed.terminal_id,
            'billing_session_id', v_existing_delayed.billing_session_id,
            'token_terminal', v_existing_delayed.token_terminal,
            'token_seq', v_existing_delayed.token_seq,
            'business_date', v_existing_delayed.business_date,
            'status', 'PENDING_OWNER_REVIEW',
            'review_status', v_existing_delayed.review_status,
            'delayed_review', true,
            'client_timestamp_untrusted', true,
            'server_received_at', v_existing_delayed.server_received_at,
            'subtotal_paise', v_existing_delayed.subtotal_paise,
            'discount_paise', v_existing_delayed.discount_paise,
            'tax_paise', v_existing_delayed.tax_paise,
            'cgst_paise', v_existing_delayed.cgst_paise,
            'sgst_paise', v_existing_delayed.sgst_paise,
            'total_paise', v_existing_delayed.total_paise,
            'last_synced_at', v_server_now,
            'idempotent', true
        );
    END IF;

    -- Non-locking lookup of terminal ID first so Level 3 precedes Level 4
    IF p_terminal_id IS NULL THEN
        SELECT id INTO v_resolved_terminal_id
        FROM public.terminals
        WHERE store_id = v_store_id
        ORDER BY created_at ASC
        LIMIT 1;

        IF NOT FOUND OR v_resolved_terminal_id IS NULL THEN
            RAISE EXCEPTION 'Validation error: No terminal registered for store %.', v_store_id;
        END IF;
    ELSE
        v_resolved_terminal_id := p_terminal_id;
    END IF;

    -- Level 3: Terminal advisory lock BEFORE Level 4 terminal row lock
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_resolved_terminal_id::text)
    );

    -- Level 4: Terminal row lock
    SELECT id, store_id INTO v_terminal
    FROM public.terminals
    WHERE id = v_resolved_terminal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Terminal % does not exist.', v_resolved_terminal_id;
    END IF;
    IF v_terminal.store_id IS DISTINCT FROM v_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Terminal % does not belong to cashier''s assigned store.', v_resolved_terminal_id;
    END IF;

    IF p_billing_session_id IS NULL THEN
        SELECT id INTO v_active_terminal_session
        FROM public.billing_sessions
        WHERE terminal_id = v_terminal.id AND status = 'ACTIVE'
        LIMIT 1;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Billing session inactive: Billing is currently STOPPED for terminal %. Staff must start a manual billing session before processing orders.',
                v_terminal.id;
        END IF;

        RAISE EXCEPTION 'Billing session attribution required: p_billing_session_id is missing. Orders cannot be automatically attributed to whichever session is currently active.';
    END IF;

    -- Level 5: Billing session row lock
    SELECT id, store_id, terminal_id, staff_member_id, status, started_at, stopped_at
    INTO v_billing_session
    FROM public.billing_sessions
    WHERE id = p_billing_session_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_billing_session_id;
    END IF;
    IF v_billing_session.store_id IS DISTINCT FROM v_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Billing session % does not belong to store %.', p_billing_session_id, v_store_id;
    END IF;
    IF v_billing_session.terminal_id IS DISTINCT FROM v_terminal.id THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not belong to terminal %.', p_billing_session_id, v_terminal.id;
    END IF;

    IF v_billing_session.status = 'ACTIVE' THEN
        SELECT id INTO v_active_terminal_session
        FROM public.billing_sessions
        WHERE terminal_id = v_terminal.id AND status = 'ACTIVE'
        LIMIT 1;

        IF NOT FOUND OR v_active_terminal_session.id IS DISTINCT FROM v_billing_session.id THEN
            RAISE EXCEPTION 'Billing session inactive: Billing session % is not currently active for terminal %.',
                v_billing_session.id, v_terminal.id;
        END IF;

        IF p_staff_member_id IS NOT NULL AND p_staff_member_id IS DISTINCT FROM v_staff_session.staff_member_id THEN
            RAISE EXCEPTION 'Unauthorized: Cashier impersonation denied.';
        END IF;

        v_resolved_staff_member_id := v_staff_session.staff_member_id;
    ELSIF v_billing_session.status = 'STOPPED' THEN
        v_resolved_staff_member_id := COALESCE(p_staff_member_id, v_billing_session.staff_member_id, v_staff_session.staff_member_id);

        SELECT id, store_id, full_name, cashier_code, is_active
        INTO v_staff_member
        FROM public.staff_members
        WHERE id = v_resolved_staff_member_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Staff member % does not exist.', v_resolved_staff_member_id;
        END IF;
        IF v_staff_member.store_id IS DISTINCT FROM v_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Staff member does not belong to this store.';
        END IF;
    ELSE
        RAISE EXCEPTION 'Validation error: Billing session % has invalid status %.',
            v_billing_session.id, v_billing_session.status;
    END IF;

    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
    LOOP
        IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'Validation error: Each item must be a JSON object.';
        END IF;

        v_menu_item_id := nullif(pg_catalog.btrim(COALESCE(v_item->>'menu_item_id', '')), '');
        v_variant_id := nullif(pg_catalog.btrim(COALESCE(v_item->>'variant_id', '')), '');
        v_addon_id := nullif(pg_catalog.btrim(COALESCE(v_item->>'addon_id', '')), '');
        v_qty_raw := pg_catalog.btrim(COALESCE(v_item->>'quantity', ''));

        IF v_menu_item_id IS NULL THEN
            RAISE EXCEPTION 'Validation error: Each item must include menu_item_id.';
        END IF;
        IF v_qty_raw !~ '^[0-9]+$' OR pg_catalog.char_length(v_qty_raw) > 6 THEN
            RAISE EXCEPTION 'Validation error: Item quantity must be a positive integer within allowed bounds.';
        END IF;
        v_quantity := v_qty_raw::INT;
        IF v_quantity <= 0 OR v_quantity > 10000 THEN
            RAISE EXCEPTION 'Validation error: Item quantity must be between 1 and 10000.';
        END IF;

        v_expected_unit_raw := nullif(pg_catalog.btrim(COALESCE(v_item->>'expected_unit_price_paise', '')), '');
        IF v_expected_unit_raw IS NOT NULL THEN
            IF v_expected_unit_raw !~ '^-?[0-9]+$' OR pg_catalog.char_length(v_expected_unit_raw) > 12 THEN
                RAISE EXCEPTION 'Validation error: Invalid expected unit price format.';
            END IF;
            v_expected_unit_price := v_expected_unit_raw::BIGINT;
        ELSE
            v_expected_unit_price := NULL;
        END IF;

        SELECT * INTO v_db_item FROM public.menu_items WHERE id = v_menu_item_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Menu item "%" does not exist.', v_menu_item_id;
        END IF;
        IF v_db_item.is_archived THEN
            RAISE EXCEPTION 'Validation error: Menu item "%" is archived and cannot be sold.', v_db_item.name;
        END IF;
        IF NOT v_db_item.is_available THEN
            RAISE EXCEPTION 'Validation error: Menu item "%" is currently unavailable.', v_db_item.name;
        END IF;

        SELECT is_active, is_archived INTO v_cat_active, v_cat_archived
        FROM public.categories WHERE id = v_db_item.category_id;
        IF NOT FOUND OR v_cat_archived OR NOT v_cat_active THEN
            RAISE EXCEPTION 'Validation error: Category "%" for item "%" is inactive or archived.', v_db_item.category_id, v_db_item.name;
        END IF;

        IF v_db_item.category_id = 'gelato' THEN
            IF v_variant_id IS NOT NULL AND v_variant_id NOT IN ('85ml', 'cup-85ml') THEN
                RAISE EXCEPTION 'Validation error: Invalid variant "%" for single-scoop gelato "%".', v_variant_id, v_db_item.name;
            END IF;
            v_unit_price_paise := v_db_item.base_price_paise;
            v_variant_label := CASE WHEN v_variant_id IS NOT NULL THEN '85ml' ELSE NULL END;
        ELSIF v_variant_id IS NOT NULL THEN
            SELECT * INTO v_db_variant
            FROM public.menu_variants
            WHERE menu_item_id = v_db_item.id
              AND is_archived = false
              AND (id = v_variant_id OR label = v_variant_id)
            ORDER BY (id = v_variant_id) DESC
            LIMIT 1;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Validation error: Variant "%" not found or archived for item "%".', v_variant_id, v_db_item.name;
            END IF;
            v_unit_price_paise := v_db_variant.price_paise;
            v_variant_label := v_db_variant.label;
        ELSE
            SELECT EXISTS (
                SELECT 1 FROM public.menu_variants WHERE menu_item_id = v_db_item.id AND is_archived = false
            ) INTO v_has_active_variants;
            IF v_has_active_variants THEN
                RAISE EXCEPTION 'Validation error: Variant selection is required for "%".', v_db_item.name;
            END IF;
            v_unit_price_paise := v_db_item.base_price_paise;
            v_variant_label := NULL;
        END IF;

        IF v_unit_price_paise IS NULL OR v_unit_price_paise <= 0 THEN
            RAISE EXCEPTION 'Validation error: Invalid catalog price for item "%".', v_db_item.name;
        END IF;

        IF v_addon_id IS NULL OR v_addon_id = 'scoop-none' THEN
            v_addon_price_paise := 0;
            v_addon_label := NULL;
        ELSE
            SELECT * INTO v_db_addon FROM public.menu_addons WHERE id = v_addon_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Validation error: Add-on "%" is invalid or does not exist.', v_addon_id;
            END IF;
            IF v_db_addon.is_archived THEN
                RAISE EXCEPTION 'Validation error: Add-on "%" is archived.', v_db_addon.label;
            END IF;
            IF NOT v_db_addon.is_available THEN
                RAISE EXCEPTION 'Validation error: Add-on "%" is currently unavailable.', v_db_addon.label;
            END IF;
            IF v_db_addon.category_id IS NOT NULL AND v_db_addon.category_id IS DISTINCT FROM v_db_item.category_id THEN
                RAISE EXCEPTION 'Validation error: Add-on "%" is not valid for item category "%".', v_db_addon.label, v_db_item.category_id;
            END IF;
            IF v_db_addon.price_paise < 0 THEN
                RAISE EXCEPTION 'Validation error: Invalid catalog price for add-on "%".', v_db_addon.label;
            END IF;
            v_addon_price_paise := v_db_addon.price_paise;
            v_addon_label := CASE WHEN v_db_addon.price_paise = 0 THEN NULL ELSE v_db_addon.label END;
        END IF;

        v_effective_unit_paise := v_unit_price_paise + v_addon_price_paise;
        IF v_expected_unit_price IS NOT NULL AND v_expected_unit_price IS DISTINCT FROM v_effective_unit_paise THEN
            RAISE EXCEPTION 'Price manipulation rejected: Client price % paise does not match catalog price % paise for "%".',
                v_expected_unit_price, v_effective_unit_paise, v_db_item.name;
        END IF;

        v_line_total_paise := v_effective_unit_paise * v_quantity;
        v_subtotal_paise := v_subtotal_paise + v_line_total_paise;

        v_resolved_items := v_resolved_items || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
                'menu_item_id', v_db_item.id,
                'product_name', v_db_item.name,
                'variant_label', v_variant_label,
                'addon_label', v_addon_label,
                'quantity', v_quantity,
                'unit_price_paise', v_unit_price_paise,
                'addon_price_paise', v_addon_price_paise,
                'total_price_paise', v_line_total_paise
            )
        );
    END LOOP;

    IF v_discount_basis_points > 0 THEN
        v_discount_paise := LEAST(v_subtotal_paise, GREATEST(0, (v_subtotal_paise * v_discount_basis_points + 5000) / 10000));
    ELSE
        v_discount_paise := 0;
    END IF;

    v_discounted_subtotal := GREATEST(0, v_subtotal_paise - v_discount_paise);
    v_tax_paise := (v_discounted_subtotal * 500 + 5000) / 10000;
    v_cgst_paise := (v_tax_paise + 1) / 2;
    v_sgst_paise := v_tax_paise - v_cgst_paise;
    v_total_paise := v_discounted_subtotal + v_tax_paise;

    IF v_total_paise <= 0 THEN
        RAISE EXCEPTION 'Validation error: Authoritative order total must be greater than zero (complimentary orders are not supported).';
    END IF;
    IF p_expected_subtotal_paise IS NOT NULL AND p_expected_subtotal_paise IS DISTINCT FROM v_subtotal_paise THEN
        RAISE EXCEPTION 'Total manipulation rejected: Client subtotal % paise does not match server subtotal % paise.',
            p_expected_subtotal_paise, v_subtotal_paise;
    END IF;
    IF p_expected_total_paise IS NOT NULL AND p_expected_total_paise IS DISTINCT FROM v_total_paise THEN
        RAISE EXCEPTION 'Total manipulation rejected: Client total % paise does not match server total % paise.',
            p_expected_total_paise, v_total_paise;
    END IF;
    IF v_payment_sum IS DISTINCT FROM v_total_paise THEN
        RAISE EXCEPTION 'Payment validation failed: Tendered payment total % paise does not match authoritative order total % paise.',
            v_payment_sum, v_total_paise;
    END IF;

    -- Post-lock authoritative write timestamp
    v_server_now := pg_catalog.clock_timestamp();
    v_completed_at := COALESCE(p_client_completed_at, v_server_now);
    v_business_date := public.resolve_business_date(v_store_id, v_completed_at);
    v_token_terminal := COALESCE(nullif(pg_catalog.btrim(p_token_terminal), ''), 'T1');

    IF v_billing_session.status = 'STOPPED' THEN
        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'true', true);

        INSERT INTO public.delayed_offline_orders (
            id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id,
            token_terminal, token_seq, subtotal_paise, discount_paise, discount_percent,
            discount_type, discount_reason, tax_paise, cgst_paise, sgst_paise, total_paise,
            items, payments, client_completed_at, client_timestamp_untrusted, business_date,
            server_received_at, review_status, created_at, updated_at
        ) VALUES (
            p_order_id, v_store_id, v_terminal.id, v_billing_session.id, NULL, v_resolved_staff_member_id,
            v_token_terminal, CASE WHEN p_token_seq IS NOT NULL AND p_token_seq > 0 THEN p_token_seq ELSE NULL END,
            v_subtotal_paise, v_discount_paise, v_discount_percent, v_discount_type,
            nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''),
            v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
            v_resolved_items, v_normalized_payments, v_completed_at, true, v_business_date,
            v_server_now, 'PENDING_REVIEW', v_server_now, v_server_now
        );

        INSERT INTO public.delayed_offline_order_events (
            id, delayed_order_id, store_id, terminal_id, billing_session_id, event_type,
            actor_id, staff_member_id, actor_role, reason, metadata, created_at
        ) VALUES (
            gen_random_uuid(), p_order_id, v_store_id, v_terminal.id, v_billing_session.id,
            'QUEUED_FOR_REVIEW', NULL, v_staff_session.staff_member_id, 'staff',
            'Original billing session was already STOPPED when offline order synchronized.',
            pg_catalog.jsonb_build_object(
                'client_completed_at', v_completed_at,
                'client_timestamp_untrusted', true,
                'session_started_at', v_billing_session.started_at,
                'session_stopped_at', v_billing_session.stopped_at,
                'total_paise', v_total_paise,
                'actor_name', v_staff_session.full_name,
                'cashier_code', v_staff_session.cashier_code
            ),
            v_server_now
        );

        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'false', true);

        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
        UPDATE public.terminals SET last_synced_at = v_server_now WHERE id = v_terminal.id AND store_id = v_store_id;
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

        RETURN pg_catalog.jsonb_build_object(
            'order_id', p_order_id,
            'cashier_id', NULL,
            'staff_member_id', v_resolved_staff_member_id,
            'store_id', v_store_id,
            'terminal_id', v_terminal.id,
            'billing_session_id', v_billing_session.id,
            'token_terminal', v_token_terminal,
            'token_seq', CASE WHEN p_token_seq IS NOT NULL AND p_token_seq > 0 THEN p_token_seq ELSE NULL END,
            'business_date', v_business_date,
            'status', 'PENDING_OWNER_REVIEW',
            'review_status', 'PENDING_REVIEW',
            'delayed_review', true,
            'client_timestamp_untrusted', true,
            'server_received_at', v_server_now,
            'subtotal_paise', v_subtotal_paise,
            'discount_paise', v_discount_paise,
            'tax_paise', v_tax_paise,
            'cgst_paise', v_cgst_paise,
            'sgst_paise', v_sgst_paise,
            'total_paise', v_total_paise,
            'last_synced_at', v_server_now,
            'idempotent', false
        );
    END IF;

    IF p_token_seq IS NOT NULL AND p_token_seq > 0 THEN
        IF EXISTS (
            SELECT 1 FROM public.orders
            WHERE terminal_id = v_terminal.id AND business_date = v_business_date AND token_seq = p_token_seq
        ) THEN
            SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
            FROM public.orders WHERE terminal_id = v_terminal.id AND business_date = v_business_date;
        ELSE
            v_token_seq := p_token_seq;
        END IF;
    ELSE
        SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
        FROM public.orders WHERE terminal_id = v_terminal.id AND business_date = v_business_date;
    END IF;

    PERFORM pg_catalog.set_config('app.checkout_rpc', 'true', true);

    INSERT INTO public.orders (
        id, store_id, terminal_id, cashier_id, billing_session_id, staff_member_id,
        token_terminal, token_seq, status, subtotal_paise, discount_paise,
        discount_type, discount_reason, discount_approved_by,
        tax_paise, cgst_paise, sgst_paise, total_paise,
        client_completed_at, server_received_at, business_date
    ) VALUES (
        p_order_id, v_store_id, v_terminal.id, NULL, v_billing_session.id, v_resolved_staff_member_id,
        v_token_terminal, v_token_seq, 'COMPLETED', v_subtotal_paise, v_discount_paise,
        v_discount_type, nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''), NULL,
        v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
        v_completed_at, v_server_now, v_business_date
    );

    INSERT INTO public.order_items (
        id, order_id, menu_item_id, product_name, variant_label, addon_label,
        quantity, unit_price_paise, addon_price_paise, total_price_paise
    )
    SELECT
        gen_random_uuid(), p_order_id, ri->>'menu_item_id', ri->>'product_name',
        nullif(ri->>'variant_label', ''), nullif(ri->>'addon_label', ''),
        (ri->>'quantity')::INT, (ri->>'unit_price_paise')::BIGINT,
        (ri->>'addon_price_paise')::BIGINT, (ri->>'total_price_paise')::BIGINT
    FROM pg_catalog.jsonb_array_elements(v_resolved_items) AS ri;

    FOR v_pay IN SELECT * FROM pg_catalog.jsonb_array_elements(v_normalized_payments)
    LOOP
        INSERT INTO public.payments (id, order_id, method, amount_paise, upi_utr, created_at)
        VALUES (
            gen_random_uuid(), p_order_id, v_pay->>'method', (v_pay->>'amount_paise')::BIGINT,
            nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), ''), v_completed_at
        );
    END LOOP;

    PERFORM pg_catalog.set_config('app.checkout_rpc', 'false', true);

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals SET last_synced_at = v_server_now WHERE id = v_terminal.id AND store_id = v_store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'order_id', p_order_id,
        'cashier_id', NULL,
        'staff_member_id', v_resolved_staff_member_id,
        'store_id', v_store_id,
        'terminal_id', v_terminal.id,
        'billing_session_id', v_billing_session.id,
        'token_terminal', v_token_terminal,
        'token_seq', v_token_seq,
        'business_date', v_business_date,
        'status', 'COMPLETED',
        'subtotal_paise', v_subtotal_paise,
        'discount_paise', v_discount_paise,
        'tax_paise', v_tax_paise,
        'cgst_paise', v_cgst_paise,
        'sgst_paise', v_sgst_paise,
        'total_paise', v_total_paise,
        'last_synced_at', v_server_now,
        'idempotent', false
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.complete_pos_checkout_as_staff(
    TEXT, UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, BIGINT, BIGINT, UUID, UUID
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_pos_checkout_as_staff(
    TEXT, UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, BIGINT, BIGINT, UUID, UUID
) TO service_role;
