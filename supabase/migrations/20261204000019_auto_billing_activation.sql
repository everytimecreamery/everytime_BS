-- =============================================================================
-- EVERYTIME CREAMERY — AUTOMATIC BILLING ACTIVATION & AUTHORIZED CLOSING (MIGRATION 19)
-- Migration: 20261204000019_auto_billing_activation.sql
--
-- Scope:
--   1. Shared idempotent billing-session activation engine:
--      - public.ensure_active_billing_session_internal(...) (internal / service_role only)
--      - public.ensure_active_billing_session(...) (authenticated, service_role — Owner/Supabase)
--      - public.ensure_active_billing_session_as_staff(...) (service_role only — Staff PIN)
--      Reuses any existing ACTIVE billing session on the target store/terminal
--      without mutating immutable start metadata or emitting duplicate SESSION_STARTED
--      events; creates one ACTIVE session + one SESSION_STARTED event when none exists.
--   2. Restrict billing stop privileges:
--      - public.stop_billing_session() restricted strictly to active store Owners.
--      - public.stop_billing_session_as_staff() disabled/forbidden for normal Staff.
--   3. Transactional Owner Daily Closure with atomic billing-session stop:
--      - public.close_business_day_and_stop_billing(...)
--        Acquires locks in strict Global Lock DAG order:
--          Level 0: business_day_store_<store_id>
--          Level 3: billing_session_terminal_<terminal_id> (ordered by terminal_id ASC)
--          Level 4: public.terminals FOR UPDATE
--          Level 5: public.billing_sessions FOR UPDATE
--          Level 7: public.business_days FOR UPDATE
--        Stops active store billing sessions, logs SESSION_STOPPED audit events
--        with stop_source = 'authorized_business_close', and calls close_business_day()
--        in the same transaction so any closure/unresolved-item failure rolls back
--        both the session stops and audit events atomically.
--
-- Invariants preserved:
--   - SECURITY DEFINER + SET search_path = '' on all functions.
--   - Existing single-active-session partial unique index intact.
--   - Midnight IST business-date rollover never auto-stops billing.
--   - All historical billing_sessions, billing_session_events, orders, business_days,
--     z_reports, RLS policies, immutability triggers, and NO REFUNDS rules untouched.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. SHARED INTERNAL ACTIVATION ENGINE (GET-OR-CREATE ACTIVE BILLING SESSION)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ensure_active_billing_session_internal(
    p_store_id UUID,
    p_terminal_id UUID DEFAULT NULL,
    p_actor_user_id UUID DEFAULT NULL,
    p_actor_staff_member_id UUID DEFAULT NULL,
    p_actor_name TEXT DEFAULT NULL,
    p_staff_name TEXT DEFAULT NULL,
    p_cashier_code TEXT DEFAULT NULL,
    p_auth_type TEXT DEFAULT 'supabase_user',
    p_activation_source TEXT DEFAULT 'auto_login'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_resolved_terminal_id UUID;
    v_terminal RECORD;
    v_existing_session RECORD;
    v_new_session_id UUID;
    v_now TIMESTAMPTZ;
    v_order_count INT := 0;
    v_sales_total BIGINT := 0;
    v_clean_auth_type TEXT;
    v_clean_source TEXT;
BEGIN
    IF p_store_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Store ID is required.';
    END IF;

    IF p_actor_user_id IS NULL AND p_actor_staff_member_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: An active authenticated actor is required to activate billing.';
    END IF;

    -- Non-locking deterministic primary/default terminal lookup BEFORE acquiring locks
    -- so canonical Level 3 -> Level 4 -> Level 5 lock order is strictly preserved.
    IF p_terminal_id IS NULL THEN
        SELECT id
        INTO v_resolved_terminal_id
        FROM public.terminals
        WHERE store_id = p_store_id
        ORDER BY created_at ASC, id ASC
        LIMIT 1;

        IF NOT FOUND OR v_resolved_terminal_id IS NULL THEN
            RAISE EXCEPTION 'Validation error: No terminal registered for store %.', p_store_id;
        END IF;
    ELSE
        v_resolved_terminal_id := p_terminal_id;
    END IF;

    -- Level 3: Terminal advisory lock FIRST (shared across Owner login, Staff PIN login,
    -- checkout, and authorized business closing).
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('billing_session_terminal_' || v_resolved_terminal_id::TEXT)
    );

    -- Level 4: Terminal row lock + strict store scoping
    SELECT id, store_id, terminal_number, device_name
    INTO v_terminal
    FROM public.terminals
    WHERE id = v_resolved_terminal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Terminal % does not exist.', v_resolved_terminal_id;
    END IF;

    IF v_terminal.store_id IS DISTINCT FROM p_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Terminal does not belong to specified store.';
    END IF;

    -- Level 5: Lock existing ACTIVE billing session if present
    SELECT
        s.id,
        s.store_id,
        s.terminal_id,
        s.staff_member_id,
        s.started_at,
        s.started_by,
        s.status,
        sm.full_name AS existing_staff_name,
        sm.cashier_code AS existing_cashier_code,
        COALESCE(p.full_name, sm.full_name) AS existing_starter_name
    INTO v_existing_session
    FROM public.billing_sessions s
    LEFT JOIN public.staff_members sm ON sm.id = s.staff_member_id
    LEFT JOIN public.profiles p ON p.id = s.started_by
    WHERE s.terminal_id = v_terminal.id
      AND s.status = 'ACTIVE'
    FOR UPDATE OF s;

    -- Authoritative post-lock timestamp
    v_now := pg_catalog.clock_timestamp();

    -- REUSE PATH: Existing ACTIVE session found — return untouched without duplicate audit events
    IF FOUND THEN
        SELECT COALESCE(COUNT(*), 0)::INT, COALESCE(SUM(total_paise), 0)::BIGINT
        INTO v_order_count, v_sales_total
        FROM public.orders
        WHERE billing_session_id = v_existing_session.id
          AND status = 'COMPLETED';

        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
        UPDATE public.terminals
        SET last_synced_at = v_now
        WHERE id = v_terminal.id
          AND store_id = p_store_id;
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'created', false,
            'reused', true,
            'session_id', v_existing_session.id,
            'store_id', v_existing_session.store_id,
            'terminal_id', v_existing_session.terminal_id,
            'terminal_number', v_terminal.terminal_number,
            'status', 'ACTIVE',
            'started_at', v_existing_session.started_at,
            'started_by', COALESCE(v_existing_session.started_by, v_existing_session.staff_member_id),
            'started_by_name', v_existing_session.existing_starter_name,
            'staff_member_id', v_existing_session.staff_member_id,
            'staff_member_name', v_existing_session.existing_staff_name,
            'cashier_code', v_existing_session.existing_cashier_code,
            'order_count', v_order_count,
            'sales_total_paise', v_sales_total,
            'last_synced_at', v_now
        );
    END IF;

    -- CREATE PATH: No active session — create one ACTIVE session + one SESSION_STARTED event
    v_clean_auth_type := COALESCE(nullif(pg_catalog.btrim(COALESCE(p_auth_type, '')), ''), 'supabase_user');
    v_clean_source := COALESCE(nullif(pg_catalog.btrim(COALESCE(p_activation_source, '')), ''), 'auto_login');
    v_new_session_id := gen_random_uuid();

    INSERT INTO public.billing_sessions (
        id,
        store_id,
        terminal_id,
        staff_member_id,
        started_at,
        stopped_at,
        started_by,
        stopped_by,
        stopped_by_staff_member_id,
        status,
        stop_reason,
        created_at,
        updated_at
    ) VALUES (
        v_new_session_id,
        p_store_id,
        v_terminal.id,
        p_actor_staff_member_id,
        v_now,
        NULL,
        p_actor_user_id,
        NULL,
        NULL,
        'ACTIVE',
        NULL,
        v_now,
        v_now
    );

    INSERT INTO public.billing_session_events (
        id,
        session_id,
        store_id,
        terminal_id,
        event_type,
        actor_id,
        staff_member_id,
        reason,
        metadata,
        created_at
    ) VALUES (
        gen_random_uuid(),
        v_new_session_id,
        p_store_id,
        v_terminal.id,
        'SESSION_STARTED',
        p_actor_user_id,
        p_actor_staff_member_id,
        NULL,
        pg_catalog.jsonb_build_object(
            'actor_name', p_actor_name,
            'staff_name', p_staff_name,
            'cashier_code', p_cashier_code,
            'terminal_number', v_terminal.terminal_number,
            'auth_type', v_clean_auth_type,
            'activation_source', v_clean_source
        ),
        v_now
    );

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_now
    WHERE id = v_terminal.id
      AND store_id = p_store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'created', true,
        'reused', false,
        'session_id', v_new_session_id,
        'store_id', p_store_id,
        'terminal_id', v_terminal.id,
        'terminal_number', v_terminal.terminal_number,
        'status', 'ACTIVE',
        'started_at', v_now,
        'started_by', COALESCE(p_actor_user_id, p_actor_staff_member_id),
        'started_by_name', COALESCE(p_actor_name, p_staff_name),
        'staff_member_id', p_actor_staff_member_id,
        'staff_member_name', p_staff_name,
        'cashier_code', p_cashier_code,
        'order_count', 0,
        'sales_total_paise', 0,
        'last_synced_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.ensure_active_billing_session_internal(
    UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_active_billing_session_internal(
    UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT
) TO service_role;

-- -----------------------------------------------------------------------------
-- 2. OWNER / SUPABASE AUTH AUTOMATIC ACTIVATION RPC
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ensure_active_billing_session(
    p_store_id UUID DEFAULT NULL,
    p_terminal_id UUID DEFAULT NULL,
    p_staff_member_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT;
    v_actor_id UUID;
    v_actor_profile RECORD;
    v_effective_store_id UUID;
    v_staff_member RECORD;
    v_staff_name TEXT := NULL;
    v_cashier_code TEXT := NULL;
    v_activation_source TEXT;
BEGIN
    v_jwt_role := (SELECT auth.role());
    v_actor_id := (SELECT auth.uid());

    IF v_actor_id IS NULL OR v_jwt_role IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: Activating billing session requires an authenticated actor.';
    END IF;

    SELECT id, store_id, role, full_name, is_active
    INTO v_actor_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND
       OR NOT COALESCE(v_actor_profile.is_active, false)
       OR v_actor_profile.role NOT IN ('owner', 'staff') THEN
        RAISE EXCEPTION 'Unauthorized: Active owner or staff profile is required to activate billing.';
    END IF;

    IF v_actor_profile.store_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Account profile is not assigned to a store.';
    END IF;

    IF p_store_id IS NOT NULL AND p_store_id IS DISTINCT FROM v_actor_profile.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Cannot activate billing for another store.';
    END IF;

    v_effective_store_id := v_actor_profile.store_id;

    IF p_staff_member_id IS NOT NULL THEN
        SELECT id, store_id, full_name, cashier_code, is_active
        INTO v_staff_member
        FROM public.staff_members
        WHERE id = p_staff_member_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Staff member % does not exist.', p_staff_member_id;
        END IF;

        IF NOT COALESCE(v_staff_member.is_active, false) THEN
            RAISE EXCEPTION 'Validation error: Selected staff member is inactive.';
        END IF;

        IF v_staff_member.store_id IS DISTINCT FROM v_effective_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Selected staff member does not belong to this store.';
        END IF;

        v_staff_name := v_staff_member.full_name;
        v_cashier_code := v_staff_member.cashier_code;
    END IF;

    v_activation_source := CASE
        WHEN v_actor_profile.role = 'owner' THEN 'owner_login'
        ELSE 'staff_login'
    END;

    RETURN public.ensure_active_billing_session_internal(
        p_store_id => v_effective_store_id,
        p_terminal_id => p_terminal_id,
        p_actor_user_id => v_actor_id,
        p_actor_staff_member_id => p_staff_member_id,
        p_actor_name => v_actor_profile.full_name,
        p_staff_name => v_staff_name,
        p_cashier_code => v_cashier_code,
        p_auth_type => 'supabase_user',
        p_activation_source => v_activation_source
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.ensure_active_billing_session(UUID, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ensure_active_billing_session(UUID, UUID, UUID) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. STAFF PIN AUTOMATIC ACTIVATION RPC (SERVICE_ROLE ONLY)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ensure_active_billing_session_as_staff(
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
BEGIN
    SELECT * INTO v_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    RETURN public.ensure_active_billing_session_internal(
        p_store_id => v_session.store_id,
        p_terminal_id => p_terminal_id,
        p_actor_user_id => NULL,
        p_actor_staff_member_id => v_session.staff_member_id,
        p_actor_name => v_session.full_name,
        p_staff_name => v_session.full_name,
        p_cashier_code => v_session.cashier_code,
        p_auth_type => 'staff_pin',
        p_activation_source => 'staff_pin_login'
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.ensure_active_billing_session_as_staff(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_active_billing_session_as_staff(TEXT, UUID) TO service_role;

-- -----------------------------------------------------------------------------
-- 4. RESTRICT BILLING STOP PRIVILEGES: OWNER-ONLY FOR AUTHORIZED CLOSING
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
    v_jwt_role TEXT;
    v_actor_id UUID;
    v_actor_profile RECORD;
    v_terminal_id UUID;
    v_session RECORD;
    v_staff_name TEXT := NULL;
    v_cashier_code TEXT := NULL;
    v_now TIMESTAMPTZ;
    v_reason TEXT;
    v_order_count INT;
    v_sales_total BIGINT;
BEGIN
    v_jwt_role := (SELECT auth.role());
    v_actor_id := (SELECT auth.uid());

    IF v_actor_id IS NULL OR v_jwt_role IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: Stopping billing session requires an authenticated owner.';
    END IF;

    SELECT id, store_id, role, full_name, is_active
    INTO v_actor_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT COALESCE(v_actor_profile.is_active, false) THEN
        RAISE EXCEPTION 'Unauthorized: Active owner profile is required to stop billing.';
    END IF;

    IF v_actor_profile.role IS DISTINCT FROM 'owner' THEN
        RAISE EXCEPTION 'Forbidden: Staff cannot stop billing sessions. Billing stops only through authorized Owner business closing.';
    END IF;

    IF v_actor_profile.store_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Owner profile is not assigned to a store.';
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
        pg_catalog.hashtext('billing_session_terminal_' || v_terminal_id::TEXT)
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

    IF v_actor_profile.store_id IS DISTINCT FROM v_session.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Owner cannot stop billing for another store.';
    END IF;

    IF v_session.status = 'STOPPED' THEN
        RAISE EXCEPTION 'Conflict: Billing session % is already stopped.', p_session_id;
    END IF;

    IF v_session.staff_member_id IS NOT NULL THEN
        SELECT full_name, cashier_code
        INTO v_staff_name, v_cashier_code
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

    SELECT COALESCE(COUNT(*), 0)::INT, COALESCE(SUM(total_paise), 0)::BIGINT
    INTO v_order_count, v_sales_total
    FROM public.orders
    WHERE billing_session_id = p_session_id
      AND status = 'COMPLETED';

    INSERT INTO public.billing_session_events (
        id,
        session_id,
        store_id,
        terminal_id,
        event_type,
        actor_id,
        staff_member_id,
        reason,
        metadata,
        created_at
    ) VALUES (
        gen_random_uuid(),
        p_session_id,
        v_session.store_id,
        v_session.terminal_id,
        'SESSION_STOPPED',
        v_actor_id,
        v_session.staff_member_id,
        v_reason,
        pg_catalog.jsonb_build_object(
            'actor_name', v_actor_profile.full_name,
            'staff_name', v_staff_name,
            'cashier_code', v_cashier_code,
            'duration_seconds', EXTRACT(EPOCH FROM (v_now - v_session.started_at))::INT,
            'order_count', v_order_count,
            'sales_total_paise', v_sales_total,
            'stop_source', 'owner_authorized_stop'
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
        'stopped_by', v_actor_id,
        'stopped_by_name', v_actor_profile.full_name,
        'staff_member_id', v_session.staff_member_id,
        'staff_member_name', v_staff_name,
        'cashier_code', v_cashier_code,
        'stop_reason', v_reason,
        'order_count', v_order_count,
        'sales_total_paise', v_sales_total,
        'last_synced_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.stop_billing_session(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stop_billing_session(UUID, TEXT) TO authenticated, service_role;

-- Staff PIN stop RPC: strictly forbidden under automatic billing lifecycle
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
BEGIN
    PERFORM public.assert_valid_staff_session(p_session_token_hash);
    RAISE EXCEPTION 'Forbidden: Staff cannot stop billing sessions. Billing stops only through authorized Owner business closing.';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.stop_billing_session_as_staff(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stop_billing_session_as_staff(TEXT, UUID, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- 5. TRANSACTIONAL OWNER DAILY CLOSURE + ATOMIC BILLING SESSION STOP
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.close_business_day_and_stop_billing(
    p_business_day_id UUID,
    p_closing_notes TEXT DEFAULT NULL,
    p_acknowledge_unresolved BOOLEAN DEFAULT false,
    p_stop_reason TEXT DEFAULT NULL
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
    v_term_id UUID;
    v_terminal RECORD;
    v_active_sess RECORD;
    v_staff_name TEXT := NULL;
    v_cashier_code TEXT := NULL;
    v_stop_reason TEXT;
    v_notes TEXT;
    v_now TIMESTAMPTZ;
    v_stopped_at TIMESTAMPTZ;
    v_order_count INT;
    v_sales_total BIGINT;
    v_stopped_sessions JSONB := '[]'::jsonb;
    v_active_session_ids UUID[] := ARRAY[]::UUID[];
    v_sess_id UUID;
    v_close_result JSONB;
BEGIN
    IF p_business_day_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Business day ID is required.';
    END IF;

    -- Do not leak business day existence before Owner authorization
    SELECT store_id INTO v_store_id
    FROM public.business_days
    WHERE id = p_business_day_id;

    IF NOT FOUND THEN
        PERFORM public.assert_active_store_owner(public.get_user_store_id());
        RAISE EXCEPTION 'Validation error: Business day % does not exist.', p_business_day_id;
    END IF;

    v_profile := public.assert_active_store_owner(v_store_id);

    v_notes := nullif(pg_catalog.btrim(COALESCE(p_closing_notes, '')), '');
    IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'Validation error: Notes must be 500 characters or fewer.';
    END IF;

    v_stop_reason := COALESCE(
        nullif(pg_catalog.btrim(COALESCE(p_stop_reason, '')), ''),
        'Authorized business closing'
    );
    IF pg_catalog.char_length(v_stop_reason) > 300 THEN
        RAISE EXCEPTION 'Validation error: Stop reason must be 300 characters or fewer.';
    END IF;

    -- Level 0: Store business-day advisory lock FIRST
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('business_day_store_' || v_store_id::TEXT)
    );

    -- Levels 3 -> 4 -> 5 in deterministic terminal_id ASC order BEFORE Level 7
    -- (public.business_days FOR UPDATE) to maintain a strictly acyclic Global Lock DAG
    -- against concurrent login activation and live POS checkout + deferred amendment trigger.
    FOR v_term_id IN
        SELECT id
        FROM public.terminals
        WHERE store_id = v_store_id
        ORDER BY id ASC
    LOOP
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtext('billing_session_terminal_' || v_term_id::TEXT)
        );

        SELECT id, store_id, terminal_number
        INTO v_terminal
        FROM public.terminals
        WHERE id = v_term_id
        FOR UPDATE;

        SELECT *
        INTO v_active_sess
        FROM public.billing_sessions
        WHERE terminal_id = v_term_id
          AND status = 'ACTIVE'
        FOR UPDATE;

        IF FOUND THEN
            v_active_session_ids := pg_catalog.array_append(v_active_session_ids, v_active_sess.id);
        END IF;
    END LOOP;

    -- Level 7: Lock target business_days row FOR UPDATE
    SELECT *
    INTO v_day
    FROM public.business_days
    WHERE id = p_business_day_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Business day % does not exist.', p_business_day_id;
    END IF;

    IF v_day.status = 'CLOSED' THEN
        RAISE EXCEPTION 'Conflict: Business day % is already CLOSED (closed at %).', v_day.business_date, v_day.closed_at;
    END IF;

    -- Post-lock authoritative timestamp
    v_now := pg_catalog.clock_timestamp();

    -- Stop all locked active billing sessions for this store inside the SAME transaction.
    -- If close_business_day() raises any blocking/acknowledgement/integrity exception below,
    -- PostgreSQL rolls back these updates and audit inserts atomically.
    FOREACH v_sess_id IN ARRAY v_active_session_ids
    LOOP
        SELECT *
        INTO v_active_sess
        FROM public.billing_sessions
        WHERE id = v_sess_id;

        v_staff_name := NULL;
        v_cashier_code := NULL;
        IF v_active_sess.staff_member_id IS NOT NULL THEN
            SELECT full_name, cashier_code
            INTO v_staff_name, v_cashier_code
            FROM public.staff_members
            WHERE id = v_active_sess.staff_member_id;
        END IF;

        v_stopped_at := GREATEST(v_now, v_active_sess.started_at);

        UPDATE public.billing_sessions
        SET status = 'STOPPED',
            stopped_at = v_stopped_at,
            stopped_by = v_profile.id,
            stop_reason = v_stop_reason,
            updated_at = v_stopped_at
        WHERE id = v_active_sess.id;

        SELECT COALESCE(COUNT(*), 0)::INT, COALESCE(SUM(total_paise), 0)::BIGINT
        INTO v_order_count, v_sales_total
        FROM public.orders
        WHERE billing_session_id = v_active_sess.id
          AND status = 'COMPLETED';

        INSERT INTO public.billing_session_events (
            id,
            session_id,
            store_id,
            terminal_id,
            event_type,
            actor_id,
            staff_member_id,
            reason,
            metadata,
            created_at
        ) VALUES (
            gen_random_uuid(),
            v_active_sess.id,
            v_active_sess.store_id,
            v_active_sess.terminal_id,
            'SESSION_STOPPED',
            v_profile.id,
            v_active_sess.staff_member_id,
            v_stop_reason,
            pg_catalog.jsonb_build_object(
                'actor_name', v_profile.full_name,
                'staff_name', v_staff_name,
                'cashier_code', v_cashier_code,
                'duration_seconds', EXTRACT(EPOCH FROM (v_stopped_at - v_active_sess.started_at))::INT,
                'order_count', v_order_count,
                'sales_total_paise', v_sales_total,
                'stop_source', 'authorized_business_close',
                'business_day_id', v_day.id,
                'business_date', v_day.business_date
            ),
            v_stopped_at
        );

        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
        UPDATE public.terminals
        SET last_synced_at = v_stopped_at
        WHERE id = v_active_sess.terminal_id
          AND store_id = v_store_id;
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

        v_stopped_sessions := v_stopped_sessions || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
                'session_id', v_active_sess.id,
                'terminal_id', v_active_sess.terminal_id,
                'started_at', v_active_sess.started_at,
                'stopped_at', v_stopped_at,
                'stopped_by', v_profile.id,
                'stopped_by_name', v_profile.full_name,
                'stop_reason', v_stop_reason,
                'order_count', v_order_count,
                'sales_total_paise', v_sales_total
            )
        );
    END LOOP;

    -- Execute authoritative business-day closure, unresolved-item validation, and Original Z-Report
    -- in the exact same transaction. Any exception rolls back all session stops above atomically.
    v_close_result := public.close_business_day(
        p_business_day_id,
        p_closing_notes,
        p_acknowledge_unresolved
    );

    RETURN v_close_result || pg_catalog.jsonb_build_object(
        'stopped_billing_sessions', v_stopped_sessions,
        'stopped_billing_session_count', pg_catalog.jsonb_array_length(v_stopped_sessions)
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.close_business_day_and_stop_billing(UUID, TEXT, BOOLEAN, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_business_day_and_stop_billing(UUID, TEXT, BOOLEAN, TEXT) TO authenticated, service_role;
