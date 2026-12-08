-- =============================================================================
-- EVERYTIME CREAMERY — STAFF LOGIN/LOGOUT BILLING LIFECYCLE (MIGRATION 20)
-- Migration: 20261204000020_staff_login_logout_billing_lifecycle.sql
--
-- Scope:
--   1. Create append-only, RLS-protected public.staff_activity_events audit table
--      recording STAFF_LOGIN, STAFF_LOGOUT, BILLING_SESSION_STARTED, and
--      BILLING_SESSION_STOPPED (never storing PINs, passwords, raw tokens, or
--      token hashes).
--   2. Add service_role-only public.create_staff_auth_session(...) RPC to create
--      a staff_sessions row and atomically record STAFF_LOGIN.
--   3. Update public.ensure_active_billing_session_as_staff(...) to record
--      BILLING_SESSION_STARTED when a new active billing session is created
--      (reusing existing active sessions without duplicate events).
--   4. Add service_role-only public.logout_staff_session(...) RPC to atomically:
--      - Stop the active billing session on the staff store's terminal
--      - Revoke the staff authentication session
--      - Record SESSION_STOPPED (billing_session_events),
--        BILLING_SESSION_STOPPED (staff_activity_events), and STAFF_LOGOUT
--      - Guarantee strict idempotency on repeated logout calls (zero duplicates)
--      following canonical Global Lock DAG order:
--        staff_session_<id> -> staff_sessions FOR UPDATE
--        -> Level 3: billing_session_terminal_<terminal_id>
--        -> Level 4: public.terminals FOR UPDATE
--        -> Level 5: public.billing_sessions FOR UPDATE
--
-- Invariants preserved:
--   - SECURITY DEFINER + SET search_path = '' on all functions.
--   - Zero schema changes to public.billing_sessions or public.billing_session_events.
--   - Owner login, Owner logout, Owner stop_billing_session, and Owner Daily Closure
--     (close_business_day_and_stop_billing) remain completely unchanged.
--   - Midnight IST business-date rollover never auto-stops billing.
--   - Historical billing sessions, orders, audit records, RLS, and NO REFUNDS untouched.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. APPEND-ONLY STAFF ACTIVITY AUDIT TABLE
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.staff_activity_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
    staff_member_id UUID NOT NULL REFERENCES public.staff_members(id) ON DELETE RESTRICT,
    staff_session_id UUID NOT NULL REFERENCES public.staff_sessions(id) ON DELETE RESTRICT,
    billing_session_id UUID REFERENCES public.billing_sessions(id) ON DELETE RESTRICT,
    terminal_id UUID REFERENCES public.terminals(id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL CHECK (
        event_type IN (
            'STAFF_LOGIN',
            'STAFF_LOGOUT',
            'BILLING_SESSION_STARTED',
            'BILLING_SESSION_STOPPED'
        )
    ),
    reason TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_staff_activity_events_store_created
    ON public.staff_activity_events (store_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_staff_activity_events_staff_session
    ON public.staff_activity_events (staff_session_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_staff_activity_events_billing_session
    ON public.staff_activity_events (billing_session_id, created_at ASC)
    WHERE billing_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_staff_activity_events_staff_member
    ON public.staff_activity_events (staff_member_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_staff_activity_event_mutations()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION 'Audit violation: staff_activity_events records are strictly immutable and append-only.';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prevent_staff_activity_event_mutations() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_staff_activity_events_immutable ON public.staff_activity_events;
CREATE TRIGGER trg_staff_activity_events_immutable
    BEFORE UPDATE OR DELETE ON public.staff_activity_events
    FOR EACH ROW
    EXECUTE PROCEDURE public.prevent_staff_activity_event_mutations();

ALTER TABLE public.staff_activity_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.staff_activity_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.staff_activity_events TO authenticated;
GRANT ALL ON public.staff_activity_events TO service_role;

DROP POLICY IF EXISTS "staff_activity_events_select_owner" ON public.staff_activity_events;
CREATE POLICY "staff_activity_events_select_owner" ON public.staff_activity_events
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() = 'owner'
        AND store_id = public.get_user_store_id()
    );

-- -----------------------------------------------------------------------------
-- 2. CREATE STAFF AUTH SESSION + RECORD STAFF_LOGIN (SERVICE_ROLE ONLY)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_staff_auth_session(
    p_staff_member_id UUID,
    p_store_id UUID,
    p_token_hash TEXT,
    p_expires_at TIMESTAMPTZ,
    p_ip_address TEXT DEFAULT NULL,
    p_user_agent TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_clean_hash TEXT;
    v_staff RECORD;
    v_session_id UUID;
    v_now TIMESTAMPTZ;
BEGIN
    IF p_staff_member_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Staff member ID is required.';
    END IF;

    IF p_store_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Store ID is required.';
    END IF;

    v_clean_hash := pg_catalog.btrim(COALESCE(p_token_hash, ''));
    IF v_clean_hash = '' THEN
        RAISE EXCEPTION 'Validation error: Session token hash is required.';
    END IF;

    IF p_expires_at IS NULL THEN
        RAISE EXCEPTION 'Validation error: Session expiry timestamp is required.';
    END IF;

    SELECT id, store_id, full_name, cashier_code, is_active
    INTO v_staff
    FROM public.staff_members
    WHERE id = p_staff_member_id;

    IF NOT FOUND OR NOT COALESCE(v_staff.is_active, false) THEN
        RAISE EXCEPTION 'Unauthorized: Active staff member is required.';
    END IF;

    IF v_staff.store_id IS DISTINCT FROM p_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Staff member does not belong to specified store.';
    END IF;

    v_now := pg_catalog.clock_timestamp();
    v_session_id := gen_random_uuid();

    INSERT INTO public.staff_sessions (
        id,
        staff_member_id,
        store_id,
        token_hash,
        expires_at,
        ip_address,
        user_agent,
        last_seen_at,
        created_at
    ) VALUES (
        v_session_id,
        p_staff_member_id,
        p_store_id,
        v_clean_hash,
        p_expires_at,
        p_ip_address,
        p_user_agent,
        v_now,
        v_now
    );

    INSERT INTO public.staff_activity_events (
        id,
        store_id,
        staff_member_id,
        staff_session_id,
        billing_session_id,
        terminal_id,
        event_type,
        reason,
        metadata,
        created_at
    ) VALUES (
        gen_random_uuid(),
        p_store_id,
        p_staff_member_id,
        v_session_id,
        NULL,
        NULL,
        'STAFF_LOGIN',
        NULL,
        pg_catalog.jsonb_build_object(
            'staff_name', v_staff.full_name,
            'cashier_code', v_staff.cashier_code,
            'auth_type', 'staff_pin'
        ),
        v_now
    );

    RETURN pg_catalog.jsonb_build_object(
        'id', v_session_id,
        'expires_at', p_expires_at
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.create_staff_auth_session(UUID, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_staff_auth_session(UUID, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT)
    TO service_role;

-- -----------------------------------------------------------------------------
-- 3. STAFF PIN BILLING ACTIVATION: RECORD BILLING_SESSION_STARTED ON CREATE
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
    v_result JSONB;
BEGIN
    SELECT * INTO v_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    v_result := public.ensure_active_billing_session_internal(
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

    IF COALESCE((v_result->>'created')::BOOLEAN, false) THEN
        INSERT INTO public.staff_activity_events (
            id,
            store_id,
            staff_member_id,
            staff_session_id,
            billing_session_id,
            terminal_id,
            event_type,
            reason,
            metadata,
            created_at
        ) VALUES (
            gen_random_uuid(),
            (v_result->>'store_id')::UUID,
            v_session.staff_member_id,
            v_session.session_id,
            (v_result->>'session_id')::UUID,
            (v_result->>'terminal_id')::UUID,
            'BILLING_SESSION_STARTED',
            NULL,
            pg_catalog.jsonb_build_object(
                'staff_name', v_session.full_name,
                'cashier_code', v_session.cashier_code,
                'terminal_number', v_result->>'terminal_number',
                'auth_type', 'staff_pin',
                'activation_source', 'staff_pin_login'
            ),
            COALESCE((v_result->>'started_at')::TIMESTAMPTZ, pg_catalog.clock_timestamp())
        );
    END IF;

    RETURN v_result;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.ensure_active_billing_session_as_staff(TEXT, UUID)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_active_billing_session_as_staff(TEXT, UUID)
    TO service_role;

-- -----------------------------------------------------------------------------
-- 4. IDEMPOTENT STAFF LOGOUT + TERMINAL BILLING STOP (SERVICE_ROLE ONLY)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.logout_staff_session(
    p_session_token_hash TEXT,
    p_revoked_reason TEXT DEFAULT 'USER_LOGOUT',
    p_stop_reason TEXT DEFAULT 'Staff logout',
    p_terminal_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_clean_hash TEXT;
    v_revoked_reason TEXT;
    v_stop_reason TEXT;
    v_staff_session_id UUID;
    v_staff_session RECORD;
    v_staff_member RECORD;
    v_resolved_terminal_id UUID := NULL;
    v_terminal RECORD;
    v_active_session RECORD;
    v_session_staff RECORD;
    v_session_staff_name TEXT := NULL;
    v_session_cashier_code TEXT := NULL;
    v_stop_now TIMESTAMPTZ := NULL;
    v_logout_now TIMESTAMPTZ;
    v_order_count INT := 0;
    v_sales_total BIGINT := 0;
    v_billing_stopped BOOLEAN := false;
    v_stopped_billing_session_id UUID := NULL;
    v_valid_terminal_id UUID := NULL;
BEGIN
    v_clean_hash := pg_catalog.btrim(COALESCE(p_session_token_hash, ''));
    IF v_clean_hash = '' THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'idempotent', true,
            'logged_out', false,
            'billing_stopped', false,
            'staff_session_id', NULL,
            'billing_session_id', NULL,
            'terminal_id', NULL
        );
    END IF;

    -- Non-locking lookup of staff session ID before acquiring session lock
    SELECT id INTO v_staff_session_id
    FROM public.staff_sessions
    WHERE token_hash = v_clean_hash
    LIMIT 1;

    IF NOT FOUND OR v_staff_session_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'idempotent', true,
            'logged_out', false,
            'billing_stopped', false,
            'staff_session_id', NULL,
            'billing_session_id', NULL,
            'terminal_id', NULL
        );
    END IF;

    -- Serialize concurrent logout calls for the same staff authentication session
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('staff_session_' || v_staff_session_id::TEXT)
    );

    SELECT id, staff_member_id, store_id, expires_at, revoked_at
    INTO v_staff_session
    FROM public.staff_sessions
    WHERE id = v_staff_session_id
    FOR UPDATE;

    -- Strict idempotency: already-revoked staff session produces zero writes and zero duplicate events
    IF NOT FOUND OR v_staff_session.revoked_at IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'idempotent', true,
            'logged_out', false,
            'already_revoked', true,
            'billing_stopped', false,
            'staff_session_id', v_staff_session_id,
            'billing_session_id', NULL,
            'terminal_id', NULL
        );
    END IF;

    SELECT id, full_name, cashier_code
    INTO v_staff_member
    FROM public.staff_members
    WHERE id = v_staff_session.staff_member_id;

    v_revoked_reason := COALESCE(
        nullif(pg_catalog.btrim(COALESCE(p_revoked_reason, '')), ''),
        'USER_LOGOUT'
    );
    v_stop_reason := COALESCE(
        nullif(pg_catalog.btrim(COALESCE(p_stop_reason, '')), ''),
        'Staff logout'
    );

    -- Non-locking deterministic terminal lookup BEFORE Level 3 advisory lock
    IF p_terminal_id IS NOT NULL THEN
        v_resolved_terminal_id := p_terminal_id;
    ELSE
        SELECT id INTO v_resolved_terminal_id
        FROM public.terminals
        WHERE store_id = v_staff_session.store_id
        ORDER BY created_at ASC, id ASC
        LIMIT 1;
    END IF;

    IF v_resolved_terminal_id IS NOT NULL THEN
        -- Level 3: Terminal advisory lock FIRST
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtext('billing_session_terminal_' || v_resolved_terminal_id::TEXT)
        );

        -- Level 4: Terminal row lock + strict store scoping
        SELECT id, store_id, terminal_number
        INTO v_terminal
        FROM public.terminals
        WHERE id = v_resolved_terminal_id
        FOR UPDATE;

        IF FOUND AND v_terminal.store_id = v_staff_session.store_id THEN
            v_valid_terminal_id := v_terminal.id;

            -- Level 5: Lock active billing session for this terminal if present
            SELECT *
            INTO v_active_session
            FROM public.billing_sessions
            WHERE terminal_id = v_terminal.id
              AND status = 'ACTIVE'
            FOR UPDATE;

            IF FOUND THEN
                IF v_active_session.staff_member_id IS NOT NULL THEN
                    SELECT full_name, cashier_code
                    INTO v_session_staff
                    FROM public.staff_members
                    WHERE id = v_active_session.staff_member_id;

                    IF FOUND THEN
                        v_session_staff_name := v_session_staff.full_name;
                        v_session_cashier_code := v_session_staff.cashier_code;
                    END IF;
                END IF;

                v_stop_now := GREATEST(pg_catalog.clock_timestamp(), v_active_session.started_at);

                UPDATE public.billing_sessions
                SET status = 'STOPPED',
                    stopped_at = v_stop_now,
                    stopped_by = NULL,
                    stopped_by_staff_member_id = v_staff_session.staff_member_id,
                    stop_reason = v_stop_reason,
                    updated_at = v_stop_now
                WHERE id = v_active_session.id;

                SELECT COALESCE(COUNT(*), 0)::INT, COALESCE(SUM(total_paise), 0)::BIGINT
                INTO v_order_count, v_sales_total
                FROM public.orders
                WHERE billing_session_id = v_active_session.id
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
                    v_active_session.id,
                    v_active_session.store_id,
                    v_active_session.terminal_id,
                    'SESSION_STOPPED',
                    NULL,
                    v_staff_session.staff_member_id,
                    v_stop_reason,
                    pg_catalog.jsonb_build_object(
                        'actor_name', v_staff_member.full_name,
                        'staff_name', COALESCE(v_session_staff_name, v_staff_member.full_name),
                        'cashier_code', COALESCE(v_session_cashier_code, v_staff_member.cashier_code),
                        'terminal_number', v_terminal.terminal_number,
                        'duration_seconds', EXTRACT(EPOCH FROM (v_stop_now - v_active_session.started_at))::INT,
                        'order_count', v_order_count,
                        'sales_total_paise', v_sales_total,
                        'auth_type', 'staff_pin',
                        'stop_source', 'staff_logout'
                    ),
                    v_stop_now
                );

                INSERT INTO public.staff_activity_events (
                    id,
                    store_id,
                    staff_member_id,
                    staff_session_id,
                    billing_session_id,
                    terminal_id,
                    event_type,
                    reason,
                    metadata,
                    created_at
                ) VALUES (
                    gen_random_uuid(),
                    v_active_session.store_id,
                    v_staff_session.staff_member_id,
                    v_staff_session.id,
                    v_active_session.id,
                    v_active_session.terminal_id,
                    'BILLING_SESSION_STOPPED',
                    v_stop_reason,
                    pg_catalog.jsonb_build_object(
                        'staff_name', v_staff_member.full_name,
                        'cashier_code', v_staff_member.cashier_code,
                        'terminal_number', v_terminal.terminal_number,
                        'duration_seconds', EXTRACT(EPOCH FROM (v_stop_now - v_active_session.started_at))::INT,
                        'order_count', v_order_count,
                        'sales_total_paise', v_sales_total,
                        'auth_type', 'staff_pin',
                        'stop_source', 'staff_logout'
                    ),
                    v_stop_now
                );

                PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
                UPDATE public.terminals
                SET last_synced_at = v_stop_now
                WHERE id = v_terminal.id
                  AND store_id = v_staff_session.store_id;
                PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

                v_billing_stopped := true;
                v_stopped_billing_session_id := v_active_session.id;
            END IF;
        END IF;
    END IF;

    v_logout_now := pg_catalog.clock_timestamp();

    UPDATE public.staff_sessions
    SET revoked_at = v_logout_now,
        revoked_reason = v_revoked_reason
    WHERE id = v_staff_session.id;

    INSERT INTO public.staff_activity_events (
        id,
        store_id,
        staff_member_id,
        staff_session_id,
        billing_session_id,
        terminal_id,
        event_type,
        reason,
        metadata,
        created_at
    ) VALUES (
        gen_random_uuid(),
        v_staff_session.store_id,
        v_staff_session.staff_member_id,
        v_staff_session.id,
        v_stopped_billing_session_id,
        v_valid_terminal_id,
        'STAFF_LOGOUT',
        v_revoked_reason,
        pg_catalog.jsonb_build_object(
            'staff_name', v_staff_member.full_name,
            'cashier_code', v_staff_member.cashier_code,
            'auth_type', 'staff_pin',
            'billing_session_stopped', v_billing_stopped
        ),
        v_logout_now
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'idempotent', false,
        'logged_out', true,
        'billing_stopped', v_billing_stopped,
        'staff_session_id', v_staff_session.id,
        'billing_session_id', v_stopped_billing_session_id,
        'terminal_id', v_valid_terminal_id,
        'stopped_at', v_stop_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.logout_staff_session(TEXT, TEXT, TEXT, UUID)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.logout_staff_session(TEXT, TEXT, TEXT, UUID)
    TO service_role;
