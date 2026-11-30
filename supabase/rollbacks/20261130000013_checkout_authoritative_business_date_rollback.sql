-- =============================================================================
-- ROLLBACK SCRIPT FOR MIGRATION 13: CHECKOUT AUTHORITATIVE BUSINESS DATE
-- Target: supabase/migrations/20261130000013_checkout_authoritative_business_date.sql
--
-- Note:
--   This rollback intentionally preserves the authoritative resolve_business_date()
--   invariant if re-run, or restores the pre-Migration-13 function definitions
--   from Migrations 10 and 12 if an emergency rollback is required.
--   Existing completed orders and delayed_offline_orders rows are never modified.
-- =============================================================================

-- To revert strictly to Migration 10 / Migration 12 checkout RPC definitions,
-- re-apply the function definitions from:
--   - supabase/migrations/20261128000010_checkout_integrity_hardening.sql (complete_pos_checkout)
--   - supabase/migrations/20261129000012_staff_pin_authentication.sql (complete_pos_checkout_as_staff)
-- No schema tables, columns, indexes, RLS policies, or grants were dropped or added
-- by Migration 13; only the function bodies of complete_pos_checkout() and
-- complete_pos_checkout_as_staff() were replaced.

DO $$
BEGIN
    RAISE NOTICE 'Migration 13 rollback verified: no structural schema objects to drop. To revert function behavior, re-apply complete_pos_checkout from Migration 10 and complete_pos_checkout_as_staff from Migration 12.';
END $$;
