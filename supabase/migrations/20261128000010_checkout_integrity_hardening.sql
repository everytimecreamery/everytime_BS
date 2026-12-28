-- =============================================================================
-- EVERYTIME CREAMERY — PHASE A: CHECKOUT & BILLING SESSION INTEGRITY HARDENING (MIGRATION 10)
-- Migration: 20261128000010_checkout_integrity_hardening.sql
-- Status: REVIEW DRAFT — PENDING USER APPROVAL (DO NOT EXECUTE ON LIVE DB)
--
-- Scope:
--   1. Enforce strict database-level NO REFUNDS write restrictions on public.refunds
--      (revoke INSERT/UPDATE/DELETE/TRUNCATE from ordinary roles + guard trigger).
--   2. H-2 Remediation: Lock down public.terminals.last_synced_at writes:
--      - Drop residual terminals_staff_update_sync policy.
--      - Revoke direct UPDATE on public.terminals.last_synced_at from PUBLIC, anon, authenticated.
--      - Harden check_terminal_update_fields() to prohibit any direct client manipulation
--        of last_synced_at (even by owners) unless app.terminal_sync_rpc = 'true'.
--      - Update public.terminals.last_synced_at with authoritative server timestamps
--        (pg_catalog.now()) inside start_billing_session(), stop_billing_session(),
--        get_terminal_billing_status(), complete_pos_checkout(), and review_delayed_offline_order().
--   3. H-1 Remediation & Approved Offline Order Policy (Option A with Owner Review):
--      - Create public.delayed_offline_orders and public.delayed_offline_order_events
--        for isolated delayed-sync review when an offline order's original billing session
--        is already STOPPED upon reconnection.
--      - Require explicit p_billing_session_id in complete_pos_checkout() (16 parameters;
--        drop 15-parameter overload). Never silently infer or reattribute an order to a
--        newer active billing session.
--      - If original billing session is ACTIVE: validate it matches the terminal's active
--        session and commit order immediately.
--      - If original billing session is STOPPED: validate all items, prices, taxes,
--        payments, store, terminal, and employee attribution server-side, then route into
--        public.delayed_offline_orders with status = 'PENDING_REVIEW' and log an append-only
--        audit event. Client completion timestamps are stored strictly as untrusted metadata
--        and never auto-authorize a delayed order.
--      - Create owner-only review_delayed_offline_order() RPC to atomically approve
--        (inserting the order into public.orders with its original billing_session_id)
--        or reject (with mandatory rejection reason) delayed offline orders.
--   4. Fix Migration 09 complete_pos_checkout() defects:
--      - Waffle add-on lookup uses public.menu_addons.label (not .name), handles
--        'scoop-none' with 0 charge and NULL label, and validates active add-on
--        records, prices, and category ownership from the database catalog.
--      - Appends resolved items to v_resolved_items as JSONB array elements via
--        pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(...)).
--      - Restores single-scoop gelato ('85ml' / 'cup-85ml') and variant resolution.
--      - Enforces exact integer-paise financial calculation parity with
--        lib/pos/calculations.ts (half-up rounding for percentage discounts,
--        5% GST, and CGST/SGST splitting via (v_tax_paise + 1) / 2).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. ENFORCE NO REFUNDS DATABASE WRITE RESTRICTIONS ON public.refunds
-- -----------------------------------------------------------------------------

ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.refunds FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.prevent_refunds_mutations()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION 'Business rule violation: Refunds are strictly prohibited. The public.refunds table is permanently disabled and read-only.';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prevent_refunds_mutations() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_prohibit_refunds_mutations ON public.refunds;
CREATE TRIGGER trg_prohibit_refunds_mutations
    BEFORE INSERT OR UPDATE OR DELETE ON public.refunds
    FOR EACH ROW
    EXECUTE PROCEDURE public.prevent_refunds_mutations();

-- -----------------------------------------------------------------------------
-- 2. H-2: LOCK DOWN TERMINAL SYNC TIMESTAMP WRITES (public.terminals.last_synced_at)
-- -----------------------------------------------------------------------------

-- Drop the residual staff update policy from Migration 03 / Migration 06
DROP POLICY IF EXISTS "terminals_staff_update_sync" ON public.terminals;

-- Revoke table-wide UPDATE from authenticated and grant column-level UPDATE only on
-- administrative metadata columns (owners remain gated by terminals_owner_all RLS policy).
-- No client role (neither staff nor owner) has direct column privilege to update last_synced_at.
REVOKE ALL ON public.terminals FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.terminals FROM authenticated;

GRANT SELECT ON public.terminals TO authenticated;
GRANT INSERT (id, store_id, terminal_number, device_name, created_at) ON public.terminals TO authenticated;
GRANT UPDATE (store_id, terminal_number, device_name) ON public.terminals TO authenticated;
GRANT DELETE ON public.terminals TO authenticated;
GRANT ALL ON public.terminals TO service_role;

CREATE OR REPLACE FUNCTION public.check_terminal_update_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    jwt_role TEXT;
    user_id UUID;
    caller_role TEXT;
    rpc_sync_flag TEXT;
BEGIN
    jwt_role := (SELECT auth.role());
    user_id := (SELECT auth.uid());
    rpc_sync_flag := pg_catalog.current_setting('app.terminal_sync_rpc', true);

    -- 1. Authorized server-side SECURITY DEFINER RPC updating strictly last_synced_at
    IF rpc_sync_flag = 'true' THEN
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.store_id IS DISTINCT FROM OLD.store_id
           OR NEW.terminal_number IS DISTINCT FROM OLD.terminal_number
           OR NEW.device_name IS DISTINCT FROM OLD.device_name
           OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION 'Security violation: Terminal sync telemetry RPC cannot modify terminal identity or configuration fields.';
        END IF;
        RETURN NEW;
    END IF;

    -- 2. Trusted backend service_role or internal postgres migration session
    IF jwt_role = 'service_role' OR (jwt_role IS NULL AND user_id IS NULL) THEN
        RETURN NEW;
    END IF;

    -- 3. Block any direct client update to last_synced_at across all authenticated roles
    IF NEW.last_synced_at IS DISTINCT FROM OLD.last_synced_at THEN
        RAISE EXCEPTION 'Unauthorized: Direct manipulation of terminal synchronization timestamp (last_synced_at) is prohibited.';
    END IF;

    caller_role := public.get_user_role();

    IF caller_role = 'owner' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION 'Validation error: Terminal primary key and creation timestamp are immutable.';
        END IF;
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Unauthorized: Direct terminal updates require an active owner profile.';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.check_terminal_update_fields() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_restrict_staff_terminal_update ON public.terminals;
CREATE TRIGGER trg_restrict_staff_terminal_update
    BEFORE UPDATE ON public.terminals
    FOR EACH ROW
    EXECUTE PROCEDURE public.check_terminal_update_fields();

-- -----------------------------------------------------------------------------
-- 3. DELAYED OFFLINE ORDER OWNER-REVIEW DATA MODEL & APPEND-ONLY AUDIT TRAIL
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.delayed_offline_orders (
    id UUID PRIMARY KEY,
    store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
    terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    billing_session_id UUID NOT NULL REFERENCES public.billing_sessions(id) ON DELETE RESTRICT,
    cashier_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
    staff_member_id UUID REFERENCES public.staff_members(id) ON DELETE RESTRICT,
    token_terminal TEXT NOT NULL DEFAULT 'T1',
    token_seq INT,
    subtotal_paise BIGINT NOT NULL CHECK (subtotal_paise >= 0),
    discount_paise BIGINT NOT NULL DEFAULT 0 CHECK (discount_paise >= 0 AND discount_paise <= subtotal_paise),
    discount_percent NUMERIC NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent < 100),
    discount_type TEXT,
    discount_reason TEXT,
    tax_paise BIGINT NOT NULL DEFAULT 0 CHECK (tax_paise >= 0),
    cgst_paise BIGINT NOT NULL DEFAULT 0 CHECK (cgst_paise >= 0),
    sgst_paise BIGINT NOT NULL DEFAULT 0 CHECK (sgst_paise >= 0),
    total_paise BIGINT NOT NULL CHECK (total_paise > 0),
    items JSONB NOT NULL CHECK (pg_catalog.jsonb_typeof(items) = 'array' AND pg_catalog.jsonb_array_length(items) > 0),
    payments JSONB NOT NULL CHECK (pg_catalog.jsonb_typeof(payments) = 'array' AND pg_catalog.jsonb_array_length(payments) > 0),
    client_completed_at TIMESTAMPTZ NOT NULL,
    client_timestamp_untrusted BOOLEAN NOT NULL DEFAULT true CHECK (client_timestamp_untrusted = true),
    business_date DATE NOT NULL,
    server_received_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    review_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (review_status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED')),
    reviewed_by UUID REFERENCES public.profiles(id) ON DELETE RESTRICT,
    reviewed_at TIMESTAMPTZ,
    rejection_reason TEXT,
    approved_order_id UUID REFERENCES public.orders(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT chk_delayed_tax_split_exact CHECK (cgst_paise + sgst_paise = tax_paise),
    CONSTRAINT chk_delayed_total_exact CHECK ((subtotal_paise - discount_paise) + tax_paise = total_paise),
    CONSTRAINT chk_delayed_review_state_valid CHECK (
        (review_status = 'PENDING_REVIEW' AND reviewed_by IS NULL AND reviewed_at IS NULL AND rejection_reason IS NULL AND approved_order_id IS NULL)
        OR
        (review_status = 'APPROVED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND rejection_reason IS NULL AND approved_order_id = id)
        OR
        (review_status = 'REJECTED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND rejection_reason IS NOT NULL AND pg_catalog.char_length(pg_catalog.btrim(rejection_reason)) > 0 AND approved_order_id IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_delayed_offline_orders_store_status
    ON public.delayed_offline_orders (store_id, review_status, server_received_at DESC);

CREATE INDEX IF NOT EXISTS idx_delayed_offline_orders_session
    ON public.delayed_offline_orders (billing_session_id);

CREATE INDEX IF NOT EXISTS idx_delayed_offline_orders_terminal
    ON public.delayed_offline_orders (terminal_id, server_received_at DESC);

CREATE TABLE IF NOT EXISTS public.delayed_offline_order_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    delayed_order_id UUID NOT NULL REFERENCES public.delayed_offline_orders(id) ON DELETE RESTRICT,
    store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
    terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    billing_session_id UUID NOT NULL REFERENCES public.billing_sessions(id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL CHECK (event_type IN ('QUEUED_FOR_REVIEW', 'APPROVED', 'REJECTED')),
    actor_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
    actor_role TEXT NOT NULL CHECK (actor_role IN ('staff', 'owner')),
    reason TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_delayed_offline_order_events_order
    ON public.delayed_offline_order_events (delayed_order_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_delayed_offline_order_events_store
    ON public.delayed_offline_order_events (store_id, created_at DESC);

-- Guard triggers on delayed_offline_orders:
--   - Physical DELETE is strictly prohibited.
--   - Direct INSERT/UPDATE outside complete_pos_checkout() / review_delayed_offline_order() is prohibited.
--   - Core financial totals, attribution, items, payments, and timestamps are strictly immutable.
--   - Once APPROVED or REJECTED, the review record is permanently locked.
CREATE OR REPLACE FUNCTION public.trg_protect_delayed_offline_orders_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Financial audit violation: Delayed offline order records cannot be deleted (Order ID: %).', OLD.id;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF pg_catalog.current_setting('app.delayed_order_rpc', true) IS DISTINCT FROM 'true' THEN
            RAISE EXCEPTION 'Financial audit violation: Direct insertion into delayed_offline_orders is prohibited. Use complete_pos_checkout().';
        END IF;
        RETURN NEW;
    END IF;

    -- TG_OP = 'UPDATE'
    IF pg_catalog.current_setting('app.delayed_order_rpc', true) IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Financial audit violation: Direct modification of delayed_offline_orders is prohibited. Use review_delayed_offline_order().';
    END IF;

    IF OLD.review_status IN ('APPROVED', 'REJECTED') THEN
        RAISE EXCEPTION 'Financial audit violation: Delayed offline order % has already been % and is immutable.', OLD.id, OLD.review_status;
    END IF;

    IF OLD.id IS DISTINCT FROM NEW.id
       OR OLD.store_id IS DISTINCT FROM NEW.store_id
       OR OLD.terminal_id IS DISTINCT FROM NEW.terminal_id
       OR OLD.billing_session_id IS DISTINCT FROM NEW.billing_session_id
       OR OLD.cashier_id IS DISTINCT FROM NEW.cashier_id
       OR OLD.staff_member_id IS DISTINCT FROM NEW.staff_member_id
       OR OLD.token_terminal IS DISTINCT FROM NEW.token_terminal
       OR OLD.subtotal_paise IS DISTINCT FROM NEW.subtotal_paise
       OR OLD.discount_paise IS DISTINCT FROM NEW.discount_paise
       OR OLD.discount_percent IS DISTINCT FROM NEW.discount_percent
       OR OLD.discount_type IS DISTINCT FROM NEW.discount_type
       OR OLD.discount_reason IS DISTINCT FROM NEW.discount_reason
       OR OLD.tax_paise IS DISTINCT FROM NEW.tax_paise
       OR OLD.cgst_paise IS DISTINCT FROM NEW.cgst_paise
       OR OLD.sgst_paise IS DISTINCT FROM NEW.sgst_paise
       OR OLD.total_paise IS DISTINCT FROM NEW.total_paise
       OR OLD.items IS DISTINCT FROM NEW.items
       OR OLD.payments IS DISTINCT FROM NEW.payments
       OR OLD.client_completed_at IS DISTINCT FROM NEW.client_completed_at
       OR OLD.client_timestamp_untrusted IS DISTINCT FROM NEW.client_timestamp_untrusted
       OR OLD.business_date IS DISTINCT FROM NEW.business_date
       OR OLD.server_received_at IS DISTINCT FROM NEW.server_received_at
       OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
        RAISE EXCEPTION 'Financial audit violation: Delayed offline order financial totals, items, payments, and attribution are strictly immutable.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_protect_delayed_offline_orders_integrity() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_protect_delayed_offline_orders_integrity ON public.delayed_offline_orders;
CREATE TRIGGER trg_protect_delayed_offline_orders_integrity
    BEFORE INSERT OR UPDATE OR DELETE ON public.delayed_offline_orders
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_protect_delayed_offline_orders_integrity();

-- Guard triggers on delayed_offline_order_events (strictly append-only via RPC)
CREATE OR REPLACE FUNCTION public.trg_guard_delayed_offline_order_events()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        RAISE EXCEPTION 'Audit violation: delayed_offline_order_events records are strictly immutable and append-only.';
    END IF;

    IF pg_catalog.current_setting('app.delayed_order_rpc', true) IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Audit violation: Direct insertion into delayed_offline_order_events is prohibited.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_guard_delayed_offline_order_events() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_delayed_offline_order_events ON public.delayed_offline_order_events;
CREATE TRIGGER trg_guard_delayed_offline_order_events
    BEFORE INSERT OR UPDATE OR DELETE ON public.delayed_offline_order_events
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_guard_delayed_offline_order_events();

ALTER TABLE public.delayed_offline_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delayed_offline_order_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.delayed_offline_orders FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.delayed_offline_order_events FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.delayed_offline_orders TO authenticated, service_role;
GRANT SELECT ON public.delayed_offline_order_events TO authenticated, service_role;
GRANT ALL ON public.delayed_offline_orders TO service_role;
GRANT ALL ON public.delayed_offline_order_events TO service_role;

DROP POLICY IF EXISTS "delayed_offline_orders_select_policy" ON public.delayed_offline_orders;
CREATE POLICY "delayed_offline_orders_select_policy" ON public.delayed_offline_orders
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() = 'owner'
        OR (public.get_user_role() = 'staff' AND store_id = public.get_user_store_id())
    );

DROP POLICY IF EXISTS "delayed_offline_order_events_select_policy" ON public.delayed_offline_order_events;
CREATE POLICY "delayed_offline_order_events_select_policy" ON public.delayed_offline_order_events
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() = 'owner'
        OR (public.get_user_role() = 'staff' AND store_id = public.get_user_store_id())
    );

-- -----------------------------------------------------------------------------
-- 4. TERMINAL SYNC TELEMETRY ON BILLING SESSION START, STOP & STATUS CHECK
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

    -- Store authorization: staff can only operate their assigned store
    IF v_actor_profile.role = 'staff' AND v_actor_profile.store_id IS DISTINCT FROM p_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Staff member cannot start billing for another store.';
    END IF;

    -- Serialize concurrent operations on this terminal using advisory lock
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('billing_session_terminal_' || p_terminal_id::text));

    -- Validate terminal exists and belongs to the store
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

    -- Check if an active session already exists for this terminal
    SELECT id, started_at, started_by, staff_member_id
    INTO v_existing_session
    FROM public.billing_sessions
    WHERE terminal_id = p_terminal_id
      AND status = 'ACTIVE'
    FOR UPDATE;

    IF FOUND THEN
        RAISE EXCEPTION 'Conflict: Terminal already has an active billing session (session_id: %).', v_existing_session.id;
    END IF;

    -- Validate employee attribution if provided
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

    v_now := pg_catalog.now();
    v_new_session_id := gen_random_uuid();

    -- Create new session
    INSERT INTO public.billing_sessions (
        id,
        store_id,
        terminal_id,
        staff_member_id,
        started_at,
        stopped_at,
        started_by,
        stopped_by,
        status,
        stop_reason,
        created_at,
        updated_at
    ) VALUES (
        v_new_session_id,
        p_store_id,
        p_terminal_id,
        p_staff_member_id,
        v_now,
        NULL,
        v_actor_id,
        NULL,
        'ACTIVE',
        NULL,
        v_now,
        v_now
    );

    -- Log append-only audit event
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
        p_store_id,
        p_terminal_id,
        'SESSION_STARTED',
        v_actor_id,
        p_staff_member_id,
        NULL,
        pg_catalog.jsonb_build_object(
            'actor_name', v_actor_profile.full_name,
            'staff_name', CASE WHEN p_staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE NULL END,
            'cashier_code', CASE WHEN p_staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE NULL END,
            'terminal_number', v_terminal.terminal_number
        )
    );

    -- Update authoritative server-side terminal sync timestamp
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

    -- Lock session record for update
    SELECT *
    INTO v_session
    FROM public.billing_sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Billing session % does not exist.', p_session_id;
    END IF;

    -- Serialize with terminal advisory lock as well so start/stop/checkout serialize cleanly
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('billing_session_terminal_' || v_session.terminal_id::text));

    IF v_session.status = 'STOPPED' THEN
        RAISE EXCEPTION 'Conflict: Billing session % is already stopped.', p_session_id;
    END IF;

    -- Store access authorization
    IF v_actor_profile.role = 'staff' AND v_actor_profile.store_id IS DISTINCT FROM v_session.store_id THEN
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
        stopped_by = v_actor_id,
        stop_reason = v_reason,
        updated_at = v_now
    WHERE id = p_session_id;

    -- Gather session stats (only COMPLETED finalized orders)
    SELECT COALESCE(COUNT(*), 0), COALESCE(SUM(total_paise), 0)
    INTO v_order_count, v_sales_total
    FROM public.orders
    WHERE billing_session_id = p_session_id
      AND status = 'COMPLETED';

    -- Log append-only audit event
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
        v_actor_id,
        v_session.staff_member_id,
        v_reason,
        pg_catalog.jsonb_build_object(
            'actor_name', v_actor_profile.full_name,
            'staff_name', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.full_name ELSE NULL END,
            'cashier_code', CASE WHEN v_session.staff_member_id IS NOT NULL THEN v_staff_member.cashier_code ELSE NULL END,
            'duration_seconds', EXTRACT(EPOCH FROM (v_now - v_session.started_at))::INT,
            'order_count', v_order_count,
            'sales_total_paise', v_sales_total
        )
    );

    -- Update authoritative server-side terminal sync timestamp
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

-- Authoritative terminal billing status snapshot for Staff Portal
-- Updates terminals.last_synced_at with server timestamp on authorized terminal heartbeat/status check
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

    v_now := pg_catalog.now();

    -- Record authoritative server-side terminal heartbeat timestamp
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

    -- Active session
    SELECT s.*, sm.full_name AS staff_name, sm.cashier_code AS code, p.full_name AS starter_name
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

    -- Most recent stopped session
    SELECT s.*, sm.full_name AS staff_name, sm.cashier_code AS code,
           p1.full_name AS starter_name, p2.full_name AS stopper_name
    INTO v_prev_session
    FROM public.billing_sessions s
    LEFT JOIN public.staff_members sm ON sm.id = s.staff_member_id
    LEFT JOIN public.profiles p1 ON p1.id = s.started_by
    LEFT JOIN public.profiles p2 ON p2.id = s.stopped_by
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
                'started_by', v_active_session.started_by,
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
                'started_by', v_prev_session.started_by,
                'started_by_name', v_prev_session.starter_name,
                'stopped_by', v_prev_session.stopped_by,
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

-- -----------------------------------------------------------------------------
-- 5. H-1 & OPTION A: HARDENED complete_pos_checkout() WITH ORIGINAL SESSION
--    ATTRIBUTION, DELAYED OFFLINE ORDER ROUTING & EXACT FINANCIAL PARITY
-- -----------------------------------------------------------------------------

-- Drop previous 15-parameter overload so PostgREST resolves the 16-parameter signature unambiguously
DROP FUNCTION IF EXISTS public.complete_pos_checkout(
    UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, UUID, BIGINT, BIGINT, UUID
);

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
    -- 1. Strict Active Cashier Authentication & Anti-Impersonation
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

    -- Parse and validate payment tenders up front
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

    -- 3. Serialize Concurrent Requests for the Same Order ID & Check Idempotency Early
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_order_id::text));

    -- 3A. Check if order already exists in finalized public.orders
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

    -- 3B. Check if order already exists in public.delayed_offline_orders (idempotent delayed-sync retry)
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

    -- 4B. H-1: REQUIRE & VALIDATE ORIGINAL BILLING SESSION ID (NEVER FALL BACK TO NEWER ACTIVE SESSION)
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
        -- Verify this session is indeed the terminal's current active session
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

    -- 4C. VALIDATE SELECTED ACTIVE EMPLOYEE FOR OPERATIONAL ATTRIBUTION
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

        -- Resolve item / variant pricing strictly from DB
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
                -- Inspect whether variant exists under another item or is archived for clear error reporting
                SELECT * INTO v_db_variant
                FROM public.menu_variants
                WHERE id = v_variant_id;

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

        -- Resolve add-on pricing strictly from public.menu_addons using label column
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

        -- Append resolved item as a JSON array element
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

    -- 6. Authoritative Financial Calculations Matching lib/pos/calculations.ts (Half-Up Integer Paise)
    IF v_discount_basis_points > 0 THEN
        v_discount_paise := LEAST(
            v_subtotal_paise,
            GREATEST(0, (v_subtotal_paise * v_discount_basis_points + 5000) / 10000)
        );
    ELSE
        v_discount_paise := 0;
    END IF;

    v_discounted_subtotal := GREATEST(0, v_subtotal_paise - v_discount_paise);

    -- 5% GST (500 basis points) with half-up rounding and odd-paise CGST/SGST split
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

    -- 7. Validate Split/Single Payment Tender Sum Against Authoritative Server Total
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
    -- Do NOT insert into public.orders and do NOT reattribute to any newer active session.
    -- Client completion timestamp is untrusted metadata and cannot auto-authorize a delayed order.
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
            v_actor_id,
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
            v_actor_id,
            v_profile.role,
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

        -- Update authoritative server-side terminal synchronization timestamp
        PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
        UPDATE public.terminals
        SET last_synced_at = v_server_now
        WHERE id = v_terminal.id
          AND store_id = v_store_id;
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

    -- 9. Atomic Insert: Orders (with billing_session_id & staff_member_id) -> Order Items -> Payments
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
        v_actor_id,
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

    -- Update authoritative server-side terminal synchronization timestamp
    PERFORM pg_catalog.set_config('app.terminal_sync_rpc', 'true', true);
    UPDATE public.terminals
    SET last_synced_at = v_server_now
    WHERE id = v_terminal.id
      AND store_id = v_store_id;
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

-- -----------------------------------------------------------------------------
-- 6. AUTHORITATIVE OWNER-ONLY REVIEW RPC: review_delayed_offline_order()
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
    -- 1. Authenticate Owner & Enforce RBAC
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

    -- 2. Serialize on the Order ID & Lock Pending Review Record
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_delayed_order_id::text));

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

    -- 3. Idempotency for Repeated Approval / Rejection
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

    -- 4. Validate Original Terminal, Store & Billing Session Integrity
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

    -- 5. Recalculate & Verify Authoritative Financial Totals from Stored Items and Payments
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

    v_now := pg_catalog.now();

    -- 6A. REJECTION PATH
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
            id,
            delayed_order_id,
            store_id,
            terminal_id,
            billing_session_id,
            event_type,
            actor_id,
            actor_role,
            reason,
            metadata,
            created_at
        ) VALUES (
            gen_random_uuid(),
            v_delayed.id,
            v_delayed.store_id,
            v_delayed.terminal_id,
            v_delayed.billing_session_id,
            'REJECTED',
            v_actor_id,
            'owner',
            v_reason,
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

    -- 6B. APPROVAL PATH — PREVENT DUPLICATE ORDER & INSERT WITH ORIGINAL BILLING SESSION ID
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
        server_received_at,
        business_date
    ) VALUES (
        v_delayed.id,
        v_delayed.store_id,
        v_delayed.terminal_id,
        v_delayed.cashier_id,
        v_delayed.billing_session_id,
        v_delayed.staff_member_id,
        v_delayed.token_terminal,
        v_token_seq,
        'COMPLETED',
        v_delayed.subtotal_paise,
        v_delayed.discount_paise,
        v_delayed.discount_type,
        v_delayed.discount_reason,
        CASE WHEN v_delayed.discount_paise > 0 THEN v_actor_id ELSE NULL END,
        v_delayed.tax_paise,
        v_delayed.cgst_paise,
        v_delayed.sgst_paise,
        v_delayed.total_paise,
        v_delayed.client_completed_at,
        v_delayed.server_received_at,
        v_delayed.business_date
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
        v_delayed.id,
        ri->>'menu_item_id',
        ri->>'product_name',
        nullif(ri->>'variant_label', ''),
        nullif(ri->>'addon_label', ''),
        (ri->>'quantity')::INT,
        (ri->>'unit_price_paise')::BIGINT,
        (ri->>'addon_price_paise')::BIGINT,
        (ri->>'total_price_paise')::BIGINT
    FROM pg_catalog.jsonb_array_elements(v_delayed.items) AS ri;

    FOR v_pay IN SELECT * FROM pg_catalog.jsonb_array_elements(v_delayed.payments)
    LOOP
        INSERT INTO public.payments (
            id,
            order_id,
            method,
            amount_paise,
            upi_utr,
            created_at
        ) VALUES (
            gen_random_uuid(),
            v_delayed.id,
            v_pay->>'method',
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
        id,
        delayed_order_id,
        store_id,
        terminal_id,
        billing_session_id,
        event_type,
        actor_id,
        actor_role,
        reason,
        metadata,
        created_at
    ) VALUES (
        gen_random_uuid(),
        v_delayed.id,
        v_delayed.store_id,
        v_delayed.terminal_id,
        v_delayed.billing_session_id,
        'APPROVED',
        v_actor_id,
        'owner',
        v_reason,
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

-- -----------------------------------------------------------------------------
-- 7. FUNCTION GRANTS & REALTIME PUBLICATION
-- -----------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public.start_billing_session(UUID, UUID, UUID) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.stop_billing_session(UUID, TEXT) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_terminal_billing_status(UUID) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.complete_pos_checkout(
    UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, UUID, BIGINT, BIGINT, UUID, UUID
) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.review_delayed_offline_order(UUID, TEXT, TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.start_billing_session(UUID, UUID, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.stop_billing_session(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_terminal_billing_status(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_pos_checkout(
    UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, UUID, BIGINT, BIGINT, UUID, UUID
) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.review_delayed_offline_order(UUID, TEXT, TEXT) TO authenticated, service_role;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'delayed_offline_orders'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.delayed_offline_orders;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'delayed_offline_order_events'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.delayed_offline_order_events;
        END IF;
    END IF;
END $$;
