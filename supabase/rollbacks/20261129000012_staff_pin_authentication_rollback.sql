-- =============================================================================
-- EVERYTIME CREAMERY — STAFF EMPLOYEE CODE + PIN AUTHENTICATION ROLLBACK (MIGRATION 12)
-- Rollback for: 20261129000012_staff_pin_authentication.sql
-- Status: REVIEW DRAFT — MANUAL ROLLBACK ONLY (DO NOT PLACE IN supabase/migrations/)
-- =============================================================================

-- 1. Drop service_role staff RPCs and owner PIN management RPC
DROP FUNCTION IF EXISTS public.complete_pos_checkout_as_staff(
    TEXT, UUID, UUID, TEXT, INT, JSONB, NUMERIC, TEXT, TEXT, JSONB, TIMESTAMPTZ, DATE, BIGINT, BIGINT, UUID, UUID
);
DROP FUNCTION IF EXISTS public.get_terminal_billing_status_as_staff(TEXT, UUID);
DROP FUNCTION IF EXISTS public.stop_billing_session_as_staff(TEXT, UUID, TEXT);
DROP FUNCTION IF EXISTS public.start_billing_session_as_staff(TEXT, UUID);
DROP FUNCTION IF EXISTS public.list_store_active_cashiers_as_staff(TEXT);
DROP FUNCTION IF EXISTS public.verify_staff_session_token(TEXT);
DROP FUNCTION IF EXISTS public.assert_valid_staff_session(TEXT);
DROP FUNCTION IF EXISTS public.set_staff_member_pin(UUID, TEXT);

-- 2. Remove auto-revocation trigger & function on public.staff_members
DO $$
BEGIN
    IF pg_catalog.to_regclass('public.staff_members') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_revoke_staff_sessions_on_status_change ON public.staff_members;
    END IF;
END $$;
DROP FUNCTION IF EXISTS public.trg_revoke_staff_sessions_on_update();

-- 3. Drop staff authentication & session tables
DROP TABLE IF EXISTS public.staff_sessions;
DROP TABLE IF EXISTS public.staff_auth_attempts;

-- 4. Restore nullable / constraint changes on operational tables only if no NULL-actor rows exist
DO $$
BEGIN
    IF pg_catalog.to_regclass('public.billing_sessions') IS NOT NULL THEN
        ALTER TABLE public.billing_sessions DROP CONSTRAINT IF EXISTS chk_billing_sessions_starter_present;
        ALTER TABLE public.billing_sessions DROP CONSTRAINT IF EXISTS chk_stopped_at_valid;

        IF NOT EXISTS (
            SELECT 1 FROM public.billing_sessions
            WHERE started_by IS NULL OR (status = 'STOPPED' AND stopped_by IS NULL)
        ) THEN
            ALTER TABLE public.billing_sessions DROP COLUMN IF EXISTS stopped_by_staff_member_id;
            ALTER TABLE public.billing_sessions ALTER COLUMN started_by SET NOT NULL;
            ALTER TABLE public.billing_sessions ADD CONSTRAINT chk_stopped_at_valid CHECK (
                (status = 'ACTIVE' AND stopped_at IS NULL AND stopped_by IS NULL)
                OR
                (status = 'STOPPED' AND stopped_at IS NOT NULL AND stopped_by IS NOT NULL AND stopped_at >= started_at)
            );
        ELSE
            ALTER TABLE public.billing_sessions ADD CONSTRAINT chk_stopped_at_valid CHECK (
                (status = 'ACTIVE' AND stopped_at IS NULL AND stopped_by IS NULL AND stopped_by_staff_member_id IS NULL)
                OR
                (status = 'STOPPED' AND stopped_at IS NOT NULL AND (stopped_by IS NOT NULL OR stopped_by_staff_member_id IS NOT NULL) AND stopped_at >= started_at)
            );
        END IF;
    END IF;

    IF pg_catalog.to_regclass('public.billing_session_events') IS NOT NULL THEN
        ALTER TABLE public.billing_session_events DROP CONSTRAINT IF EXISTS chk_billing_events_actor_present;
        IF NOT EXISTS (SELECT 1 FROM public.billing_session_events WHERE actor_id IS NULL) THEN
            ALTER TABLE public.billing_session_events ALTER COLUMN actor_id SET NOT NULL;
        END IF;
    END IF;

    IF pg_catalog.to_regclass('public.delayed_offline_orders') IS NOT NULL THEN
        ALTER TABLE public.delayed_offline_orders DROP CONSTRAINT IF EXISTS chk_delayed_orders_actor_present;
        IF NOT EXISTS (SELECT 1 FROM public.delayed_offline_orders WHERE cashier_id IS NULL) THEN
            ALTER TABLE public.delayed_offline_orders ALTER COLUMN cashier_id SET NOT NULL;
        END IF;
    END IF;

    IF pg_catalog.to_regclass('public.delayed_offline_order_events') IS NOT NULL THEN
        ALTER TABLE public.delayed_offline_order_events DROP CONSTRAINT IF EXISTS chk_delayed_events_actor_present;
        IF NOT EXISTS (SELECT 1 FROM public.delayed_offline_order_events WHERE actor_id IS NULL) THEN
            ALTER TABLE public.delayed_offline_order_events DROP COLUMN IF EXISTS staff_member_id;
            ALTER TABLE public.delayed_offline_order_events ALTER COLUMN actor_id SET NOT NULL;
        END IF;
    END IF;
END $$;

-- 5. Restore Migration 09 orders trigger check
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
            RAISE EXCEPTION 'Validation error: cashier_id is required and cannot be null.';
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
        RAISE EXCEPTION 'Validation error: cashier_id is required and cannot be null.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_protect_orders_financial_integrity() FROM PUBLIC, anon, authenticated;

-- 6. Drop added authentication columns on public.staff_members & restore Migration 08 grants
DO $$
BEGIN
    IF pg_catalog.to_regclass('public.staff_members') IS NOT NULL THEN
        ALTER TABLE public.staff_members
            DROP COLUMN IF EXISTS pin_hash,
            DROP COLUMN IF EXISTS pin_updated_at,
            DROP COLUMN IF EXISTS failed_pin_attempts,
            DROP COLUMN IF EXISTS locked_until,
            DROP COLUMN IF EXISTS last_login_at;

        REVOKE ALL ON public.staff_members FROM PUBLIC, anon, authenticated;
        GRANT SELECT, INSERT, UPDATE ON public.staff_members TO authenticated;
        GRANT ALL ON public.staff_members TO service_role;
    END IF;
END $$;
