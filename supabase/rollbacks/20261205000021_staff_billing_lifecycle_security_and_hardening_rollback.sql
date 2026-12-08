-- =============================================================================
-- ROLLBACK FOR MIGRATION 21:
-- STAFF BILLING LIFECYCLE SECURITY & CONCURRENCY HARDENING
-- Rollback Script: 20261205000021_staff_billing_lifecycle_security_and_hardening_rollback.sql
--
-- Scope:
--   1. Drops statement-level TRUNCATE trigger on public.staff_activity_events.
--   2. Restores Migration 20 definitions of public.logout_staff_session(...)
--      and Migration 12 definition of public.assert_valid_staff_session(...).
--   3. Restores Migration 20 grants on public.staff_activity_events.
--
-- Safety & Non-Destructive Guarantees:
--   - Never drops public.staff_activity_events or deletes historical audit rows,
--     billing_sessions, billing_session_events, staff_sessions, orders, or z_reports.
--   - Preserves SECURITY DEFINER, SET search_path = '', RLS policies, row-level
--     immutability triggers, and NO REFUNDS protections.
--   - Idempotent: safe to run repeatedly before re-applying Migration 21.
-- =============================================================================

DROP TRIGGER IF EXISTS trg_staff_activity_events_prevent_truncate ON public.staff_activity_events;

REVOKE ALL ON public.staff_activity_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.staff_activity_events TO authenticated;
GRANT ALL ON public.staff_activity_events TO service_role;

-- -----------------------------------------------------------------------------
-- RESTORE M12 assert_valid_staff_session()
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
BEGIN
    v_clean_hash := pg_catalog.btrim(COALESCE(p_session_token_hash, ''));
    IF v_clean_hash = '' THEN
        RAISE EXCEPTION 'Unauthorized: Staff session is invalid, expired, or revoked.';
    END IF;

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
       OR v_row.expires_at <= pg_catalog.now()
       OR NOT COALESCE(v_row.staff_is_active, false)
       OR v_row.staff_store_id IS NULL
       OR v_row.staff_store_id IS DISTINCT FROM v_row.store_id THEN
        RAISE EXCEPTION 'Unauthorized: Staff session is invalid, expired, or revoked.';
    END IF;

    UPDATE public.staff_sessions
    SET last_seen_at = pg_catalog.now()
    WHERE id = v_row.session_id;

    session_id := v_row.session_id;
    staff_member_id := v_row.staff_member_id;
    store_id := v_row.store_id;
    full_name := v_row.full_name;
    cashier_code := v_row.cashier_code;
    expires_at := v_row.expires_at;
    RETURN NEXT;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.assert_valid_staff_session(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_valid_staff_session(TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- RESTORE M20 logout_staff_session()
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

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('staff_session_' || v_staff_session_id::TEXT)
    );

    SELECT id, staff_member_id, store_id, expires_at, revoked_at
    INTO v_staff_session
    FROM public.staff_sessions
    WHERE id = v_staff_session_id
    FOR UPDATE;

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
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtext('billing_session_terminal_' || v_resolved_terminal_id::TEXT)
        );

        SELECT id, store_id, terminal_number
        INTO v_terminal
        FROM public.terminals
        WHERE id = v_resolved_terminal_id
        FOR UPDATE;

        IF FOUND AND v_terminal.store_id = v_staff_session.store_id THEN
            v_valid_terminal_id := v_terminal.id;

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
                    id, session_id, store_id, terminal_id, event_type,
                    actor_id, staff_member_id, reason, metadata, created_at
                ) VALUES (
                    gen_random_uuid(), v_active_session.id, v_active_session.store_id,
                    v_active_session.terminal_id, 'SESSION_STOPPED', NULL,
                    v_staff_session.staff_member_id, v_stop_reason,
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
                    id, store_id, staff_member_id, staff_session_id,
                    billing_session_id, terminal_id, event_type, reason, metadata, created_at
                ) VALUES (
                    gen_random_uuid(), v_active_session.store_id, v_staff_session.staff_member_id,
                    v_staff_session.id, v_active_session.id, v_active_session.terminal_id,
                    'BILLING_SESSION_STOPPED', v_stop_reason,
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
        id, store_id, staff_member_id, staff_session_id,
        billing_session_id, terminal_id, event_type, reason, metadata, created_at
    ) VALUES (
        gen_random_uuid(), v_staff_session.store_id, v_staff_session.staff_member_id,
        v_staff_session.id, v_stopped_billing_session_id, v_valid_terminal_id,
        'STAFF_LOGOUT', v_revoked_reason,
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
