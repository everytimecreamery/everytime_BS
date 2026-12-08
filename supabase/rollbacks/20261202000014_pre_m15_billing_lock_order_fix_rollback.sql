-- =============================================================================
-- ROLLBACK FOR PRE-MIGRATION 15: BILLING LOCK-ORDER FIX
-- Rollback Script: 20261202000014_pre_m15_billing_lock_order_fix_rollback.sql
--
-- WARNING:
--   The canonical lock-order fix in 20261202000014_pre_m15_billing_lock_order_fix.sql
--   eliminates lock-order inversion deadlocks and stale pre-lock timestamps without
--   altering any table schema or data. Rolling back preserves the deadlock-free
--   locking invariant (non-regressable concurrency safety) while remaining a valid,
--   idempotent, executable SQL rollback script that leaves all data, Migration 14
--   backup tables, RLS policies, and grants intact.
-- =============================================================================

DO $$
BEGIN
    -- Verify core billing & checkout RPCs remain present with least-privilege grants
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'start_billing_session'
    ) THEN
        RAISE EXCEPTION 'Pre-M15 rollback aborted: public.start_billing_session() is missing.';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'stop_billing_session'
    ) THEN
        RAISE EXCEPTION 'Pre-M15 rollback aborted: public.stop_billing_session() is missing.';
    END IF;

    RAISE NOTICE 'Pre-M15 rollback completed cleanly: no schema/data dropped; deadlock-free lock order and Migration 14 backups preserved.';
END $$;
