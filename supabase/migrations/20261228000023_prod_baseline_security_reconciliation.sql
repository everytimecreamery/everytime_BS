-- =============================================================================
-- EVERYTIME CREAMERY — PRODUCTION BASELINE SECURITY RECONCILIATION (MIGRATION 23)
-- Migration: 20261228000023_prod_baseline_security_reconciliation.sql
--
-- Scope (forward-only security & schema-drift reconciliation):
--   1. Drop six legacy permissive `TO public` UPDATE/DELETE policies that existed
--      in pre-migration production under reversed naming (`*_update_owner`,
--      `*_delete_owner`) and were therefore not dropped by Migration 03.
--   2. Replace legacy `stores_select_policy` (`TO public USING (true)`) with a
--      store-scoped `TO authenticated` policy for active Owners and Staff.
--   3. Revoke all `PUBLIC` and `anon` table and sequence privileges across the
--      `public` schema while preserving all `authenticated` and `service_role`
--      grants required for Owner and Staff POS operations.
--   4. Revoke `PUBLIC` and `anon` EXECUTE privileges on all `public` functions.
--   5. Harden `public.refunds.refunds_order_id_fkey` from `ON DELETE CASCADE`
--      (production baseline drift) to `ON DELETE RESTRICT`.
--   6. Verify every `SECURITY DEFINER` function in `public` has an explicit,
--      fixed `search_path` configured (`proconfig` contains `search_path=`).
--
-- Invariants preserved:
--   - Zero mutation or deletion of existing stores, terminals, profiles,
--     categories, menu_items, orders, order_items, or payments.
--   - Authenticated Owner and Staff (Supabase Auth + server-side PIN `service_role`)
--     workflows remain fully functional.
--   - Idempotent: safe on both drifted production replicas and fresh local DBs.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. DROP SURVIVING LEGACY `TO public` UPDATE / DELETE POLICIES
-- -----------------------------------------------------------------------------

DROP POLICY IF EXISTS "orders_update_owner" ON public.orders;
DROP POLICY IF EXISTS "orders_delete_owner" ON public.orders;

DROP POLICY IF EXISTS "order_items_update_owner" ON public.order_items;
DROP POLICY IF EXISTS "order_items_delete_owner" ON public.order_items;

DROP POLICY IF EXISTS "payments_update_owner" ON public.payments;
DROP POLICY IF EXISTS "payments_delete_owner" ON public.payments;

-- -----------------------------------------------------------------------------
-- 2. REPLACE LEGACY `stores_select_policy` WITH STORE-SCOPED AUTHENTICATED POLICY
-- -----------------------------------------------------------------------------

DROP POLICY IF EXISTS "stores_select_policy" ON public.stores;
CREATE POLICY "stores_select_policy" ON public.stores
    FOR SELECT TO authenticated
    USING (
        public.get_user_role() IN ('owner', 'staff')
        AND id = public.get_user_store_id()
    );

-- -----------------------------------------------------------------------------
-- 3. REVOKE EXCESSIVE `PUBLIC` AND `anon` TABLE & SEQUENCE PRIVILEGES
-- -----------------------------------------------------------------------------

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon';
        EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon';
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 4. REVOKE `PUBLIC` AND `anon` EXECUTE PRIVILEGES ON `public` FUNCTIONS
-- -----------------------------------------------------------------------------

DO $$
DECLARE
    v_fn RECORD;
BEGIN
    FOR v_fn IN
        SELECT
            p.oid,
            pg_catalog.format(
                '%I.%I(%s)',
                n.nspname,
                p.proname,
                pg_catalog.pg_get_function_identity_arguments(p.oid)
            ) AS fn_sig
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
    LOOP
        EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', v_fn.fn_sig);
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
            EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM anon', v_fn.fn_sig);
        END IF;
    END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 5. HARDEN `public.refunds.refunds_order_id_fkey` TO `ON DELETE RESTRICT`
-- -----------------------------------------------------------------------------

ALTER TABLE public.refunds DROP CONSTRAINT IF EXISTS refunds_order_id_fkey;
ALTER TABLE public.refunds ADD CONSTRAINT refunds_order_id_fkey
    FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE RESTRICT;

-- -----------------------------------------------------------------------------
-- 6. VERIFY ALL `SECURITY DEFINER` FUNCTIONS IN `public` HAVE FIXED `search_path`
-- -----------------------------------------------------------------------------

DO $$
DECLARE
    v_unsafe_count INT;
    v_unsafe_names TEXT;
BEGIN
    SELECT
        pg_catalog.count(*)::INT,
        pg_catalog.string_agg(p.proname, ', ' ORDER BY p.proname)
    INTO v_unsafe_count, v_unsafe_names
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef = true
      AND NOT EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(COALESCE(p.proconfig, ARRAY[]::TEXT[])) AS cfg
          WHERE cfg LIKE 'search_path=%'
      );

    IF v_unsafe_count > 0 THEN
        RAISE EXCEPTION 'Security reconciliation failed: % SECURITY DEFINER function(s) in public lack a fixed search_path: %',
            v_unsafe_count, v_unsafe_names;
    END IF;
END $$;
