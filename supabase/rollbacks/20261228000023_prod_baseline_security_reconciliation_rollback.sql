-- =============================================================================
-- EVERYTIME CREAMERY — MANUAL ROLLBACK FOR MIGRATION 23
-- Rollback Script: 20261228000023_prod_baseline_security_reconciliation_rollback.sql
--
-- IMPORTANT — NON-REGRESSABLE SECURITY INVARIANTS PRESERVED:
--   Per supabase/rollbacks/README.md, this rollback intentionally does NOT:
--     1. Recreate the six insecure legacy `TO public` UPDATE/DELETE policies
--        (`orders_update_owner`, `orders_delete_owner`, `order_items_update_owner`,
--        `order_items_delete_owner`, `payments_update_owner`, `payments_delete_owner`).
--     2. Re-grant `anon` or `PUBLIC` write/read privileges on `public` tables
--        or `EXECUTE` on `public` functions.
--     3. Downgrade `public.refunds.refunds_order_id_fkey` back to `ON DELETE CASCADE`
--        (preserves `ON DELETE RESTRICT` financial history protection).
--
-- Reversible action performed:
--   - Restores `stores_select_policy` on `public.stores` to the Migration 00
--     authenticated-only definition (`id = public.get_user_store_id() OR
--     public.get_user_role() = 'owner'`).
-- =============================================================================

DROP POLICY IF EXISTS "stores_select_policy" ON public.stores;
CREATE POLICY "stores_select_policy" ON public.stores
    FOR SELECT TO authenticated
    USING (
        id = public.get_user_store_id()
        OR public.get_user_role() = 'owner'
    );
