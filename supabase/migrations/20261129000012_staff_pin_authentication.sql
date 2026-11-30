-- =============================================================================
-- EVERYTIME CREAMERY — STAFF EMPLOYEE CODE + PIN AUTHENTICATION (MIGRATION 12)
-- Migration: 20261129000012_staff_pin_authentication.sql
-- Status: REVIEW DRAFT — PENDING USER APPROVAL (DO NOT EXECUTE ON LIVE DB)
--
-- Scope:
--   1. Extend public.staff_members with scrypt PIN hash, lockout, and timestamps.
--   2. Enforce column-level ACLs so pin_hash, failed_pin_attempts, and locked_until
--      cannot be selected or modified by anon or ordinary authenticated clients.
--   3. Create public.staff_sessions (SHA-256 token_hash only, expiration, revocation)
--      and public.staff_auth_attempts (persistent rate-limiting log).
--   4. Automatically revoke active staff sessions when a staff member is deactivated,
--      reassigned to another store, or has their PIN changed.
--   5. Owner-only RPC public.set_staff_member_pin() for secure PIN management.
--   6. Support PIN-authenticated staff_member_id as a first-class POS actor in
--      billing_sessions, billing_session_events, orders, delayed_offline_orders,
--      and delayed_offline_order_events while preserving all financial immutability.
--   7. Provide service_role-only SECURITY DEFINER RPCs for staff session verification,
--      manual billing session control, terminal status, and POS checkout.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. EXTEND public.staff_members WITH PIN AUTHENTICATION & LOCKOUT METADATA
-- -----------------------------------------------------------------------------

ALTER TABLE public.staff_members
    ADD COLUMN IF NOT EXISTS pin_hash TEXT,
    ADD COLUMN IF NOT EXISTS pin_updated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS failed_pin_attempts INT NOT NULL DEFAULT 0 CHECK (failed_pin_attempts >= 0),
    ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

-- Column-level ACLs: pin_hash, failed_pin_attempts, and locked_until are strictly
-- hidden from PUBLIC, anon, and authenticated (including owners).
-- Only service_role and SECURITY DEFINER server RPCs may read/write them.
REVOKE ALL ON public.staff_members FROM PUBLIC, anon, authenticated;
GRANT SELECT (
    id,
    full_name,
    email,
    phone,
    store_id,
    cashier_code,
    is_active,
    pin_updated_at,
    last_login_at,
    created_at,
    updated_at
) ON public.staff_members TO authenticated;
GRANT INSERT (
    id,
    full_name,
    email,
    phone,
    store_id,
    cashier_code,
    is_active,
    created_at,
    updated_at
) ON public.staff_members TO authenticated;
GRANT UPDATE (
    full_name,
    email,
    phone,
    store_id,
    cashier_code,
    is_active,
    updated_at
) ON public.staff_members TO authenticated;
GRANT ALL ON public.staff_members TO service_role;

-- -----------------------------------------------------------------------------
-- 2. OPAQUE STAFF SESSIONS & AUTHENTICATION RATE-LIMIT LOGS
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.staff_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    staff_member_id UUID NOT NULL REFERENCES public.staff_members(id) ON DELETE RESTRICT,
    store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    revoked_reason TEXT,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    ip_address TEXT,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_staff_sessions_staff_active
    ON public.staff_sessions (staff_member_id)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_staff_sessions_expires_at
    ON public.staff_sessions (expires_at);

ALTER TABLE public.staff_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.staff_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.staff_sessions TO service_role;

CREATE TABLE IF NOT EXISTS public.staff_auth_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    identifier TEXT NOT NULL,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    succeeded BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_staff_auth_attempts_identifier_time
    ON public.staff_auth_attempts (identifier, attempted_at DESC);

ALTER TABLE public.staff_auth_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.staff_auth_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.staff_auth_attempts TO service_role;

-- -----------------------------------------------------------------------------
-- 3. AUTO-REVOCATION TRIGGER ON STAFF DEACTIVATION, STORE CHANGE, OR PIN RESET
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.trg_revoke_staff_sessions_on_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_reason TEXT;
BEGIN
    IF (OLD.is_active = true AND NEW.is_active = false) THEN
        v_reason := 'STAFF_DEACTIVATED';
    ELSIF OLD.store_id IS DISTINCT FROM NEW.store_id THEN
        v_reason := 'STORE_REASSIGNED';
    ELSIF OLD.pin_hash IS DISTINCT FROM NEW.pin_hash THEN
        v_reason := 'PIN_CHANGED';
    ELSE
        RETURN NEW;
    END IF;

    UPDATE public.staff_sessions
    SET revoked_at = pg_catalog.now(),
        revoked_reason = COALESCE(revoked_reason, v_reason)
    WHERE staff_member_id = NEW.id
      AND revoked_at IS NULL;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_revoke_staff_sessions_on_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_revoke_staff_sessions_on_status_change ON public.staff_members;
CREATE TRIGGER trg_revoke_staff_sessions_on_status_change
    AFTER UPDATE ON public.staff_members
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_revoke_staff_sessions_on_update();

-- -----------------------------------------------------------------------------
-- 4. OWNER-ONLY RPC TO INITIALIZE OR ROTATE A STAFF MEMBER'S PIN HASH
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_staff_member_pin(
    p_staff_member_id UUID,
    p_pin_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT;
    v_actor_id UUID;
    v_actor_role TEXT;
    v_now TIMESTAMPTZ;
    v_updated_id UUID;
BEGIN
    v_jwt_role := (SELECT auth.role());
    v_actor_id := (SELECT auth.uid());

    IF v_jwt_role IS DISTINCT FROM 'service_role' AND NOT (v_jwt_role IS NULL AND v_actor_id IS NULL) THEN
        IF v_actor_id IS NULL OR v_jwt_role IS DISTINCT FROM 'authenticated' THEN
            RAISE EXCEPTION 'Unauthorized: Owner authentication required to set staff PIN.';
        END IF;

        SELECT role INTO v_actor_role
        FROM public.profiles
        WHERE id = v_actor_id
          AND is_active = true;

        IF v_actor_role IS DISTINCT FROM 'owner' THEN
            RAISE EXCEPTION 'Forbidden: Only active owners can set or change staff PINs.';
        END IF;
    END IF;

    IF p_staff_member_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Staff member ID is required.';
    END IF;

    IF p_pin_hash IS NULL
       OR pg_catalog.char_length(pg_catalog.btrim(p_pin_hash)) < 60
       OR p_pin_hash !~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[0-9a-f]+\$[0-9a-f]+$' THEN
        RAISE EXCEPTION 'Validation error: Invalid PIN hash format.';
    END IF;

    v_now := pg_catalog.now();

    UPDATE public.staff_members
    SET pin_hash = p_pin_hash,
        pin_updated_at = v_now,
        failed_pin_attempts = 0,
        locked_until = NULL,
        updated_at = v_now
    WHERE id = p_staff_member_id
    RETURNING id INTO v_updated_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Staff member % does not exist.', p_staff_member_id;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'staff_member_id', v_updated_id,
        'pin_updated_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.set_staff_member_pin(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_staff_member_pin(UUID, TEXT) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. ALLOW PIN-AUTHENTICATED staff_member_id AS FIRST-CLASS POS ACTOR
-- -----------------------------------------------------------------------------

-- 5A. billing_sessions
ALTER TABLE public.billing_sessions
    ALTER COLUMN started_by DROP NOT NULL;

ALTER TABLE public.billing_sessions
    ADD COLUMN IF NOT EXISTS stopped_by_staff_member_id UUID REFERENCES public.staff_members(id) ON DELETE RESTRICT;

ALTER TABLE public.billing_sessions
    DROP CONSTRAINT IF EXISTS chk_billing_sessions_starter_present;
ALTER TABLE public.billing_sessions
    ADD CONSTRAINT chk_billing_sessions_starter_present CHECK (
        started_by IS NOT NULL OR staff_member_id IS NOT NULL
    );

ALTER TABLE public.billing_sessions
    DROP CONSTRAINT IF EXISTS chk_stopped_at_valid;
ALTER TABLE public.billing_sessions
    ADD CONSTRAINT chk_stopped_at_valid CHECK (
        (
            status = 'ACTIVE'
            AND stopped_at IS NULL
            AND stopped_by IS NULL
            AND stopped_by_staff_member_id IS NULL
        )
        OR
        (
            status = 'STOPPED'
            AND stopped_at IS NOT NULL
            AND (stopped_by IS NOT NULL OR stopped_by_staff_member_id IS NOT NULL)
            AND stopped_at >= started_at
        )
    );

-- 5B. billing_session_events
ALTER TABLE public.billing_session_events
    ALTER COLUMN actor_id DROP NOT NULL;

ALTER TABLE public.billing_session_events
    DROP CONSTRAINT IF EXISTS chk_billing_events_actor_present;
ALTER TABLE public.billing_session_events
    ADD CONSTRAINT chk_billing_events_actor_present CHECK (
        actor_id IS NOT NULL OR staff_member_id IS NOT NULL
    );

-- 5C. orders integrity trigger (require cashier_id OR staff_member_id, keep immutability)
CREATE OR REPLACE FUNCTION public.trg_protect_orders_financial_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    jwt_role TEXT;
    user_id UUID;
    caller_role TEXT;
    current_paid BIGINT;
BEGIN
    jwt_role := (SELECT auth.role());
    user_id := (SELECT auth.uid());

    IF TG_OP = 'INSERT' THEN
        IF NEW.cashier_id IS NULL AND NEW.staff_member_id IS NULL THEN
            RAISE EXCEPTION 'Validation error: cashier_id or staff_member_id is required and cannot both be null.';
        END IF;

        IF jwt_role = 'authenticated' AND user_id IS NOT NULL THEN
            caller_role := public.get_user_role();
            IF caller_role = 'staff' AND NEW.cashier_id IS DISTINCT FROM user_id THEN
                RAISE EXCEPTION 'Unauthorized: Staff cannot create orders on behalf of another cashier.';
            END IF;
        END IF;

        IF NEW.status IN ('CANCELLED', 'VOID') THEN
            IF nullif(pg_catalog.btrim(COALESCE(NEW.cancelled_reason, '')), '') IS NULL THEN
                RAISE EXCEPTION 'Validation error: Cancellation or void reason is mandatory.';
            END IF;

            IF jwt_role IN ('authenticated', 'anon') THEN
                IF user_id IS NULL THEN
                    RAISE EXCEPTION 'Unauthorized: Order cancellation requires an authenticated actor.';
                END IF;
                NEW.cancelled_by := user_id;
            END IF;

            NEW.cancelled_at := pg_catalog.now();
        END IF;

        RETURN NEW;
    END IF;

    -- TG_OP = 'UPDATE'
    IF OLD.status = 'COMPLETED' THEN
        IF OLD.status IS DISTINCT FROM NEW.status THEN
            RAISE EXCEPTION 'Financial audit violation: Completed orders cannot change status to %.', NEW.status;
        END IF;

        IF OLD.id IS DISTINCT FROM NEW.id
           OR OLD.store_id IS DISTINCT FROM NEW.store_id
           OR OLD.terminal_id IS DISTINCT FROM NEW.terminal_id
           OR OLD.cashier_id IS DISTINCT FROM NEW.cashier_id
           OR OLD.billing_session_id IS DISTINCT FROM NEW.billing_session_id
           OR OLD.staff_member_id IS DISTINCT FROM NEW.staff_member_id
           OR OLD.shift_id IS DISTINCT FROM NEW.shift_id
           OR OLD.token_terminal IS DISTINCT FROM NEW.token_terminal
           OR OLD.token_seq IS DISTINCT FROM NEW.token_seq
           OR OLD.subtotal_paise IS DISTINCT FROM NEW.subtotal_paise
           OR OLD.discount_paise IS DISTINCT FROM NEW.discount_paise
           OR OLD.discount_type IS DISTINCT FROM NEW.discount_type
           OR OLD.discount_reason IS DISTINCT FROM NEW.discount_reason
           OR OLD.discount_approved_by IS DISTINCT FROM NEW.discount_approved_by
           OR OLD.tax_paise IS DISTINCT FROM NEW.tax_paise
           OR OLD.cgst_paise IS DISTINCT FROM NEW.cgst_paise
           OR OLD.sgst_paise IS DISTINCT FROM NEW.sgst_paise
           OR OLD.total_paise IS DISTINCT FROM NEW.total_paise
           OR OLD.client_completed_at IS DISTINCT FROM NEW.client_completed_at
           OR OLD.server_received_at IS DISTINCT FROM NEW.server_received_at
           OR OLD.business_date IS DISTINCT FROM NEW.business_date
           OR OLD.cancelled_reason IS DISTINCT FROM NEW.cancelled_reason
           OR OLD.cancelled_by IS DISTINCT FROM NEW.cancelled_by
           OR OLD.cancelled_at IS DISTINCT FROM NEW.cancelled_at THEN
            RAISE EXCEPTION 'Financial audit violation: Finalized order totals and core attributes are immutable after completion.';
        END IF;

        RETURN NEW;
    END IF;

    IF OLD.status IN ('CANCELLED', 'VOID') THEN
        RAISE EXCEPTION 'Financial audit violation: Cancelled or voided orders are immutable.';
    END IF;

    SELECT COALESCE(SUM(amount_paise), 0) INTO current_paid
    FROM public.payments
    WHERE order_id = OLD.id;

    IF NEW.status IN ('CANCELLED', 'VOID') THEN
        IF current_paid > 0 THEN
            RAISE EXCEPTION 'Financial audit violation: Only unpaid orders can be cancelled or voided.';
        END IF;

        IF nullif(pg_catalog.btrim(COALESCE(NEW.cancelled_reason, '')), '') IS NULL THEN
            RAISE EXCEPTION 'Validation error: Cancellation or void reason is mandatory.';
        END IF;

        IF jwt_role IN ('authenticated', 'anon') THEN
            IF user_id IS NULL THEN
                RAISE EXCEPTION 'Unauthorized: Order cancellation requires an authenticated actor.';
            END IF;
            NEW.cancelled_by := user_id;
        END IF;

        NEW.cancelled_at := pg_catalog.now();
        RETURN NEW;
    END IF;

    IF NEW.total_paise < current_paid THEN
        RAISE EXCEPTION 'Financial audit violation: Order total (% paise) cannot be less than recorded payments (% paise).',
            NEW.total_paise, current_paid;
    END IF;

    IF NEW.cashier_id IS NULL AND NEW.staff_member_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: cashier_id or staff_member_id is required and cannot both be null.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_protect_orders_financial_integrity() FROM PUBLIC, anon, authenticated;

-- 5D. delayed_offline_orders & delayed_offline_order_events
ALTER TABLE public.delayed_offline_orders
    ALTER COLUMN cashier_id DROP NOT NULL;

ALTER TABLE public.delayed_offline_orders
    DROP CONSTRAINT IF EXISTS chk_delayed_orders_actor_present;
ALTER TABLE public.delayed_offline_orders
    ADD CONSTRAINT chk_delayed_orders_actor_present CHECK (
        cashier_id IS NOT NULL OR staff_member_id IS NOT NULL
    );

ALTER TABLE public.delayed_offline_order_events
    ALTER COLUMN actor_id DROP NOT NULL;

ALTER TABLE public.delayed_offline_order_events
    ADD COLUMN IF NOT EXISTS staff_member_id UUID REFERENCES public.staff_members(id) ON DELETE RESTRICT;

ALTER TABLE public.delayed_offline_order_events
    DROP CONSTRAINT IF EXISTS chk_delayed_events_actor_present;
ALTER TABLE public.delayed_offline_order_events
    ADD CONSTRAINT chk_delayed_events_actor_present CHECK (
        actor_id IS NOT NULL OR staff_member_id IS NOT NULL
    );

-- -----------------------------------------------------------------------------
-- 6. SERVICE_ROLE-ONLY STAFF SESSION VERIFICATION & POS OPERATION RPCs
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

CREATE OR REPLACE FUNCTION public.verify_staff_session_token(
    p_session_token_hash TEXT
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

    RETURN pg_catalog.jsonb_build_object(
        'valid', true,
        'session_id', v_session.session_id,
        'staff_member_id', v_session.staff_member_id,
        'store_id', v_session.store_id,
        'full_name', v_session.full_name,
        'employee_code', v_session.cashier_code,
        'role', 'staff',
        'expires_at', v_session.expires_at
    );
EXCEPTION
    WHEN OTHERS THEN
        RETURN pg_catalog.jsonb_build_object('valid', false);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.verify_staff_session_token(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_staff_session_token(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.list_store_active_cashiers_as_staff(
    p_session_token_hash TEXT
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

    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'id', sm.id,
                'full_name', sm.full_name,
                'cashier_code', sm.cashier_code,
                'store_id', sm.store_id,
                'is_active', sm.is_active
            )
            ORDER BY sm.full_name ASC
        ),
        '[]'::jsonb
    )
    INTO v_result
    FROM public.staff_members sm
    WHERE sm.is_active = true
      AND sm.store_id = v_session.store_id;

    RETURN v_result;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.list_store_active_cashiers_as_staff(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_store_active_cashiers_as_staff(TEXT) TO service_role;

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
    v_terminal RECORD;
    v_existing_session RECORD;
    v_new_session_id UUID;
    v_now TIMESTAMPTZ;
BEGIN
    SELECT * INTO v_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    IF p_terminal_id IS NULL THEN
        SELECT id, store_id, terminal_number, device_name
        INTO v_terminal
        FROM public.terminals
        WHERE store_id = v_session.store_id
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: No terminal registered for store %.', v_session.store_id;
        END IF;
    ELSE
        SELECT id, store_id, terminal_number, device_name
        INTO v_terminal
        FROM public.terminals
        WHERE id = p_terminal_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Terminal % does not exist.', p_terminal_id;
        END IF;

        IF v_terminal.store_id IS DISTINCT FROM v_session.store_id THEN
            RAISE EXCEPTION 'Unauthorized: Terminal does not belong to assigned store.';
        END IF;
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('billing_session_terminal_' || v_terminal.id::text));

    SELECT id INTO v_existing_session
    FROM public.billing_sessions
    WHERE terminal_id = v_terminal.id
      AND status = 'ACTIVE'
    FOR UPDATE;

    IF FOUND THEN
        RAISE EXCEPTION 'Conflict: Terminal already has an active billing session (session_id: %).', v_existing_session.id;
    END IF;

    v_now := pg_catalog.now();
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
        v_session.store_id,
        v_terminal.id,
        v_session.staff_member_id,
        v_now,
        NULL,
        NULL,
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
        metadata
    ) VALUES (
        gen_random_uuid(),
        v_new_session_id,
        v_session.store_id,
        v_terminal.id,
        'SESSION_STARTED',
        NULL,
        v_session.staff_member_id,
        NULL,
        pg_catalog.jsonb_build_object(
            'actor_name', v_session.full_name,
            'staff_name', v_session.full_name,
            'cashier_code', v_session.cashier_code,
            'terminal_number', v_terminal.terminal_number,
            'auth_type', 'staff_pin'
        )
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

    SELECT * INTO v_session
    FROM public.billing_sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_session_id;
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('billing_session_terminal_' || v_session.terminal_id::text));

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

    v_now := pg_catalog.now();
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
        id,
        session_id,
        store_id,
        terminal_id,
        event_type,
        actor_id,
        staff_member_id,
        reason,
        metadata
    ) VALUES (
        gen_random_uuid(),
        p_session_id,
        v_session.store_id,
        v_session.terminal_id,
        'SESSION_STOPPED',
        NULL,
        v_staff_session.staff_member_id,
        v_reason,
        pg_catalog.jsonb_build_object(
            'actor_name', v_staff_session.full_name,
            'staff_name', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE v_staff_session.full_name END,
            'cashier_code', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE v_staff_session.cashier_code END,
            'duration_seconds', EXTRACT(EPOCH FROM (v_now - v_session.started_at))::INT,
            'order_count', v_order_count,
            'sales_total_paise', v_sales_total,
            'auth_type', 'staff_pin'
        )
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

CREATE OR REPLACE FUNCTION public.get_terminal_billing_status_as_staff(
    p_session_token_hash TEXT,
    p_terminal_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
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

    v_now := pg_catalog.now();

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_now
    WHERE id = v_terminal.id
      AND store_id = v_terminal.store_id;
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'false', true);

    SELECT id, name
    INTO v_store
    FROM public.stores
    WHERE id = v_terminal.store_id;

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
        'store', pg_catalog.jsonb_build_object(
            'id', v_store.id,
            'name', v_store.name
        ),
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
    -- 1. Verify staff session token and bind store + staff identity
    SELECT * INTO v_staff_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    v_store_id := v_staff_session.store_id;

    -- 2. Validate Order ID, Timestamp, Discount (< 100%) & Basic Payload Shape
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Order ID is required.';
    END IF;

    IF p_client_completed_at IS NOT NULL AND p_client_completed_at > (pg_catalog.now() + INTERVAL '15 minutes') THEN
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
            pg_catalog.jsonb_build_object(
                'method', v_pay_method,
                'amount_paise', v_pay_amount,
                'upi_utr', v_pay_utr
            )
        );
    END LOOP;

    -- 3. Serialize Concurrent Requests for the Same Order ID & Check Idempotency
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_order_id::text));

    SELECT * INTO v_existing_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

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

            v_server_now := pg_catalog.now();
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

        v_server_now := pg_catalog.now();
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

    -- 4. Validate Terminal Ownership & Lock Terminal
    IF p_terminal_id IS NULL THEN
        SELECT id, store_id INTO v_terminal
        FROM public.terminals
        WHERE store_id = v_store_id
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: No terminal registered for store %.', v_store_id;
        END IF;
    ELSE
        SELECT id, store_id INTO v_terminal
        FROM public.terminals
        WHERE id = p_terminal_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Terminal % does not exist.', p_terminal_id;
        END IF;

        IF v_terminal.store_id IS DISTINCT FROM v_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Terminal % does not belong to cashier''s assigned store.', p_terminal_id;
        END IF;
    END IF;

    -- 4B. Require & Validate Original Billing Session ID
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('billing_session_terminal_' || v_terminal.id::text));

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

        -- Anti-impersonation for live checkouts: authenticated PIN staff cannot spoof another cashier ID
        IF p_staff_member_id IS NOT NULL AND p_staff_member_id IS DISTINCT FROM v_staff_session.staff_member_id THEN
            RAISE EXCEPTION 'Unauthorized: Cashier impersonation denied.';
        END IF;

        v_resolved_staff_member_id := v_staff_session.staff_member_id;
    ELSIF v_billing_session.status = 'STOPPED' THEN
        -- Preserve original offline order cashier attribution if supplied, otherwise session/actor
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

    -- 5. Validate Items & Compute Authoritative Database Prices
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

        SELECT * INTO v_db_item
        FROM public.menu_items
        WHERE id = v_menu_item_id;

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
        FROM public.categories
        WHERE id = v_db_item.category_id;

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
                SELECT 1 FROM public.menu_variants
                WHERE menu_item_id = v_db_item.id
                  AND is_archived = false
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
            SELECT * INTO v_db_addon
            FROM public.menu_addons
            WHERE id = v_addon_id;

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

    -- 6. Authoritative Financial Calculations
    IF v_discount_basis_points > 0 THEN
        v_discount_paise := LEAST(
            v_subtotal_paise,
            GREATEST(0, (v_subtotal_paise * v_discount_basis_points + 5000) / 10000)
        );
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

    -- 8. Resolve Token Metadata & Business Date
    v_server_now := pg_catalog.now();
    v_completed_at := COALESCE(p_client_completed_at, v_server_now);
    v_business_date := COALESCE(p_business_date, (v_completed_at AT TIME ZONE 'UTC')::DATE);
    v_token_terminal := COALESCE(nullif(pg_catalog.btrim(p_token_terminal), ''), 'T1');

    -- 8B. STOPPED SESSION BRANCH — ROUTE TO DELAYED OFFLINE ORDER OWNER REVIEW
    IF v_billing_session.status = 'STOPPED' THEN
        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'true', true);

        INSERT INTO public.delayed_offline_orders (
            id,
            store_id,
            terminal_id,
            billing_session_id,
            cashier_id,
            staff_member_id,
            token_terminal,
            token_seq,
            subtotal_paise,
            discount_paise,
            discount_percent,
            discount_type,
            discount_reason,
            tax_paise,
            cgst_paise,
            sgst_paise,
            total_paise,
            items,
            payments,
            client_completed_at,
            client_timestamp_untrusted,
            business_date,
            server_received_at,
            review_status,
            created_at,
            updated_at
        ) VALUES (
            p_order_id,
            v_store_id,
            v_terminal.id,
            v_billing_session.id,
            NULL,
            v_resolved_staff_member_id,
            v_token_terminal,
            CASE WHEN p_token_seq IS NOT NULL AND p_token_seq > 0 THEN p_token_seq ELSE NULL END,
            v_subtotal_paise,
            v_discount_paise,
            v_discount_percent,
            v_discount_type,
            nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''),
            v_tax_paise,
            v_cgst_paise,
            v_sgst_paise,
            v_total_paise,
            v_resolved_items,
            v_normalized_payments,
            v_completed_at,
            true,
            v_business_date,
            v_server_now,
            'PENDING_REVIEW',
            v_server_now,
            v_server_now
        );

        INSERT INTO public.delayed_offline_order_events (
            id,
            delayed_order_id,
            store_id,
            terminal_id,
            billing_session_id,
            event_type,
            actor_id,
            staff_member_id,
            actor_role,
            reason,
            metadata,
            created_at
        ) VALUES (
            gen_random_uuid(),
            p_order_id,
            v_store_id,
            v_terminal.id,
            v_billing_session.id,
            'QUEUED_FOR_REVIEW',
            NULL,
            v_staff_session.staff_member_id,
            'staff',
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
        UPDATE public.terminals
        SET last_synced_at = v_server_now
        WHERE id = v_terminal.id
          AND store_id = v_store_id;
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

    -- 8C. ACTIVE SESSION BRANCH — RESOLVE SEQUENTIAL TOKEN NUMBER
    IF p_token_seq IS NOT NULL AND p_token_seq > 0 THEN
        IF EXISTS (
            SELECT 1 FROM public.orders
            WHERE terminal_id = v_terminal.id
              AND business_date = v_business_date
              AND token_seq = p_token_seq
        ) THEN
            SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
            FROM public.orders
            WHERE terminal_id = v_terminal.id
              AND business_date = v_business_date;
        ELSE
            v_token_seq := p_token_seq;
        END IF;
    ELSE
        SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
        FROM public.orders
        WHERE terminal_id = v_terminal.id
          AND business_date = v_business_date;
    END IF;

    -- 9. Atomic Insert: Orders -> Order Items -> Payments
    PERFORM pg_catalog.set_config('app.checkout_rpc', 'true', true);

    INSERT INTO public.orders (
        id,
        store_id,
        terminal_id,
        cashier_id,
        billing_session_id,
        staff_member_id,
        token_terminal,
        token_seq,
        status,
        subtotal_paise,
        discount_paise,
        discount_type,
        discount_reason,
        discount_approved_by,
        tax_paise,
        cgst_paise,
        sgst_paise,
        total_paise,
        client_completed_at,
        business_date
    ) VALUES (
        p_order_id,
        v_store_id,
        v_terminal.id,
        NULL,
        v_billing_session.id,
        v_resolved_staff_member_id,
        v_token_terminal,
        v_token_seq,
        'COMPLETED',
        v_subtotal_paise,
        v_discount_paise,
        v_discount_type,
        nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''),
        NULL,
        v_tax_paise,
        v_cgst_paise,
        v_sgst_paise,
        v_total_paise,
        v_completed_at,
        v_business_date
    );

    INSERT INTO public.order_items (
        id,
        order_id,
        menu_item_id,
        product_name,
        variant_label,
        addon_label,
        quantity,
        unit_price_paise,
        addon_price_paise,
        total_price_paise
    )
    SELECT
        gen_random_uuid(),
        p_order_id,
        ri->>'menu_item_id',
        ri->>'product_name',
        nullif(ri->>'variant_label', ''),
        nullif(ri->>'addon_label', ''),
        (ri->>'quantity')::INT,
        (ri->>'unit_price_paise')::BIGINT,
        (ri->>'addon_price_paise')::BIGINT,
        (ri->>'total_price_paise')::BIGINT
    FROM pg_catalog.jsonb_array_elements(v_resolved_items) AS ri;

    FOR v_pay IN SELECT * FROM pg_catalog.jsonb_array_elements(v_normalized_payments)
    LOOP
        v_pay_method := v_pay->>'method';
        v_pay_amount := (v_pay->>'amount_paise')::BIGINT;
        v_pay_utr := nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), '');

        INSERT INTO public.payments (
            id,
            order_id,
            method,
            amount_paise,
            upi_utr,
            created_at
        ) VALUES (
            gen_random_uuid(),
            p_order_id,
            v_pay_method,
            v_pay_amount,
            v_pay_utr,
            v_completed_at
        );
    END LOOP;

    PERFORM pg_catalog.set_config('app.checkout_rpc', 'false', true);

    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_server_now
    WHERE id = v_terminal.id
      AND store_id = v_store_id;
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
