-- =============================================================================
-- EVERYTIME CREAMERY — STAFF BILLING LIFECYCLE SECURITY & CONCURRENCY HARDENING (MIGRATION 21)
-- Migration: 20261205000021_staff_billing_lifecycle_security_and_hardening.sql
--
-- Scope (forward-only hardening on top of Migration 20):
--   1. public.staff_activity_events least-privilege & TRUNCATE protection:
--      - Revoke unnecessary privileges (UPDATE, DELETE, TRUNCATE, REFERENCES,
--        TRIGGER) from PUBLIC, anon, authenticated, and service_role.
--      - Retain strictly SELECT for authenticated (RLS-scoped to active store
--        Owners) and strictly SELECT, INSERT for service_role.
--      - Add statement-level BEFORE TRUNCATE trigger
--        trg_staff_activity_events_prevent_truncate calling
--        public.prevent_staff_activity_event_mutations() so TRUNCATE is blocked
--        even for privileged roles/table owner.
--   2. Harden public.assert_valid_staff_session(TEXT):
--      - Prevent READ COMMITTED race condition against concurrent
--        logout_staff_session(): require revoked_at IS NULL AND
--        expires_at > clock_timestamp() on the UPDATE ... WHERE clause so a
--        concurrent request unblocking after logout immediately fails
--        authorization instead of activating billing on a revoked session.
--   3. Harden public.logout_staff_session(TEXT, TEXT, TEXT, UUID):
--      - Belt-and-suspenders store scoping on billing_sessions lock & update.
--      - Deterministic audit timestamp ordering (STAFF_LOGOUT created_at strictly
--        >= / after BILLING_SESSION_STOPPED created_at when billing stops).
--      - Preserve canonical Global Lock DAG order and strict idempotency.
--
-- Invariants preserved:
--   - SECURITY DEFINER + SET search_path = '' on all functions.
--   - Historical staff_activity_events, billing_sessions, billing_session_events,
--     orders, and staff_sessions remain untouched.
--   - Owner login, Owner logout, and Owner Daily Closure remain unchanged.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. LEAST-PRIVILEGE GRANTS & STATEMENT-LEVEL TRUNCATE PROTECTION
-- -----------------------------------------------------------------------------

REVOKE ALL ON public.staff_activity_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.staff_activity_events TO authenticated;
GRANT SELECT, INSERT ON public.staff_activity_events TO service_role;

DROP TRIGGER IF EXISTS trg_staff_activity_events_prevent_truncate ON public.staff_activity_events;
CREATE TRIGGER trg_staff_activity_events_prevent_truncate
    BEFORE TRUNCATE ON public.staff_activity_events
    FOR EACH STATEMENT
    EXECUTE PROCEDURE public.prevent_staff_activity_event_mutations();

-- -----------------------------------------------------------------------------
-- 2. CONCURRENCY-SAFE STAFF SESSION ASSERTION (BLOCKS REVOCATION RACE)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.assert_valid_staff_session(
    p_session_token_hash TEXT
)
RETURNS TABLE (
    session_id UUID,
    staff_member_id UUID,
    store_id UUID,
    full_name TEXT,
    cashier_code TEXT,
    expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_clean_hash TEXT;
    v_row RECORD;
    v_now TIMESTAMPTZ;
BEGIN
    v_clean_hash := pg_catalog.btrim(COALESCE(p_session_token_hash, ''));
    IF v_clean_hash = '' THEN
        RAISE EXCEPTION 'Unauthorized: Staff session is invalid, expired, or revoked.';
    END IF;

    v_now := pg_catalog.clock_timestamp();

    SELECT
        ss.id AS session_id,
        ss.staff_member_id AS staff_member_id,
        ss.store_id AS store_id,
        sm.full_name AS full_name,
        sm.cashier_code AS cashier_code,
        ss.expires_at AS expires_at,
        ss.revoked_at AS revoked_at,
        sm.is_active AS staff_is_active,
        sm.store_id AS staff_store_id
    INTO v_row
    FROM public.staff_sessions ss
    JOIN public.staff_members sm ON sm.id = ss.staff_member_id
    WHERE ss.token_hash = v_clean_hash
    LIMIT 1;

    IF NOT FOUND
       OR v_row.revoked_at IS NOT NULL
       OR v_row.expires_at <= v_now
       OR NOT COALESCE(v_row.staff_is_active, false)
       OR v_row.staff_store_id IS NULL
       OR v_row.staff_store_id IS DISTINCT FROM v_row.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Staff session is invalid, expired, or revoked.';
    END IF;

    -- Re-verify revoked_at IS NULL and expires_at > clock_timestamp() on the row-locked
    -- UPDATE so any concurrent logout_staff_session() that commits while this
    -- statement was waiting immediately fails authorization instead of proceeding.
    v_now := pg_catalog.clock_timestamp();
    UPDATE public.staff_sessions AS ss
    SET last_seen_at = v_now
    WHERE ss.id = v_row.session_id
      AND ss.revoked_at IS NULL
      AND ss.expires_at > v_now;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unauthorized: Staff session is invalid, expired, or revoked.';
    END IF;

    session_id := v_row.session_id;
    staff_member_id := v_row.staff_member_id;
    store_id := v_row.store_id;
    full_name := v_row.full_name;
    cashier_code := v_row.cashier_code;
    expires_at := v_row.expires_at;
    RETURN NEXT;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.assert_valid_staff_session(TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_valid_staff_session(TEXT)
    TO service_role;

-- -----------------------------------------------------------------------------
-- 3. HARDENED IDEMPOTENT STAFF LOGOUT + TERMINAL BILLING STOP (SERVICE_ROLE ONLY)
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

    SELECT id, staff_member_id, store_id, expires_at, revoked_at, created_at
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

    -- Non-locking deterministic primary terminal lookup BEFORE Level 3 advisory lock
    -- (identical policy to ensure_active_billing_session_internal)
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

            -- Level 5: Lock active billing session for this exact store & terminal if present
            SELECT *
            INTO v_active_session
            FROM public.billing_sessions
            WHERE terminal_id = v_terminal.id
              AND store_id = v_staff_session.store_id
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
                WHERE id = v_active_session.id
                  AND store_id = v_staff_session.store_id;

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

    -- Ensure STAFF_LOGOUT timestamp is strictly after BILLING_SESSION_STOPPED when billing stopped
    IF v_stop_now IS NOT NULL THEN
        v_logout_now := GREATEST(pg_catalog.clock_timestamp(), v_stop_now + INTERVAL '1 microsecond');
    ELSE
        v_logout_now := GREATEST(pg_catalog.clock_timestamp(), v_staff_session.created_at);
    END IF;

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
