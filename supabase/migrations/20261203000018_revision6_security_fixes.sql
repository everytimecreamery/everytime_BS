-- =============================================================================
-- EVERYTIME CREAMERY — REVISION 6 SECURITY FIXES (MIGRATION 18)
-- Migration: 20261203000018_revision6_security_fixes.sql
--
-- Scope:
--   1. Cross-Store Read Isolation & Staff Read Restrictions (RLS):
--      - Restrict public.delayed_offline_orders SELECT policy strictly to
--        authenticated active owners of that exact store (no cross-store owner
--        reads and no direct staff table reads).
--      - Restrict public.delayed_offline_order_events SELECT policy strictly to
--        authenticated active owners of that exact store (no cross-store owner
--        reads and no direct staff table reads).
--      - Scope public.billing_sessions, public.billing_session_events, and
--        public.orders SELECT policies to store_id = public.get_user_store_id()
--        for both owners and staff so Supabase Realtime subscriptions and direct
--        PostgREST reads cannot expose another store's records to an owner.
--   2. Offline Staff Attribution Hardening:
--      - In complete_pos_checkout_as_staff(): validate submitted p_staff_member_id
--        against the authenticated PIN staff session in BOTH LIVE and OFFLINE_SYNC
--        modes (and prior to idempotent retry short-circuits); never fall back to
--        billing_sessions.staff_member_id; reject inactive or unrelated staff
--        identities; record identical staff_member_id on both delayed_offline_orders
--        and delayed_offline_order_events.
--      - In complete_pos_checkout(): reject inactive staff_member_id in BOTH LIVE
--        and OFFLINE_SYNC modes while preserving legitimate owner attribution when
--        no staff_member_id is required; record consistent actor_id,
--        staff_member_id, and actor_role on delayed_offline_orders and
--        delayed_offline_order_events.
--   3. Idempotent Checkout Validation Hardening:
--      - In complete_pos_checkout_as_staff(): verify existing order / delayed
--        order ownership strictly matches the authenticated PIN staff actor
--        (store_id = v_store_id AND cashier_id IS NULL AND
--        staff_member_id = v_staff_session.staff_member_id), plus terminal,
--        billing session, totals, and normalized payment breakdown match.
--      - In complete_pos_checkout(): strengthen Level 2A/2B retry checks with
--        terminal, staff attribution, and delayed-order payment breakdown
--        verification while preserving legitimate retries for the original actor
--        and same-store owner.
--
-- Invariants preserved:
--   - SECURITY DEFINER + SET search_path = '' on all hardened RPCs.
--   - service_role-only EXECUTE grants on *_as_staff RPCs.
--   - Strict canonical lock order (Level 1 -> Level 2 -> Level 3 -> Level 4 ->
--     Level 5 -> Level 6) and post-lock pg_catalog.clock_timestamp().
--   - Live checkout payment-bound token validation and strict two-choice Owner
--     approval date validation untouched.
--   - NO REFUNDS, financial immutability, and historical orders untouched.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. CROSS-STORE READ ISOLATION & STAFF READ RESTRICTIONS (RLS POLICIES)
-- -----------------------------------------------------------------------------

-- Delayed offline orders: strictly authenticated active owner of the same store.
-- Staff has no documented workflow to directly SELECT delayed_offline_orders;
-- staff offline sync writes through SECURITY DEFINER checkout RPCs and receives
-- status directly in the RPC response.
DROP POLICY IF EXISTS "delayed_offline_orders_select_policy" ON public.delayed_offline_orders;
CREATE POLICY "delayed_offline_orders_select_policy" ON public.delayed_offline_orders
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() = 'owner'
        AND store_id = public.get_user_store_id()
    );

-- Delayed offline order audit events: strictly authenticated active owner of the same store.
DROP POLICY IF EXISTS "delayed_offline_order_events_select_policy" ON public.delayed_offline_order_events;
CREATE POLICY "delayed_offline_order_events_select_policy" ON public.delayed_offline_order_events
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() = 'owner'
        AND store_id = public.get_user_store_id()
    );

-- Realtime-published operational tables: strictly store-scoped for both owners and staff
-- so Realtime Postgres Changes and direct reads cannot expose another store's records.
DROP POLICY IF EXISTS "billing_sessions_select_policy" ON public.billing_sessions;
CREATE POLICY "billing_sessions_select_policy" ON public.billing_sessions
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() IN ('owner', 'staff')
        AND store_id = public.get_user_store_id()
    );

DROP POLICY IF EXISTS "billing_session_events_select_policy" ON public.billing_session_events;
CREATE POLICY "billing_session_events_select_policy" ON public.billing_session_events
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() IN ('owner', 'staff')
        AND store_id = public.get_user_store_id()
    );

DROP POLICY IF EXISTS "orders_select_staff_and_owner" ON public.orders;
CREATE POLICY "orders_select_staff_and_owner" ON public.orders
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() IN ('owner', 'staff')
        AND store_id = public.get_user_store_id()
    );

-- -----------------------------------------------------------------------------
-- 2. HARDENED complete_pos_checkout() (SUPABASE AUTH — OWNER & STAFF)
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
    p_billing_session_id UUID DEFAULT NULL,
    p_live_checkout_token TEXT DEFAULT NULL,
    p_submission_mode TEXT DEFAULT 'LIVE'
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
    v_mode TEXT;
    v_resolved_terminal_id UUID;
    v_terminal RECORD;
    v_billing_session RECORD;
    v_active_terminal_session RECORD;
    v_resolved_staff_member_id UUID;
    v_staff_member RECORD;
    v_staff_full_name TEXT := NULL;
    v_staff_cashier_code TEXT := NULL;
    v_existing_order public.orders%ROWTYPE;
    v_existing_delayed public.delayed_offline_orders%ROWTYPE;
    v_existing_payments JSONB;
    v_existing_delayed_payments JSONB;
    v_token_terminal TEXT;
    v_token_seq INT;
    v_completed_at TIMESTAMPTZ;
    v_business_date DATE;
    v_server_received_date DATE;
    v_claimed_date DATE;
    v_claimed_valid BOOLEAN := false;

    v_pay_norm JSONB;
    v_normalized_payments JSONB;
    v_payment_sum BIGINT;
    v_pricing JSONB;
    v_resolved_items JSONB;
    v_subtotal_paise BIGINT;
    v_discount_paise BIGINT;
    v_discount_percent NUMERIC;
    v_discount_basis_points BIGINT;
    v_discount_type TEXT;
    v_tax_paise BIGINT;
    v_cgst_paise BIGINT;
    v_sgst_paise BIGINT;
    v_total_paise BIGINT;

    v_clean_token TEXT;
    v_token_hash TEXT;
    v_auth public.live_checkout_authorizations%ROWTYPE;
    v_payload_hash TEXT;

    v_pay JSONB;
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

    v_mode := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_submission_mode, 'LIVE')));
    IF v_mode NOT IN ('LIVE', 'OFFLINE_SYNC') THEN
        RAISE EXCEPTION 'Validation error: Invalid submission mode "%". Allowed: LIVE, OFFLINE_SYNC.', p_submission_mode;
    END IF;

    v_clean_token := nullif(pg_catalog.btrim(COALESCE(p_live_checkout_token, '')), '');
    IF v_mode = 'OFFLINE_SYNC' AND v_clean_token IS NOT NULL THEN
        RAISE EXCEPTION 'Validation error: Offline synchronization must be separated from live checkout authorization and cannot include a live checkout token.';
    END IF;

    IF p_client_completed_at IS NOT NULL AND p_client_completed_at > (pg_catalog.clock_timestamp() + INTERVAL '15 minutes') THEN
        RAISE EXCEPTION 'Validation error: Client completion timestamp cannot be in the future.';
    END IF;

    -- Validate & normalize payments up front
    v_pay_norm := public.normalize_checkout_payments(p_payments);
    v_normalized_payments := v_pay_norm->'payments';
    v_payment_sum := (v_pay_norm->>'payment_sum_paise')::BIGINT;

    -- Level 1: Order advisory lock
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_order_id::text));

    -- Level 2A: Idempotent check on finalized public.orders
    SELECT * INTO v_existing_order FROM public.orders WHERE id = p_order_id FOR UPDATE;

    IF FOUND THEN
        IF v_existing_order.store_id IS DISTINCT FROM v_store_id
           OR (v_existing_order.cashier_id IS DISTINCT FROM v_actor_id AND v_profile.role IS DISTINCT FROM 'owner') THEN
            RAISE EXCEPTION 'Unauthorized: Order ID % belongs to another store or cashier.', p_order_id;
        END IF;

        IF v_existing_order.status = 'COMPLETED' THEN
            IF p_terminal_id IS NOT NULL AND p_terminal_id IS DISTINCT FROM v_existing_order.terminal_id THEN
                RAISE EXCEPTION 'Terminal attribution mismatch: Existing completed order belongs to terminal %, not %.',
                    v_existing_order.terminal_id, p_terminal_id;
            END IF;
            IF p_staff_member_id IS NOT NULL AND p_staff_member_id IS DISTINCT FROM v_existing_order.staff_member_id THEN
                RAISE EXCEPTION 'Unauthorized: Submitted staff_member_id does not match existing completed order attribution.';
            END IF;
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

            -- Verify recorded payment breakdown matches submitted normalized payments on retry
            SELECT COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'method', p.method,
                        'amount_paise', p.amount_paise,
                        'upi_utr', nullif(pg_catalog.btrim(COALESCE(p.upi_utr, '')), '')
                    )
                    ORDER BY p.method ASC, p.amount_paise ASC, COALESCE(nullif(pg_catalog.btrim(COALESCE(p.upi_utr, '')), ''), '') ASC
                ),
                '[]'::jsonb
            )
            INTO v_existing_payments
            FROM public.payments p
            WHERE p.order_id = v_existing_order.id;

            IF v_existing_payments IS DISTINCT FROM v_normalized_payments THEN
                RAISE EXCEPTION 'Payment tampering rejected: Submitted payment breakdown does not match existing finalized order.';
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

    -- Level 2B: Idempotent check on public.delayed_offline_orders
    SELECT * INTO v_existing_delayed FROM public.delayed_offline_orders WHERE id = p_order_id FOR UPDATE;

    IF FOUND THEN
        IF v_existing_delayed.store_id IS DISTINCT FROM v_store_id
           OR (v_existing_delayed.cashier_id IS DISTINCT FROM v_actor_id AND v_profile.role IS DISTINCT FROM 'owner') THEN
            RAISE EXCEPTION 'Unauthorized: Delayed order ID % belongs to another store or cashier.', p_order_id;
        END IF;
        IF p_terminal_id IS NOT NULL AND p_terminal_id IS DISTINCT FROM v_existing_delayed.terminal_id THEN
            RAISE EXCEPTION 'Terminal attribution mismatch: Existing delayed order belongs to terminal %, not %.',
                v_existing_delayed.terminal_id, p_terminal_id;
        END IF;
        IF p_staff_member_id IS NOT NULL AND p_staff_member_id IS DISTINCT FROM v_existing_delayed.staff_member_id THEN
            RAISE EXCEPTION 'Unauthorized: Submitted staff_member_id does not match existing delayed order attribution.';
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

        v_existing_delayed_payments := (public.normalize_checkout_payments(v_existing_delayed.payments))->'payments';
        IF v_existing_delayed_payments IS DISTINCT FROM v_normalized_payments THEN
            RAISE EXCEPTION 'Payment tampering rejected: Submitted payment breakdown does not match existing delayed order.';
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
                'server_received_date', v_existing_delayed.server_received_date,
                'claimed_business_date', v_existing_delayed.claimed_business_date,
                'claimed_business_date_valid', v_existing_delayed.claimed_business_date_valid,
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
            'server_received_date', v_existing_delayed.server_received_date,
            'claimed_business_date', v_existing_delayed.claimed_business_date,
            'claimed_business_date_valid', v_existing_delayed.claimed_business_date_valid,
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

    -- Non-locking lookup of terminal ID so Level 3 precedes Level 4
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

    -- Level 3: Terminal advisory lock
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
    IF v_billing_session.status NOT IN ('ACTIVE', 'STOPPED') THEN
        RAISE EXCEPTION 'Validation error: Billing session % has invalid status %.', v_billing_session.id, v_billing_session.status;
    END IF;

    -- Resolve operational staff attribution:
    -- Reject inactive or cross-store staff identities in BOTH LIVE and OFFLINE_SYNC modes.
    -- Legitimate owner-only sessions (p_staff_member_id IS NULL and session staff_member_id IS NULL)
    -- preserve owner attribution via cashier_id = v_actor_id with staff_member_id = NULL.
    v_resolved_staff_member_id := COALESCE(p_staff_member_id, v_billing_session.staff_member_id);
    IF v_resolved_staff_member_id IS NOT NULL THEN
        SELECT id, store_id, full_name, cashier_code, is_active
        INTO v_staff_member
        FROM public.staff_members
        WHERE id = v_resolved_staff_member_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Selected staff member % does not exist.', v_resolved_staff_member_id;
        END IF;
        IF NOT COALESCE(v_staff_member.is_active, false) THEN
            RAISE EXCEPTION 'Validation error: Selected staff member is inactive and cannot process orders.';
        END IF;
        IF v_staff_member.store_id IS DISTINCT FROM v_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Selected staff member does not belong to this store.';
        END IF;
        v_staff_full_name := v_staff_member.full_name;
        v_staff_cashier_code := v_staff_member.cashier_code;
    END IF;

    -- Authoritative server-side item pricing & totals
    v_pricing := public.resolve_and_price_checkout_items(
        p_items, p_discount_percent, p_discount_type, p_expected_subtotal_paise, p_expected_total_paise
    );

    v_resolved_items := v_pricing->'items';
    v_discount_percent := (v_pricing->>'discount_percent')::NUMERIC;
    v_discount_basis_points := (v_pricing->>'discount_basis_points')::BIGINT;
    v_discount_type := v_pricing->>'discount_type';
    v_subtotal_paise := (v_pricing->>'subtotal_paise')::BIGINT;
    v_discount_paise := (v_pricing->>'discount_paise')::BIGINT;
    v_tax_paise := (v_pricing->>'tax_paise')::BIGINT;
    v_cgst_paise := (v_pricing->>'cgst_paise')::BIGINT;
    v_sgst_paise := (v_pricing->>'sgst_paise')::BIGINT;
    v_total_paise := (v_pricing->>'total_paise')::BIGINT;

    IF v_payment_sum IS DISTINCT FROM v_total_paise THEN
        RAISE EXCEPTION 'Payment validation failed: Tendered payment total % paise does not match authoritative order total % paise.',
            v_payment_sum, v_total_paise;
    END IF;

    v_token_terminal := COALESCE(nullif(pg_catalog.btrim(p_token_terminal), ''), 'T1');

    -- =========================================================================
    -- BRANCH A: OFFLINE_SYNC (FAIL-CLOSED — ALWAYS REQUIRES OWNER REVIEW)
    -- =========================================================================
    IF v_mode = 'OFFLINE_SYNC' THEN
        v_server_now := pg_catalog.clock_timestamp();
        v_completed_at := COALESCE(p_client_completed_at, v_server_now);
        v_server_received_date := public.resolve_business_date(v_store_id, v_server_now);

        -- Validate claimed business date strictly against billing session window and lookback bounds
        IF p_client_completed_at IS NOT NULL THEN
            v_claimed_date := public.resolve_business_date(v_store_id, p_client_completed_at);
            IF p_client_completed_at >= (v_billing_session.started_at - INTERVAL '5 minutes')
               AND (v_billing_session.stopped_at IS NULL OR p_client_completed_at <= (v_billing_session.stopped_at + INTERVAL '5 minutes'))
               AND v_claimed_date <= v_server_received_date
               AND v_claimed_date >= (v_server_received_date - INTERVAL '31 days')::DATE THEN
                v_claimed_valid := true;
            ELSE
                v_claimed_date := NULL;
                v_claimed_valid := false;
            END IF;
        END IF;

        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'true', true);

        INSERT INTO public.delayed_offline_orders (
            id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id,
            token_terminal, token_seq, subtotal_paise, discount_paise, discount_percent,
            discount_type, discount_reason, tax_paise, cgst_paise, sgst_paise, total_paise,
            items, payments, client_completed_at, client_timestamp_untrusted,
            business_date, server_received_date, claimed_business_date, claimed_business_date_valid,
            queue_reason_code, server_received_at, review_status, created_at, updated_at
        ) VALUES (
            p_order_id, v_store_id, v_terminal.id, v_billing_session.id, v_actor_id, v_resolved_staff_member_id,
            v_token_terminal, CASE WHEN p_token_seq IS NOT NULL AND p_token_seq > 0 THEN p_token_seq ELSE NULL END,
            v_subtotal_paise, v_discount_paise, v_discount_percent, v_discount_type,
            nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''),
            v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
            v_resolved_items, v_normalized_payments, v_completed_at, true,
            v_server_received_date, v_server_received_date, v_claimed_date, v_claimed_valid,
            CASE WHEN v_billing_session.status = 'STOPPED' THEN 'OFFLINE_SESSION_STOPPED' ELSE 'OFFLINE_NO_LIVE_AUTH' END,
            v_server_now, 'PENDING_REVIEW', v_server_now, v_server_now
        );

        INSERT INTO public.delayed_offline_order_events (
            id, delayed_order_id, store_id, terminal_id, billing_session_id,
            event_type, actor_id, staff_member_id, actor_role, reason, metadata, created_at
        ) VALUES (
            gen_random_uuid(), p_order_id, v_store_id, v_terminal.id, v_billing_session.id,
            'QUEUED_FOR_REVIEW', v_actor_id, v_resolved_staff_member_id, v_profile.role,
            CASE
                WHEN v_billing_session.status = 'STOPPED' THEN 'Offline order synced after billing session stopped (fail-closed owner review).'
                ELSE 'Offline order synced without live checkout authorization (fail-closed owner review).'
            END,
            pg_catalog.jsonb_build_object(
                'client_completed_at', v_completed_at,
                'client_timestamp_untrusted', true,
                'server_received_date', v_server_received_date,
                'claimed_business_date', v_claimed_date,
                'claimed_business_date_valid', v_claimed_valid,
                'session_status', v_billing_session.status,
                'session_started_at', v_billing_session.started_at,
                'session_stopped_at', v_billing_session.stopped_at,
                'total_paise', v_total_paise,
                'actor_id', v_actor_id,
                'actor_name', v_profile.full_name,
                'staff_member_id', v_resolved_staff_member_id,
                'staff_member_name', v_staff_full_name,
                'cashier_code', v_staff_cashier_code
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
            'business_date', v_server_received_date,
            'server_received_date', v_server_received_date,
            'claimed_business_date', v_claimed_date,
            'claimed_business_date_valid', v_claimed_valid,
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

    -- =========================================================================
    -- BRANCH B: LIVE CHECKOUT (STRICT PAYMENT-BOUND AUTHORIZATION TOKEN REQUIRED)
    -- =========================================================================
    IF v_billing_session.status IS DISTINCT FROM 'ACTIVE' THEN
        RAISE EXCEPTION 'Billing session inactive: Billing is currently STOPPED for terminal %. Live checkout cannot complete on a stopped session.', v_terminal.id;
    END IF;

    SELECT id INTO v_active_terminal_session
    FROM public.billing_sessions
    WHERE terminal_id = v_terminal.id AND status = 'ACTIVE'
    LIMIT 1;
    IF NOT FOUND OR v_active_terminal_session.id IS DISTINCT FROM v_billing_session.id THEN
        RAISE EXCEPTION 'Billing session inactive: Billing session % is not currently active for terminal %.', v_billing_session.id, v_terminal.id;
    END IF;

    IF v_clean_token IS NULL THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Missing live checkout authorization token.';
    END IF;

    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_clean_token, 'UTF8')), 'hex');

    -- Level 6: Lock live_checkout_authorizations row FOR UPDATE to prevent double consumption
    SELECT * INTO v_auth
    FROM public.live_checkout_authorizations
    WHERE token_hash = v_token_hash
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Invalid checkout authorization token.';
    END IF;

    IF v_auth.revoked_at IS NOT NULL THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Checkout authorization token has been revoked (%).', COALESCE(v_auth.revoked_reason, 'REVOKED');
    END IF;

    IF v_auth.consumed_at IS NOT NULL THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Checkout authorization token has already been used (replay rejected).';
    END IF;

    -- Post-lock authoritative timestamp used for expiry, server_received_at, and midnight IST business_date
    v_server_now := pg_catalog.clock_timestamp();

    IF v_auth.expires_at <= v_server_now THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Checkout authorization token has expired.';
    END IF;

    IF v_auth.actor_type IS DISTINCT FROM 'supabase_user' OR v_auth.actor_user_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Token belongs to a different cashier or authentication session.';
    END IF;

    IF v_auth.order_id IS DISTINCT FROM p_order_id
       OR v_auth.store_id IS DISTINCT FROM v_store_id
       OR v_auth.terminal_id IS DISTINCT FROM v_terminal.id
       OR v_auth.billing_session_id IS DISTINCT FROM v_billing_session.id THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Token does not match this order, store, terminal, or billing session.';
    END IF;

    v_payload_hash := public.compute_checkout_payload_hash(
        v_store_id, v_terminal.id, v_billing_session.id, p_order_id,
        'supabase_user', v_actor_id, v_resolved_staff_member_id,
        v_resolved_items, v_discount_basis_points,
        v_discount_type, p_discount_reason,
        v_subtotal_paise, v_discount_paise, v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
        v_normalized_payments
    );

    IF v_auth.payload_hash IS DISTINCT FROM v_payload_hash THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Checkout payload or payment details were modified after authorization.';
    END IF;

    -- Live checkout authoritative business_date ALWAYS derives from post-lock server clock_timestamp() (Midnight IST)
    v_business_date := public.resolve_business_date(v_store_id, v_server_now);
    v_completed_at := v_server_now;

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
    PERFORM pg_catalog.set_config('app.live_checkout_auth_rpc', 'true', true);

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
            nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), ''), v_server_now
        );
    END LOOP;

    UPDATE public.live_checkout_authorizations
    SET consumed_at = v_server_now,
        consumed_order_id = p_order_id
    WHERE id = v_auth.id;

    PERFORM pg_catalog.set_config('app.live_checkout_auth_rpc', 'false', true);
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
        'server_received_at', v_server_now,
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
    UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, UUID, BIGINT, BIGINT, UUID, UUID, TEXT, TEXT
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_pos_checkout(
    UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, UUID, BIGINT, BIGINT, UUID, UUID, TEXT, TEXT
) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. HARDENED complete_pos_checkout_as_staff() (PIN STAFF — SERVICE_ROLE ONLY)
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
    p_billing_session_id UUID DEFAULT NULL,
    p_live_checkout_token TEXT DEFAULT NULL,
    p_submission_mode TEXT DEFAULT 'LIVE'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_staff_session RECORD;
    v_store_id UUID;
    v_mode TEXT;
    v_resolved_terminal_id UUID;
    v_terminal RECORD;
    v_billing_session RECORD;
    v_active_terminal_session RECORD;
    v_resolved_staff_member_id UUID;
    v_staff_member RECORD;
    v_existing_order public.orders%ROWTYPE;
    v_existing_delayed public.delayed_offline_orders%ROWTYPE;
    v_existing_payments JSONB;
    v_existing_delayed_payments JSONB;
    v_token_terminal TEXT;
    v_token_seq INT;
    v_completed_at TIMESTAMPTZ;
    v_business_date DATE;
    v_server_received_date DATE;
    v_claimed_date DATE;
    v_claimed_valid BOOLEAN := false;

    v_pay_norm JSONB;
    v_normalized_payments JSONB;
    v_payment_sum BIGINT;
    v_pricing JSONB;
    v_resolved_items JSONB;
    v_subtotal_paise BIGINT;
    v_discount_paise BIGINT;
    v_discount_percent NUMERIC;
    v_discount_basis_points BIGINT;
    v_discount_type TEXT;
    v_tax_paise BIGINT;
    v_cgst_paise BIGINT;
    v_sgst_paise BIGINT;
    v_total_paise BIGINT;

    v_clean_token TEXT;
    v_token_hash TEXT;
    v_auth public.live_checkout_authorizations%ROWTYPE;
    v_payload_hash TEXT;

    v_pay JSONB;
    v_server_now TIMESTAMPTZ;
BEGIN
    SELECT * INTO v_staff_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    v_store_id := v_staff_session.store_id;

    -- Strictly bind submitted staff_member_id to the authenticated PIN session
    -- across BOTH LIVE and OFFLINE_SYNC modes (and before any idempotent retry lookup).
    IF p_staff_member_id IS NOT NULL AND p_staff_member_id IS DISTINCT FROM v_staff_session.staff_member_id THEN
        RAISE EXCEPTION 'Unauthorized: Cashier impersonation denied.';
    END IF;
    v_resolved_staff_member_id := v_staff_session.staff_member_id;

    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Order ID is required.';
    END IF;

    v_mode := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_submission_mode, 'LIVE')));
    IF v_mode NOT IN ('LIVE', 'OFFLINE_SYNC') THEN
        RAISE EXCEPTION 'Validation error: Invalid submission mode "%". Allowed: LIVE, OFFLINE_SYNC.', p_submission_mode;
    END IF;

    v_clean_token := nullif(pg_catalog.btrim(COALESCE(p_live_checkout_token, '')), '');
    IF v_mode = 'OFFLINE_SYNC' AND v_clean_token IS NOT NULL THEN
        RAISE EXCEPTION 'Validation error: Offline synchronization must be separated from live checkout authorization and cannot include a live checkout token.';
    END IF;

    IF p_client_completed_at IS NOT NULL AND p_client_completed_at > (pg_catalog.clock_timestamp() + INTERVAL '15 minutes') THEN
        RAISE EXCEPTION 'Validation error: Client completion timestamp cannot be in the future.';
    END IF;

    v_pay_norm := public.normalize_checkout_payments(p_payments);
    v_normalized_payments := v_pay_norm->'payments';
    v_payment_sum := (v_pay_norm->>'payment_sum_paise')::BIGINT;

    -- Level 1: Order advisory lock
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_order_id::text));

    -- Level 2A: Idempotent check on finalized public.orders
    SELECT * INTO v_existing_order FROM public.orders WHERE id = p_order_id FOR UPDATE;

    IF FOUND THEN
        -- Existing order must belong to the exact same store AND authenticated PIN staff actor.
        -- Never return another cashier's or Supabase-user-owned order merely because store_id matches.
        IF v_existing_order.store_id IS DISTINCT FROM v_store_id
           OR v_existing_order.cashier_id IS NOT NULL
           OR v_existing_order.staff_member_id IS DISTINCT FROM v_staff_session.staff_member_id THEN
            RAISE EXCEPTION 'Unauthorized: Order ID % belongs to another store or cashier.', p_order_id;
        END IF;

        IF v_existing_order.status = 'COMPLETED' THEN
            IF p_terminal_id IS NOT NULL AND p_terminal_id IS DISTINCT FROM v_existing_order.terminal_id THEN
                RAISE EXCEPTION 'Terminal attribution mismatch: Existing completed order belongs to terminal %, not %.',
                    v_existing_order.terminal_id, p_terminal_id;
            END IF;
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

            SELECT COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'method', p.method,
                        'amount_paise', p.amount_paise,
                        'upi_utr', nullif(pg_catalog.btrim(COALESCE(p.upi_utr, '')), '')
                    )
                    ORDER BY p.method ASC, p.amount_paise ASC, COALESCE(nullif(pg_catalog.btrim(COALESCE(p.upi_utr, '')), ''), '') ASC
                ),
                '[]'::jsonb
            )
            INTO v_existing_payments
            FROM public.payments p
            WHERE p.order_id = v_existing_order.id;

            IF v_existing_payments IS DISTINCT FROM v_normalized_payments THEN
                RAISE EXCEPTION 'Payment tampering rejected: Submitted payment breakdown does not match existing finalized order.';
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

    -- Level 2B: Idempotent check on public.delayed_offline_orders
    SELECT * INTO v_existing_delayed FROM public.delayed_offline_orders WHERE id = p_order_id FOR UPDATE;

    IF FOUND THEN
        -- Existing delayed order must belong to the exact same store AND authenticated PIN staff actor.
        IF v_existing_delayed.store_id IS DISTINCT FROM v_store_id
           OR v_existing_delayed.cashier_id IS NOT NULL
           OR v_existing_delayed.staff_member_id IS DISTINCT FROM v_staff_session.staff_member_id THEN
            RAISE EXCEPTION 'Unauthorized: Delayed order ID % belongs to another store or cashier.', p_order_id;
        END IF;
        IF p_terminal_id IS NOT NULL AND p_terminal_id IS DISTINCT FROM v_existing_delayed.terminal_id THEN
            RAISE EXCEPTION 'Terminal attribution mismatch: Existing delayed order belongs to terminal %, not %.',
                v_existing_delayed.terminal_id, p_terminal_id;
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

        v_existing_delayed_payments := (public.normalize_checkout_payments(v_existing_delayed.payments))->'payments';
        IF v_existing_delayed_payments IS DISTINCT FROM v_normalized_payments THEN
            RAISE EXCEPTION 'Payment tampering rejected: Submitted payment breakdown does not match existing delayed order.';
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
                'server_received_date', v_existing_delayed.server_received_date,
                'claimed_business_date', v_existing_delayed.claimed_business_date,
                'claimed_business_date_valid', v_existing_delayed.claimed_business_date_valid,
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
            'server_received_date', v_existing_delayed.server_received_date,
            'claimed_business_date', v_existing_delayed.claimed_business_date,
            'claimed_business_date_valid', v_existing_delayed.claimed_business_date_valid,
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

    -- Level 3: Terminal advisory lock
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
    IF v_billing_session.status NOT IN ('ACTIVE', 'STOPPED') THEN
        RAISE EXCEPTION 'Validation error: Billing session % has invalid status %.', v_billing_session.id, v_billing_session.status;
    END IF;

    -- Re-verify authenticated PIN staff member is active and still belongs to this store
    -- in BOTH LIVE and OFFLINE_SYNC modes (never fall back to billing_session.staff_member_id).
    SELECT id, store_id, full_name, cashier_code, is_active
    INTO v_staff_member
    FROM public.staff_members
    WHERE id = v_resolved_staff_member_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Validation error: Staff member % does not exist.', v_resolved_staff_member_id;
    END IF;
    IF NOT COALESCE(v_staff_member.is_active, false) THEN
        RAISE EXCEPTION 'Validation error: Authenticated staff member is inactive and cannot process orders.';
    END IF;
    IF v_staff_member.store_id IS DISTINCT FROM v_store_id THEN
        RAISE EXCEPTION 'Unauthorized: Staff member does not belong to this store.';
    END IF;

    v_pricing := public.resolve_and_price_checkout_items(
        p_items, p_discount_percent, p_discount_type, p_expected_subtotal_paise, p_expected_total_paise
    );

    v_resolved_items := v_pricing->'items';
    v_discount_percent := (v_pricing->>'discount_percent')::NUMERIC;
    v_discount_basis_points := (v_pricing->>'discount_basis_points')::BIGINT;
    v_discount_type := v_pricing->>'discount_type';
    v_subtotal_paise := (v_pricing->>'subtotal_paise')::BIGINT;
    v_discount_paise := (v_pricing->>'discount_paise')::BIGINT;
    v_tax_paise := (v_pricing->>'tax_paise')::BIGINT;
    v_cgst_paise := (v_pricing->>'cgst_paise')::BIGINT;
    v_sgst_paise := (v_pricing->>'sgst_paise')::BIGINT;
    v_total_paise := (v_pricing->>'total_paise')::BIGINT;

    IF v_payment_sum IS DISTINCT FROM v_total_paise THEN
        RAISE EXCEPTION 'Payment validation failed: Tendered payment total % paise does not match authoritative order total % paise.',
            v_payment_sum, v_total_paise;
    END IF;

    v_token_terminal := COALESCE(nullif(pg_catalog.btrim(p_token_terminal), ''), 'T1');

    -- =========================================================================
    -- BRANCH A: OFFLINE_SYNC (FAIL-CLOSED — ALWAYS REQUIRES OWNER REVIEW)
    -- =========================================================================
    IF v_mode = 'OFFLINE_SYNC' THEN
        v_server_now := pg_catalog.clock_timestamp();
        v_completed_at := COALESCE(p_client_completed_at, v_server_now);
        v_server_received_date := public.resolve_business_date(v_store_id, v_server_now);

        IF p_client_completed_at IS NOT NULL THEN
            v_claimed_date := public.resolve_business_date(v_store_id, p_client_completed_at);
            IF p_client_completed_at >= (v_billing_session.started_at - INTERVAL '5 minutes')
               AND (v_billing_session.stopped_at IS NULL OR p_client_completed_at <= (v_billing_session.stopped_at + INTERVAL '5 minutes'))
               AND v_claimed_date <= v_server_received_date
               AND v_claimed_date >= (v_server_received_date - INTERVAL '31 days')::DATE THEN
                v_claimed_valid := true;
            ELSE
                v_claimed_date := NULL;
                v_claimed_valid := false;
            END IF;
        END IF;

        PERFORM pg_catalog.set_config('app.delayed_order_rpc', 'true', true);

        INSERT INTO public.delayed_offline_orders (
            id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id,
            token_terminal, token_seq, subtotal_paise, discount_paise, discount_percent,
            discount_type, discount_reason, tax_paise, cgst_paise, sgst_paise, total_paise,
            items, payments, client_completed_at, client_timestamp_untrusted,
            business_date, server_received_date, claimed_business_date, claimed_business_date_valid,
            queue_reason_code, server_received_at, review_status, created_at, updated_at
        ) VALUES (
            p_order_id, v_store_id, v_terminal.id, v_billing_session.id, NULL, v_resolved_staff_member_id,
            v_token_terminal, CASE WHEN p_token_seq IS NOT NULL AND p_token_seq > 0 THEN p_token_seq ELSE NULL END,
            v_subtotal_paise, v_discount_paise, v_discount_percent, v_discount_type,
            nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''),
            v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
            v_resolved_items, v_normalized_payments, v_completed_at, true,
            v_server_received_date, v_server_received_date, v_claimed_date, v_claimed_valid,
            CASE WHEN v_billing_session.status = 'STOPPED' THEN 'OFFLINE_SESSION_STOPPED' ELSE 'OFFLINE_NO_LIVE_AUTH' END,
            v_server_now, 'PENDING_REVIEW', v_server_now, v_server_now
        );

        INSERT INTO public.delayed_offline_order_events (
            id, delayed_order_id, store_id, terminal_id, billing_session_id,
            event_type, actor_id, staff_member_id, actor_role, reason, metadata, created_at
        ) VALUES (
            gen_random_uuid(), p_order_id, v_store_id, v_terminal.id, v_billing_session.id,
            'QUEUED_FOR_REVIEW', NULL, v_resolved_staff_member_id, 'staff',
            CASE
                WHEN v_billing_session.status = 'STOPPED' THEN 'Offline order synced after billing session stopped (fail-closed owner review).'
                ELSE 'Offline order synced without live checkout authorization (fail-closed owner review).'
            END,
            pg_catalog.jsonb_build_object(
                'client_completed_at', v_completed_at,
                'client_timestamp_untrusted', true,
                'server_received_date', v_server_received_date,
                'claimed_business_date', v_claimed_date,
                'claimed_business_date_valid', v_claimed_valid,
                'session_status', v_billing_session.status,
                'session_started_at', v_billing_session.started_at,
                'session_stopped_at', v_billing_session.stopped_at,
                'total_paise', v_total_paise,
                'staff_member_id', v_resolved_staff_member_id,
                'actor_name', v_staff_member.full_name,
                'cashier_code', v_staff_member.cashier_code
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
            'business_date', v_server_received_date,
            'server_received_date', v_server_received_date,
            'claimed_business_date', v_claimed_date,
            'claimed_business_date_valid', v_claimed_valid,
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

    -- =========================================================================
    -- BRANCH B: LIVE CHECKOUT (STRICT PAYMENT-BOUND AUTHORIZATION TOKEN REQUIRED)
    -- =========================================================================
    IF v_billing_session.status IS DISTINCT FROM 'ACTIVE' THEN
        RAISE EXCEPTION 'Billing session inactive: Billing is currently STOPPED for terminal %. Live checkout cannot complete on a stopped session.', v_terminal.id;
    END IF;

    SELECT id INTO v_active_terminal_session
    FROM public.billing_sessions
    WHERE terminal_id = v_terminal.id AND status = 'ACTIVE'
    LIMIT 1;
    IF NOT FOUND OR v_active_terminal_session.id IS DISTINCT FROM v_billing_session.id THEN
        RAISE EXCEPTION 'Billing session inactive: Billing session % is not currently active for terminal %.', v_billing_session.id, v_terminal.id;
    END IF;

    IF v_clean_token IS NULL THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Missing live checkout authorization token.';
    END IF;

    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_clean_token, 'UTF8')), 'hex');

    -- Level 6: Lock live_checkout_authorizations row FOR UPDATE
    SELECT * INTO v_auth
    FROM public.live_checkout_authorizations
    WHERE token_hash = v_token_hash
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Invalid checkout authorization token.';
    END IF;

    IF v_auth.revoked_at IS NOT NULL THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Checkout authorization token has been revoked (%).', COALESCE(v_auth.revoked_reason, 'REVOKED');
    END IF;

    IF v_auth.consumed_at IS NOT NULL THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Checkout authorization token has already been used (replay rejected).';
    END IF;

    v_server_now := pg_catalog.clock_timestamp();

    IF v_auth.expires_at <= v_server_now THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Checkout authorization token has expired.';
    END IF;

    IF v_auth.actor_type IS DISTINCT FROM 'staff_pin' OR v_auth.actor_staff_member_id IS DISTINCT FROM v_staff_session.staff_member_id THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Token belongs to a different cashier or authentication session.';
    END IF;

    IF v_auth.order_id IS DISTINCT FROM p_order_id
       OR v_auth.store_id IS DISTINCT FROM v_store_id
       OR v_auth.terminal_id IS DISTINCT FROM v_terminal.id
       OR v_auth.billing_session_id IS DISTINCT FROM v_billing_session.id THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Token does not match this order, store, terminal, or billing session.';
    END IF;

    v_payload_hash := public.compute_checkout_payload_hash(
        v_store_id, v_terminal.id, v_billing_session.id, p_order_id,
        'staff_pin', v_staff_session.staff_member_id, v_resolved_staff_member_id,
        v_resolved_items, v_discount_basis_points,
        v_discount_type, p_discount_reason,
        v_subtotal_paise, v_discount_paise, v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
        v_normalized_payments
    );

    IF v_auth.payload_hash IS DISTINCT FROM v_payload_hash THEN
        RAISE EXCEPTION 'Live checkout authorization rejected: Checkout payload or payment details were modified after authorization.';
    END IF;

    v_business_date := public.resolve_business_date(v_store_id, v_server_now);
    v_completed_at := v_server_now;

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
    PERFORM pg_catalog.set_config('app.live_checkout_auth_rpc', 'true', true);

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
            nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), ''), v_server_now
        );
    END LOOP;

    UPDATE public.live_checkout_authorizations
    SET consumed_at = v_server_now,
        consumed_order_id = p_order_id
    WHERE id = v_auth.id;

    PERFORM pg_catalog.set_config('app.live_checkout_auth_rpc', 'false', true);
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
        'server_received_at', v_server_now,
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
    TEXT, UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, BIGINT, BIGINT, UUID, UUID, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_pos_checkout_as_staff(
    TEXT, UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, BIGINT, BIGINT, UUID, UUID, TEXT, TEXT
) TO service_role;

-- -----------------------------------------------------------------------------
-- 4. OWNER-OPERATED BILLING SESSION ATTRIBUTION SAFETY (NULL staff_member_id)
-- -----------------------------------------------------------------------------
-- Fix PL/pgSQL unassigned RECORD reference when owner starts/stops a billing
-- session without a staff_member_id (preserving legitimate owner attribution).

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
    v_staff_full_name TEXT := NULL;
    v_staff_cashier_code TEXT := NULL;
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

        v_staff_full_name := v_staff_member.full_name;
        v_staff_cashier_code := v_staff_member.cashier_code;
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
            'staff_name', v_staff_full_name,
            'cashier_code', v_staff_cashier_code,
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
        'staff_member_name', v_staff_full_name,
        'cashier_code', v_staff_cashier_code,
        'order_count', 0,
        'sales_total_paise', 0,
        'last_synced_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.start_billing_session(UUID, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_billing_session(UUID, UUID, UUID) TO authenticated, service_role;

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
    v_staff_full_name TEXT := NULL;
    v_staff_cashier_code TEXT := NULL;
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

        IF FOUND THEN
            v_staff_full_name := v_staff_member.full_name;
            v_staff_cashier_code := v_staff_member.cashier_code;
        END IF;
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
            'staff_name', v_staff_full_name,
            'cashier_code', v_staff_cashier_code,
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
        'staff_member_name', v_staff_full_name,
        'cashier_code', v_staff_cashier_code,
        'stop_reason', v_reason,
        'order_count', v_order_count,
        'sales_total_paise', v_sales_total,
        'last_synced_at', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.stop_billing_session(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stop_billing_session(UUID, TEXT) TO authenticated, service_role;
