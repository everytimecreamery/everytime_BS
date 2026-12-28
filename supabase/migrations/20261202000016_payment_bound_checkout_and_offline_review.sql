-- =============================================================================
-- EVERYTIME CREAMERY — REVISION 6 MIGRATION 16:
-- PAYMENT-BOUND LIVE CHECKOUT AUTHORIZATION & FAIL-CLOSED OFFLINE REVIEW
-- Migration: 20261202000016_payment_bound_checkout_and_offline_review.sql
--
-- Scope:
--   1. Internal canonical payment normalization & validation helper:
--      public.normalize_checkout_payments(JSONB)
--      - Validates 1..20 positive-integer paise tenders, method in (cash, upi, card),
--        UPI UTR allowed strictly on UPI tenders (trimmed, max 100 chars, no control chars),
--        deterministically sorted so ANY mutation to method, split allocation, or UPI UTR
--        changes the canonical JSONB and invalidates live checkout authorization.
--   2. Internal authoritative item/discount/tax pricing & payload-hashing helpers:
--      public.resolve_and_price_checkout_items(...)
--      public.compute_checkout_payload_hash(...)
--      - Cryptographic SHA-256 hash using built-in pg_catalog.sha256 binding store,
--        terminal, billing session, order ID, actor identity, resolved items, discount,
--        authoritative totals, payment methods, split allocations, and UPI UTRs.
--   3. public.live_checkout_authorizations table (SHA-256 token_hash only; raw token
--      never stored; RLS enabled with zero direct client access; RPC-only guard trigger).
--   4. Live checkout token minting RPCs:
--      - public.prepare_live_checkout(...) (authenticated, service_role)
--      - public.prepare_live_checkout_as_staff(...) (service_role only)
--   5. Hardened checkout RPCs (complete_pos_checkout & complete_pos_checkout_as_staff):
--      - Separate LIVE checkout (requires valid, unconsumed, unexpired, same-actor,
--        payload-hash-matched live checkout token; stamps authoritative post-lock
--        clock_timestamp() and midnight-IST business_date from server time) from
--        OFFLINE_SYNC (forbids live token; ALWAYS fails closed to
--        public.delayed_offline_orders with review_status = 'PENDING_REVIEW' even when
--        the billing session is currently ACTIVE).
--   6. Strict two-choice Owner approval date validation at the database layer:
--      - Extends public.delayed_offline_orders with server_received_date,
--        claimed_business_date, claimed_business_date_valid,
--        approved_business_date_choice, approved_business_date, and queue_reason_code.
--      - Table-level CHECK constraint chk_delayed_approved_date_strict guarantees ONLY
--        SERVER_RECEIVED_DATE or a validated CLAIMED_DATE can ever be approved.
--      - Hardens review_delayed_offline_order() to reject arbitrary dates and stamp
--        public.orders.business_date with the validated approved date.
--
-- Invariants preserved:
--   - Strict canonical lock order:
--     Level 1 (order advisory) -> Level 2 (orders/delayed row) -> Level 3 (terminal advisory)
--     -> Level 4 (terminals row) -> Level 5 (billing_sessions row) -> Level 6 (live_checkout_authorizations row)
--   - Post-lock pg_catalog.clock_timestamp() for all authoritative write timestamps.
--   - Migration 14 backup tables, Migration 15 backup tables, historical orders,
--     NO REFUNDS, financial immutability, RLS, and least-privilege grants preserved.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. INTERNAL HELPERS: PAYMENT NORMALIZATION, ITEM PRICING, PAYLOAD HASHING
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.normalize_checkout_payments(
    p_payments JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_pay JSONB;
    v_pay_method TEXT;
    v_pay_amount_raw TEXT;
    v_pay_amount BIGINT;
    v_pay_utr TEXT;
    v_unsorted JSONB := '[]'::jsonb;
    v_sorted JSONB;
    v_sum BIGINT := 0;
BEGIN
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
        IF v_pay_utr IS NOT NULL THEN
            IF v_pay_method <> 'upi' THEN
                RAISE EXCEPTION 'Payment validation failed: UPI UTR is only permitted on UPI payment tenders, not %.', pg_catalog.upper(v_pay_method);
            END IF;
            IF pg_catalog.char_length(v_pay_utr) > 100 THEN
                RAISE EXCEPTION 'Payment validation failed: UPI UTR must be 100 characters or fewer.';
            END IF;
            IF v_pay_utr ~ E'[\\x00-\\x1f\\x7f]' THEN
                RAISE EXCEPTION 'Payment validation failed: UPI UTR contains invalid control characters.';
            END IF;
        END IF;

        v_sum := v_sum + v_pay_amount;
        v_unsorted := v_unsorted || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
                'method', v_pay_method,
                'amount_paise', v_pay_amount,
                'upi_utr', v_pay_utr
            )
        );
    END LOOP;

    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            elem ORDER BY
                (elem->>'method') ASC,
                ((elem->>'amount_paise')::BIGINT) ASC,
                COALESCE(elem->>'upi_utr', '') ASC
        ),
        '[]'::jsonb
    )
    INTO v_sorted
    FROM pg_catalog.jsonb_array_elements(v_unsorted) AS elem;

    RETURN pg_catalog.jsonb_build_object(
        'payments', v_sorted,
        'payment_sum_paise', v_sum
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_and_price_checkout_items(
    p_items JSONB,
    p_discount_percent NUMERIC DEFAULT 0,
    p_discount_type TEXT DEFAULT NULL,
    p_expected_subtotal_paise BIGINT DEFAULT NULL,
    p_expected_total_paise BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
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
    v_subtotal_paise BIGINT := 0;
    v_discount_paise BIGINT := 0;
    v_discounted_subtotal BIGINT := 0;
    v_tax_paise BIGINT := 0;
    v_cgst_paise BIGINT := 0;
    v_sgst_paise BIGINT := 0;
    v_total_paise BIGINT := 0;
BEGIN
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

    RETURN pg_catalog.jsonb_build_object(
        'items', v_resolved_items,
        'discount_percent', v_discount_percent,
        'discount_basis_points', v_discount_basis_points,
        'discount_type', v_discount_type,
        'subtotal_paise', v_subtotal_paise,
        'discount_paise', v_discount_paise,
        'tax_paise', v_tax_paise,
        'cgst_paise', v_cgst_paise,
        'sgst_paise', v_sgst_paise,
        'total_paise', v_total_paise
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.compute_checkout_payload_hash(
    p_store_id UUID,
    p_terminal_id UUID,
    p_billing_session_id UUID,
    p_order_id UUID,
    p_actor_type TEXT,
    p_actor_id UUID,
    p_resolved_staff_member_id UUID,
    p_resolved_items JSONB,
    p_discount_basis_points BIGINT,
    p_discount_type TEXT,
    p_discount_reason TEXT,
    p_subtotal_paise BIGINT,
    p_discount_paise BIGINT,
    p_tax_paise BIGINT,
    p_cgst_paise BIGINT,
    p_sgst_paise BIGINT,
    p_total_paise BIGINT,
    p_normalized_payments JSONB
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_canonical_items JSONB;
    v_canonical_payments JSONB;
    v_payload JSONB;
BEGIN
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'menu_item_id', elem->>'menu_item_id',
                'variant_label', elem->>'variant_label',
                'addon_label', elem->>'addon_label',
                'quantity', (elem->>'quantity')::INT,
                'unit_price_paise', (elem->>'unit_price_paise')::BIGINT,
                'addon_price_paise', (elem->>'addon_price_paise')::BIGINT,
                'total_price_paise', (elem->>'total_price_paise')::BIGINT
            )
            ORDER BY
                COALESCE(elem->>'menu_item_id', '') ASC,
                COALESCE(elem->>'variant_label', '') ASC,
                COALESCE(elem->>'addon_label', '') ASC,
                ((elem->>'unit_price_paise')::BIGINT) ASC,
                ((elem->>'addon_price_paise')::BIGINT) ASC,
                ((elem->>'quantity')::INT) ASC
        ),
        '[]'::jsonb
    )
    INTO v_canonical_items
    FROM pg_catalog.jsonb_array_elements(COALESCE(p_resolved_items, '[]'::jsonb)) AS elem;

    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'method', elem->>'method',
                'amount_paise', (elem->>'amount_paise')::BIGINT,
                'upi_utr', elem->>'upi_utr'
            )
            ORDER BY
                COALESCE(elem->>'method', '') ASC,
                ((elem->>'amount_paise')::BIGINT) ASC,
                COALESCE(elem->>'upi_utr', '') ASC
        ),
        '[]'::jsonb
    )
    INTO v_canonical_payments
    FROM pg_catalog.jsonb_array_elements(COALESCE(p_normalized_payments, '[]'::jsonb)) AS elem;

    v_payload := pg_catalog.jsonb_build_object(
        'v', 6,
        'store_id', p_store_id,
        'terminal_id', p_terminal_id,
        'billing_session_id', p_billing_session_id,
        'order_id', p_order_id,
        'actor_type', p_actor_type,
        'actor_id', p_actor_id,
        'resolved_staff_member_id', p_resolved_staff_member_id,
        'items', v_canonical_items,
        'discount_basis_points', COALESCE(p_discount_basis_points, 0),
        'discount_type', p_discount_type,
        'discount_reason', nullif(pg_catalog.btrim(COALESCE(p_discount_reason, '')), ''),
        'subtotal_paise', p_subtotal_paise,
        'discount_paise', p_discount_paise,
        'tax_paise', p_tax_paise,
        'cgst_paise', p_cgst_paise,
        'sgst_paise', p_sgst_paise,
        'total_paise', p_total_paise,
        'payments', v_canonical_payments
    );

    RETURN pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(v_payload::TEXT, 'UTF8')),
        'hex'
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.normalize_checkout_payments(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.resolve_and_price_checkout_items(JSONB, NUMERIC, TEXT, BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compute_checkout_payload_hash(
    UUID, UUID, UUID, UUID, TEXT, UUID, UUID, JSONB, BIGINT, TEXT, TEXT, BIGINT, BIGINT, BIGINT, BIGINT, BIGINT, BIGINT, JSONB
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.normalize_checkout_payments(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_and_price_checkout_items(JSONB, NUMERIC, TEXT, BIGINT, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.compute_checkout_payload_hash(
    UUID, UUID, UUID, UUID, TEXT, UUID, UUID, JSONB, BIGINT, TEXT, TEXT, BIGINT, BIGINT, BIGINT, BIGINT, BIGINT, BIGINT, JSONB
) TO service_role;

-- -----------------------------------------------------------------------------
-- 2. PAYMENT-BOUND LIVE CHECKOUT AUTHORIZATIONS TABLE & GUARD TRIGGER
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.live_checkout_authorizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    token_hash TEXT NOT NULL UNIQUE,
    order_id UUID NOT NULL,
    store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
    terminal_id UUID NOT NULL REFERENCES public.terminals(id) ON DELETE RESTRICT,
    billing_session_id UUID NOT NULL REFERENCES public.billing_sessions(id) ON DELETE RESTRICT,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('supabase_user', 'staff_pin')),
    actor_user_id UUID REFERENCES public.profiles(id) ON DELETE RESTRICT,
    actor_staff_member_id UUID REFERENCES public.staff_members(id) ON DELETE RESTRICT,
    resolved_staff_member_id UUID REFERENCES public.staff_members(id) ON DELETE RESTRICT,
    payload_hash TEXT NOT NULL,
    subtotal_paise BIGINT NOT NULL CHECK (subtotal_paise >= 0),
    discount_paise BIGINT NOT NULL DEFAULT 0 CHECK (discount_paise >= 0),
    tax_paise BIGINT NOT NULL DEFAULT 0 CHECK (tax_paise >= 0),
    total_paise BIGINT NOT NULL CHECK (total_paise > 0),
    normalized_payments JSONB NOT NULL,
    issued_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    consumed_order_id UUID REFERENCES public.orders(id) ON DELETE RESTRICT,
    revoked_at TIMESTAMPTZ,
    revoked_reason TEXT,
    CONSTRAINT chk_live_auth_actor_present CHECK (
        (actor_type = 'supabase_user' AND actor_user_id IS NOT NULL)
        OR
        (actor_type = 'staff_pin' AND actor_staff_member_id IS NOT NULL)
    ),
    CONSTRAINT chk_live_auth_expiry_valid CHECK (expires_at > issued_at),
    CONSTRAINT chk_live_auth_consumed_valid CHECK (
        (consumed_at IS NULL AND consumed_order_id IS NULL)
        OR
        (consumed_at IS NOT NULL AND consumed_order_id = order_id)
    ),
    CONSTRAINT chk_live_auth_not_both_consumed_and_revoked CHECK (
        NOT (consumed_at IS NOT NULL AND revoked_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_live_checkout_auth_order_active
    ON public.live_checkout_authorizations (order_id)
    WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_live_checkout_auth_expires
    ON public.live_checkout_authorizations (expires_at);

CREATE INDEX IF NOT EXISTS idx_live_checkout_auth_session
    ON public.live_checkout_authorizations (billing_session_id);

CREATE OR REPLACE FUNCTION public.trg_guard_live_checkout_authorizations()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF pg_catalog.current_setting('app.live_checkout_auth_rpc', true) IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Security violation: Direct % on live_checkout_authorizations is prohibited. Use prepare_live_checkout() / complete_pos_checkout().', TG_OP;
    END IF;

    IF TG_OP = 'DELETE' THEN
        IF OLD.consumed_at IS NOT NULL THEN
            RAISE EXCEPTION 'Financial audit violation: Consumed live checkout authorizations cannot be deleted.';
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF OLD.id IS DISTINCT FROM NEW.id
           OR OLD.token_hash IS DISTINCT FROM NEW.token_hash
           OR OLD.order_id IS DISTINCT FROM NEW.order_id
           OR OLD.store_id IS DISTINCT FROM NEW.store_id
           OR OLD.terminal_id IS DISTINCT FROM NEW.terminal_id
           OR OLD.billing_session_id IS DISTINCT FROM NEW.billing_session_id
           OR OLD.actor_type IS DISTINCT FROM NEW.actor_type
           OR OLD.actor_user_id IS DISTINCT FROM NEW.actor_user_id
           OR OLD.actor_staff_member_id IS DISTINCT FROM NEW.actor_staff_member_id
           OR OLD.resolved_staff_member_id IS DISTINCT FROM NEW.resolved_staff_member_id
           OR OLD.payload_hash IS DISTINCT FROM NEW.payload_hash
           OR OLD.subtotal_paise IS DISTINCT FROM NEW.subtotal_paise
           OR OLD.discount_paise IS DISTINCT FROM NEW.discount_paise
           OR OLD.tax_paise IS DISTINCT FROM NEW.tax_paise
           OR OLD.total_paise IS DISTINCT FROM NEW.total_paise
           OR OLD.normalized_payments IS DISTINCT FROM NEW.normalized_payments
           OR OLD.issued_at IS DISTINCT FROM NEW.issued_at
           OR OLD.expires_at IS DISTINCT FROM NEW.expires_at THEN
            RAISE EXCEPTION 'Security violation: Live checkout authorization bindings are immutable.';
        END IF;

        IF OLD.revoked_at IS NOT NULL THEN
            RAISE EXCEPTION 'Security violation: Revoked live checkout authorization cannot be modified or reused.';
        END IF;

        IF OLD.consumed_at IS NOT NULL THEN
            RAISE EXCEPTION 'Security violation: Consumed live checkout authorization cannot be modified or reused.';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_guard_live_checkout_authorizations() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_live_checkout_authorizations ON public.live_checkout_authorizations;
CREATE TRIGGER trg_guard_live_checkout_authorizations
    BEFORE INSERT OR UPDATE OR DELETE ON public.live_checkout_authorizations
    FOR EACH ROW
    EXECUTE PROCEDURE public.trg_guard_live_checkout_authorizations();

ALTER TABLE public.live_checkout_authorizations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_checkout_authorizations FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.live_checkout_authorizations TO service_role;

-- -----------------------------------------------------------------------------
-- 3. EXTEND public.delayed_offline_orders FOR STRICT TWO-CHOICE APPROVAL DATES
-- -----------------------------------------------------------------------------

ALTER TABLE public.delayed_offline_orders
    ADD COLUMN IF NOT EXISTS server_received_date DATE,
    ADD COLUMN IF NOT EXISTS claimed_business_date DATE,
    ADD COLUMN IF NOT EXISTS claimed_business_date_valid BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS approved_business_date_choice TEXT,
    ADD COLUMN IF NOT EXISTS approved_business_date DATE,
    ADD COLUMN IF NOT EXISTS queue_reason_code TEXT NOT NULL DEFAULT 'OFFLINE_NO_LIVE_AUTH';

DO $$
DECLARE
    v_needs_backfill BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM public.delayed_offline_orders
        WHERE server_received_date IS NULL
           OR (review_status = 'APPROVED' AND (approved_business_date_choice IS NULL OR approved_business_date IS NULL))
    ) INTO v_needs_backfill;

    IF v_needs_backfill THEN
        ALTER TABLE public.delayed_offline_orders DISABLE TRIGGER trg_protect_delayed_offline_orders_integrity;

        UPDATE public.delayed_offline_orders
        SET server_received_date = public.resolve_business_date(store_id, server_received_at)
        WHERE server_received_date IS NULL;

        UPDATE public.delayed_offline_orders
        SET approved_business_date_choice = CASE
                WHEN business_date = server_received_date THEN 'SERVER_RECEIVED_DATE'
                ELSE 'CLAIMED_DATE'
            END,
            approved_business_date = business_date,
            claimed_business_date = CASE
                WHEN business_date <> server_received_date THEN business_date
                ELSE claimed_business_date
            END,
            claimed_business_date_valid = CASE
                WHEN business_date <> server_received_date THEN true
                ELSE claimed_business_date_valid
            END
        WHERE review_status = 'APPROVED'
          AND (approved_business_date_choice IS NULL OR approved_business_date IS NULL);

        ALTER TABLE public.delayed_offline_orders ENABLE TRIGGER trg_protect_delayed_offline_orders_integrity;
    END IF;
END $$;

ALTER TABLE public.delayed_offline_orders
    ALTER COLUMN server_received_date SET NOT NULL;

ALTER TABLE public.delayed_offline_orders
    DROP CONSTRAINT IF EXISTS chk_delayed_approved_choice_valid;
ALTER TABLE public.delayed_offline_orders
    ADD CONSTRAINT chk_delayed_approved_choice_valid CHECK (
        approved_business_date_choice IS NULL
        OR approved_business_date_choice IN ('SERVER_RECEIVED_DATE', 'CLAIMED_DATE')
    );

ALTER TABLE public.delayed_offline_orders
    DROP CONSTRAINT IF EXISTS chk_delayed_approved_date_strict;
ALTER TABLE public.delayed_offline_orders
    ADD CONSTRAINT chk_delayed_approved_date_strict CHECK (
        (review_status <> 'APPROVED' AND approved_business_date_choice IS NULL AND approved_business_date IS NULL)
        OR
        (
            review_status = 'APPROVED'
            AND (
                (approved_business_date_choice = 'SERVER_RECEIVED_DATE' AND approved_business_date = server_received_date)
                OR
                (
                    approved_business_date_choice = 'CLAIMED_DATE'
                    AND claimed_business_date_valid = true
                    AND claimed_business_date IS NOT NULL
                    AND approved_business_date = claimed_business_date
                )
            )
        )
    );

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
       OR OLD.server_received_date IS DISTINCT FROM NEW.server_received_date
       OR OLD.claimed_business_date IS DISTINCT FROM NEW.claimed_business_date
       OR OLD.claimed_business_date_valid IS DISTINCT FROM NEW.claimed_business_date_valid
       OR OLD.queue_reason_code IS DISTINCT FROM NEW.queue_reason_code
       OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
        RAISE EXCEPTION 'Financial audit violation: Delayed offline order financial totals, items, payments, dates, and attribution are strictly immutable.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_protect_delayed_offline_orders_integrity() FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 4. LIVE CHECKOUT AUTHORIZATION MINTING RPCs
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.prepare_live_checkout(
    p_order_id UUID,
    p_terminal_id UUID DEFAULT NULL,
    p_items JSONB DEFAULT '[]'::jsonb,
    p_discount_percent NUMERIC DEFAULT 0,
    p_discount_type TEXT DEFAULT NULL,
    p_discount_reason TEXT DEFAULT NULL,
    p_payments JSONB DEFAULT '[]'::jsonb,
    p_expected_subtotal_paise BIGINT DEFAULT NULL,
    p_expected_total_paise BIGINT DEFAULT NULL,
    p_staff_member_id UUID DEFAULT NULL,
    p_billing_session_id UUID DEFAULT NULL,
    p_ttl_seconds INT DEFAULT 120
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
    v_pay_norm JSONB;
    v_normalized_payments JSONB;
    v_payment_sum BIGINT;
    v_pricing JSONB;
    v_subtotal_paise BIGINT;
    v_discount_paise BIGINT;
    v_tax_paise BIGINT;
    v_cgst_paise BIGINT;
    v_sgst_paise BIGINT;
    v_total_paise BIGINT;
    v_payload_hash TEXT;
    v_raw_token TEXT;
    v_token_hash TEXT;
    v_ttl INT;
    v_now TIMESTAMPTZ;
    v_expires_at TIMESTAMPTZ;
    v_auth_id UUID;
    v_business_date DATE;
BEGIN
    v_jwt_role := (SELECT auth.role());
    v_actor_id := (SELECT auth.uid());

    IF v_actor_id IS NULL OR v_jwt_role IS DISTINCT FROM 'authenticated' THEN
        RAISE EXCEPTION 'Unauthorized: Preparing live checkout requires a valid authenticated cashier session.';
    END IF;

    SELECT id, store_id, role, full_name, is_active
    INTO v_profile
    FROM public.profiles
    WHERE id = v_actor_id;

    IF NOT FOUND OR NOT v_profile.is_active OR v_profile.role NOT IN ('staff', 'owner') THEN
        RAISE EXCEPTION 'Unauthorized: Active staff or owner profile is required for live checkout.';
    END IF;

    IF v_profile.store_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Cashier profile is not assigned to a store.';
    END IF;

    v_store_id := v_profile.store_id;

    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Order ID is required.';
    END IF;

    v_ttl := LEAST(GREATEST(COALESCE(p_ttl_seconds, 120), 15), 300);

    -- Normalize & validate payments (including method, split amounts, UPI UTR)
    v_pay_norm := public.normalize_checkout_payments(p_payments);
    v_normalized_payments := v_pay_norm->'payments';
    v_payment_sum := (v_pay_norm->>'payment_sum_paise')::BIGINT;

    -- Level 1: Order advisory lock
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_order_id::text));

    -- Level 2: Ensure order is not already finalized or queued for delayed review
    IF EXISTS (SELECT 1 FROM public.orders WHERE id = p_order_id) THEN
        RAISE EXCEPTION 'Conflict: Order ID % has already been finalized.', p_order_id;
    END IF;
    IF EXISTS (SELECT 1 FROM public.delayed_offline_orders WHERE id = p_order_id) THEN
        RAISE EXCEPTION 'Conflict: Order ID % is already queued for delayed offline review.', p_order_id;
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
        RAISE EXCEPTION 'Billing session attribution required: p_billing_session_id is missing.';
    END IF;

    -- Level 5: Billing session row lock — MUST be ACTIVE for live checkout authorization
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
    IF v_billing_session.status IS DISTINCT FROM 'ACTIVE' THEN
        RAISE EXCEPTION 'Billing session inactive: Billing is currently STOPPED for terminal %. Live checkout authorization cannot be issued.', v_terminal.id;
    END IF;

    SELECT id INTO v_active_terminal_session
    FROM public.billing_sessions
    WHERE terminal_id = v_terminal.id AND status = 'ACTIVE'
    LIMIT 1;
    IF NOT FOUND OR v_active_terminal_session.id IS DISTINCT FROM v_billing_session.id THEN
        RAISE EXCEPTION 'Billing session inactive: Billing session % is not currently active for terminal %.', v_billing_session.id, v_terminal.id;
    END IF;

    v_resolved_staff_member_id := COALESCE(p_staff_member_id, v_billing_session.staff_member_id);
    IF v_resolved_staff_member_id IS NOT NULL THEN
        SELECT id, store_id, is_active INTO v_staff_member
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

    -- Authoritative server-side catalog pricing & total validation
    v_pricing := public.resolve_and_price_checkout_items(
        p_items, p_discount_percent, p_discount_type, p_expected_subtotal_paise, p_expected_total_paise
    );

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

    v_payload_hash := public.compute_checkout_payload_hash(
        v_store_id, v_terminal.id, v_billing_session.id, p_order_id,
        'supabase_user', v_actor_id, v_resolved_staff_member_id,
        v_pricing->'items', (v_pricing->>'discount_basis_points')::BIGINT,
        v_pricing->>'discount_type', p_discount_reason,
        v_subtotal_paise, v_discount_paise, v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
        v_normalized_payments
    );

    -- Post-lock authoritative timestamp
    v_now := pg_catalog.clock_timestamp();
    v_expires_at := v_now + pg_catalog.make_interval(secs => v_ttl);
    v_business_date := public.resolve_business_date(v_store_id, v_now);

    -- Cryptographically high-entropy raw opaque token (stored ONLY as SHA-256 hash)
    v_raw_token := pg_catalog.encode(
        pg_catalog.sha256(
            pg_catalog.convert_to(
                gen_random_uuid()::text || ':' || gen_random_uuid()::text || ':' ||
                v_now::text || ':' || pg_catalog.random()::text || ':' || v_payload_hash,
                'UTF8'
            )
        ),
        'hex'
    );
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_raw_token, 'UTF8')), 'hex');

    PERFORM pg_catalog.set_config('app.live_checkout_auth_rpc', 'true', true);

    -- Revoke any earlier unconsumed authorizations for this order_id
    UPDATE public.live_checkout_authorizations
    SET revoked_at = v_now,
        revoked_reason = 'SUPERSEDED'
    WHERE order_id = p_order_id
      AND consumed_at IS NULL
      AND revoked_at IS NULL;

    v_auth_id := gen_random_uuid();
    INSERT INTO public.live_checkout_authorizations (
        id, token_hash, order_id, store_id, terminal_id, billing_session_id,
        actor_type, actor_user_id, actor_staff_member_id, resolved_staff_member_id,
        payload_hash, subtotal_paise, discount_paise, tax_paise, total_paise,
        normalized_payments, issued_at, expires_at
    ) VALUES (
        v_auth_id, v_token_hash, p_order_id, v_store_id, v_terminal.id, v_billing_session.id,
        'supabase_user', v_actor_id, NULL, v_resolved_staff_member_id,
        v_payload_hash, v_subtotal_paise, v_discount_paise, v_tax_paise, v_total_paise,
        v_normalized_payments, v_now, v_expires_at
    );

    PERFORM pg_catalog.set_config('app.live_checkout_auth_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'authorization_id', v_auth_id,
        'live_checkout_token', v_raw_token,
        'order_id', p_order_id,
        'store_id', v_store_id,
        'terminal_id', v_terminal.id,
        'billing_session_id', v_billing_session.id,
        'staff_member_id', v_resolved_staff_member_id,
        'payload_hash', v_payload_hash,
        'subtotal_paise', v_subtotal_paise,
        'discount_paise', v_discount_paise,
        'tax_paise', v_tax_paise,
        'cgst_paise', v_cgst_paise,
        'sgst_paise', v_sgst_paise,
        'total_paise', v_total_paise,
        'normalized_payments', v_normalized_payments,
        'business_date', v_business_date,
        'issued_at', v_now,
        'expires_at', v_expires_at,
        'server_now', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prepare_live_checkout(
    UUID, UUID, JSONB, NUMERIC, TEXT, TEXT, JSONB, BIGINT, BIGINT, UUID, UUID, INT
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prepare_live_checkout(
    UUID, UUID, JSONB, NUMERIC, TEXT, TEXT, JSONB, BIGINT, BIGINT, UUID, UUID, INT
) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.prepare_live_checkout_as_staff(
    p_session_token_hash TEXT,
    p_order_id UUID,
    p_terminal_id UUID DEFAULT NULL,
    p_items JSONB DEFAULT '[]'::jsonb,
    p_discount_percent NUMERIC DEFAULT 0,
    p_discount_type TEXT DEFAULT NULL,
    p_discount_reason TEXT DEFAULT NULL,
    p_payments JSONB DEFAULT '[]'::jsonb,
    p_expected_subtotal_paise BIGINT DEFAULT NULL,
    p_expected_total_paise BIGINT DEFAULT NULL,
    p_staff_member_id UUID DEFAULT NULL,
    p_billing_session_id UUID DEFAULT NULL,
    p_ttl_seconds INT DEFAULT 120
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
    v_pay_norm JSONB;
    v_normalized_payments JSONB;
    v_payment_sum BIGINT;
    v_pricing JSONB;
    v_subtotal_paise BIGINT;
    v_discount_paise BIGINT;
    v_tax_paise BIGINT;
    v_cgst_paise BIGINT;
    v_sgst_paise BIGINT;
    v_total_paise BIGINT;
    v_payload_hash TEXT;
    v_raw_token TEXT;
    v_token_hash TEXT;
    v_ttl INT;
    v_now TIMESTAMPTZ;
    v_expires_at TIMESTAMPTZ;
    v_auth_id UUID;
    v_business_date DATE;
BEGIN
    SELECT * INTO v_staff_session
    FROM public.assert_valid_staff_session(p_session_token_hash);

    v_store_id := v_staff_session.store_id;

    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: Order ID is required.';
    END IF;

    IF p_staff_member_id IS NOT NULL AND p_staff_member_id IS DISTINCT FROM v_staff_session.staff_member_id THEN
        RAISE EXCEPTION 'Unauthorized: Cashier impersonation denied.';
    END IF;
    v_resolved_staff_member_id := v_staff_session.staff_member_id;

    v_ttl := LEAST(GREATEST(COALESCE(p_ttl_seconds, 120), 15), 300);

    v_pay_norm := public.normalize_checkout_payments(p_payments);
    v_normalized_payments := v_pay_norm->'payments';
    v_payment_sum := (v_pay_norm->>'payment_sum_paise')::BIGINT;

    -- Level 1: Order advisory lock
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || p_order_id::text));

    -- Level 2: Ensure order does not already exist
    IF EXISTS (SELECT 1 FROM public.orders WHERE id = p_order_id) THEN
        RAISE EXCEPTION 'Conflict: Order ID % has already been finalized.', p_order_id;
    END IF;
    IF EXISTS (SELECT 1 FROM public.delayed_offline_orders WHERE id = p_order_id) THEN
        RAISE EXCEPTION 'Conflict: Order ID % is already queued for delayed offline review.', p_order_id;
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
        RAISE EXCEPTION 'Billing session attribution required: p_billing_session_id is missing.';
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
    IF v_billing_session.status IS DISTINCT FROM 'ACTIVE' THEN
        RAISE EXCEPTION 'Billing session inactive: Billing is currently STOPPED for terminal %. Live checkout authorization cannot be issued.', v_terminal.id;
    END IF;

    SELECT id INTO v_active_terminal_session
    FROM public.billing_sessions
    WHERE terminal_id = v_terminal.id AND status = 'ACTIVE'
    LIMIT 1;
    IF NOT FOUND OR v_active_terminal_session.id IS DISTINCT FROM v_billing_session.id THEN
        RAISE EXCEPTION 'Billing session inactive: Billing session % is not currently active for terminal %.', v_billing_session.id, v_terminal.id;
    END IF;

    v_pricing := public.resolve_and_price_checkout_items(
        p_items, p_discount_percent, p_discount_type, p_expected_subtotal_paise, p_expected_total_paise
    );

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

    v_payload_hash := public.compute_checkout_payload_hash(
        v_store_id, v_terminal.id, v_billing_session.id, p_order_id,
        'staff_pin', v_staff_session.staff_member_id, v_resolved_staff_member_id,
        v_pricing->'items', (v_pricing->>'discount_basis_points')::BIGINT,
        v_pricing->>'discount_type', p_discount_reason,
        v_subtotal_paise, v_discount_paise, v_tax_paise, v_cgst_paise, v_sgst_paise, v_total_paise,
        v_normalized_payments
    );

    v_now := pg_catalog.clock_timestamp();
    v_expires_at := v_now + pg_catalog.make_interval(secs => v_ttl);
    v_business_date := public.resolve_business_date(v_store_id, v_now);

    v_raw_token := pg_catalog.encode(
        pg_catalog.sha256(
            pg_catalog.convert_to(
                gen_random_uuid()::text || ':' || gen_random_uuid()::text || ':' ||
                v_now::text || ':' || pg_catalog.random()::text || ':' || v_payload_hash,
                'UTF8'
            )
        ),
        'hex'
    );
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_raw_token, 'UTF8')), 'hex');

    PERFORM pg_catalog.set_config('app.live_checkout_auth_rpc', 'true', true);

    UPDATE public.live_checkout_authorizations
    SET revoked_at = v_now,
        revoked_reason = 'SUPERSEDED'
    WHERE order_id = p_order_id
      AND consumed_at IS NULL
      AND revoked_at IS NULL;

    v_auth_id := gen_random_uuid();
    INSERT INTO public.live_checkout_authorizations (
        id, token_hash, order_id, store_id, terminal_id, billing_session_id,
        actor_type, actor_user_id, actor_staff_member_id, resolved_staff_member_id,
        payload_hash, subtotal_paise, discount_paise, tax_paise, total_paise,
        normalized_payments, issued_at, expires_at
    ) VALUES (
        v_auth_id, v_token_hash, p_order_id, v_store_id, v_terminal.id, v_billing_session.id,
        'staff_pin', NULL, v_staff_session.staff_member_id, v_resolved_staff_member_id,
        v_payload_hash, v_subtotal_paise, v_discount_paise, v_tax_paise, v_total_paise,
        v_normalized_payments, v_now, v_expires_at
    );

    PERFORM pg_catalog.set_config('app.live_checkout_auth_rpc', 'false', true);

    RETURN pg_catalog.jsonb_build_object(
        'authorization_id', v_auth_id,
        'live_checkout_token', v_raw_token,
        'order_id', p_order_id,
        'store_id', v_store_id,
        'terminal_id', v_terminal.id,
        'billing_session_id', v_billing_session.id,
        'staff_member_id', v_resolved_staff_member_id,
        'payload_hash', v_payload_hash,
        'subtotal_paise', v_subtotal_paise,
        'discount_paise', v_discount_paise,
        'tax_paise', v_tax_paise,
        'cgst_paise', v_cgst_paise,
        'sgst_paise', v_sgst_paise,
        'total_paise', v_total_paise,
        'normalized_payments', v_normalized_payments,
        'business_date', v_business_date,
        'issued_at', v_now,
        'expires_at', v_expires_at,
        'server_now', v_now
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prepare_live_checkout_as_staff(
    TEXT, UUID, UUID, JSONB, NUMERIC, TEXT, TEXT, JSONB, BIGINT, BIGINT, UUID, UUID, INT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_live_checkout_as_staff(
    TEXT, UUID, UUID, JSONB, NUMERIC, TEXT, TEXT, JSONB, BIGINT, BIGINT, UUID, UUID, INT
) TO service_role;

-- -----------------------------------------------------------------------------
-- 5. HARDENED complete_pos_checkout() & complete_pos_checkout_as_staff()
-- -----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.complete_pos_checkout(
    UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, UUID, BIGINT, BIGINT, UUID, UUID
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
    v_existing_order public.orders%ROWTYPE;
    v_existing_delayed public.delayed_offline_orders%ROWTYPE;
    v_existing_payments JSONB;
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

    v_resolved_staff_member_id := COALESCE(p_staff_member_id, v_billing_session.staff_member_id);
    IF v_resolved_staff_member_id IS NOT NULL THEN
        SELECT id, store_id, full_name, cashier_code, is_active
        INTO v_staff_member
        FROM public.staff_members
        WHERE id = v_resolved_staff_member_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Validation error: Selected staff member % does not exist.', v_resolved_staff_member_id;
        END IF;
        IF v_mode = 'LIVE' AND NOT v_staff_member.is_active THEN
            RAISE EXCEPTION 'Validation error: Selected staff member is inactive and cannot process orders.';
        END IF;
        IF v_staff_member.store_id IS DISTINCT FROM v_store_id THEN
            RAISE EXCEPTION 'Unauthorized: Selected staff member does not belong to this store.';
        END IF;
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
            event_type, actor_id, actor_role, reason, metadata, created_at
        ) VALUES (
            gen_random_uuid(), p_order_id, v_store_id, v_terminal.id, v_billing_session.id,
            'QUEUED_FOR_REVIEW', v_actor_id, v_profile.role,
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

-- PIN Staff Variant
DROP FUNCTION IF EXISTS public.complete_pos_checkout_as_staff(
    TEXT, UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, BIGINT, BIGINT, UUID, UUID
);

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

    IF v_mode = 'LIVE' THEN
        IF p_staff_member_id IS NOT NULL AND p_staff_member_id IS DISTINCT FROM v_staff_session.staff_member_id THEN
            RAISE EXCEPTION 'Unauthorized: Cashier impersonation denied.';
        END IF;
        v_resolved_staff_member_id := v_staff_session.staff_member_id;
    ELSE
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
            'QUEUED_FOR_REVIEW', NULL, v_staff_session.staff_member_id, 'staff',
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
-- 6. HARDENED review_delayed_offline_order() WITH STRICT TWO-CHOICE DATE VALIDATION
-- -----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.review_delayed_offline_order(UUID, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.review_delayed_offline_order(
    p_delayed_order_id UUID,
    p_decision TEXT,
    p_reason TEXT DEFAULT NULL,
    p_approval_date_choice TEXT DEFAULT 'SERVER_RECEIVED_DATE',
    p_approved_business_date DATE DEFAULT NULL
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
    v_choice TEXT;
    v_resolved_approval_date DATE;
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

    IF v_decision = 'APPROVED' THEN
        v_choice := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_approval_date_choice, 'SERVER_RECEIVED_DATE')));
        IF v_choice NOT IN ('SERVER_RECEIVED_DATE', 'CLAIMED_DATE') THEN
            RAISE EXCEPTION 'Validation error: Approval date choice must be SERVER_RECEIVED_DATE or CLAIMED_DATE.';
        END IF;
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
            IF p_approved_business_date IS NOT NULL AND p_approved_business_date IS DISTINCT FROM v_delayed.approved_business_date THEN
                RAISE EXCEPTION 'Conflict: Delayed offline order % was already approved for business date %, not %.',
                    p_delayed_order_id, v_delayed.approved_business_date, p_approved_business_date;
            END IF;

            SELECT * INTO v_existing_order FROM public.orders WHERE id = v_delayed.id;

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
                'approval_date_choice', v_delayed.approved_business_date_choice,
                'approved_business_date', v_delayed.approved_business_date,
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

    -- Strict two-choice approval date validation (NEVER accept arbitrary dates!)
    IF v_decision = 'APPROVED' THEN
        IF v_choice = 'SERVER_RECEIVED_DATE' THEN
            v_resolved_approval_date := v_delayed.server_received_date;
        ELSE
            IF NOT COALESCE(v_delayed.claimed_business_date_valid, false) OR v_delayed.claimed_business_date IS NULL THEN
                RAISE EXCEPTION 'Validation error: Claimed business date is unavailable or failed validation; only SERVER_RECEIVED_DATE (%) may be approved.',
                    v_delayed.server_received_date;
            END IF;
            v_resolved_approval_date := v_delayed.claimed_business_date;
        END IF;

        IF p_approved_business_date IS NOT NULL AND p_approved_business_date IS DISTINCT FROM v_resolved_approval_date THEN
            RAISE EXCEPTION 'Validation error: Arbitrary approval business date (%) rejected. Allowed date for choice % is %.',
                p_approved_business_date, v_choice, v_resolved_approval_date;
        END IF;
    END IF;

    -- Level 3: Terminal advisory lock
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
        v_calc_discount := LEAST(v_calc_subtotal, GREATEST(0, (v_calc_subtotal * v_basis_points + 5000) / 10000));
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
                'client_timestamp_untrusted', true,
                'server_received_date', v_delayed.server_received_date,
                'claimed_business_date', v_delayed.claimed_business_date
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
              AND business_date = v_resolved_approval_date
              AND token_seq = v_delayed.token_seq
        ) THEN
            SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
            FROM public.orders
            WHERE terminal_id = v_delayed.terminal_id
              AND business_date = v_resolved_approval_date;
        ELSE
            v_token_seq := v_delayed.token_seq;
        END IF;
    ELSE
        SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_token_seq
        FROM public.orders
        WHERE terminal_id = v_delayed.terminal_id
          AND business_date = v_resolved_approval_date;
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
        v_delayed.client_completed_at, v_delayed.server_received_at, v_resolved_approval_date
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
        INSERT INTO public.payments (id, order_id, method, amount_paise, upi_utr, created_at)
        VALUES (
            gen_random_uuid(), v_delayed.id, v_pay->>'method', (v_pay->>'amount_paise')::BIGINT,
            nullif(pg_catalog.btrim(COALESCE(v_pay->>'upi_utr', '')), ''),
            v_delayed.server_received_at
        );
    END LOOP;

    UPDATE public.delayed_offline_orders
    SET review_status = 'APPROVED',
        reviewed_by = v_actor_id,
        reviewed_at = v_now,
        approved_order_id = v_delayed.id,
        approved_business_date_choice = v_choice,
        approved_business_date = v_resolved_approval_date,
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
            'approval_date_choice', v_choice,
            'approved_business_date', v_resolved_approval_date,
            'server_received_date', v_delayed.server_received_date,
            'claimed_business_date', v_delayed.claimed_business_date,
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
        'approval_date_choice', v_choice,
        'approved_business_date', v_resolved_approval_date,
        'token_terminal', v_delayed.token_terminal,
        'token_seq', v_token_seq,
        'total_paise', v_delayed.total_paise,
        'idempotent', false
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.review_delayed_offline_order(UUID, TEXT, TEXT, TEXT, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_delayed_offline_order(UUID, TEXT, TEXT, TEXT, DATE) TO authenticated, service_role;
