-- =============================================================================
-- ROLLBACK FOR MIGRATION 20:
-- STAFF LOGIN/LOGOUT BILLING LIFECYCLE
-- Rollback Script: 20261204000020_staff_login_logout_billing_lifecycle_rollback.sql
--
-- Scope:
--   1. Drops Migration 20 RPCs:
--      - public.logout_staff_session(TEXT, TEXT, TEXT, UUID)
--      - public.create_staff_auth_session(UUID, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT)
--   2. Restores exact Migration 19 definition and grants of:
--      - public.ensure_active_billing_session_as_staff(TEXT, UUID)
--
-- Safety & Non-Destructive Guarantees:
--   - Never drops public.staff_activity_events or deletes historical audit rows,
--     billing_sessions, billing_session_events, staff_sessions, orders, or z_reports.
--   - Preserves SECURITY DEFINER, SET search_path = '', RLS policies, immutability
--     triggers, and NO REFUNDS protections.
--   - Idempotent: safe to run repeatedly before re-applying Migration 20.
-- =============================================================================

DROP FUNCTION IF EXISTS public.logout_staff_session(TEXT, TEXT, TEXT, UUID);
DROP FUNCTION IF EXISTS public.create_staff_auth_session(UUID, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT);

-- -----------------------------------------------------------------------------
-- RESTORE M19 ensure_active_billing_session_as_staff()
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

REVOKE EXECUTE ON FUNCTION public.ensure_active_billing_session_as_staff(TEXT, UUID)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_active_billing_session_as_staff(TEXT, UUID)
    TO service_role;
