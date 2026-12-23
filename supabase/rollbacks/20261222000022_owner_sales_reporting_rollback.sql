-- =============================================================================
-- ROLLBACK FOR MIGRATION 22: OWNER SALES & BUSINESS REPORTING
-- Rollback Script: 20261222000022_owner_sales_reporting_rollback.sql
--
-- Scope:
--   Drops the read-only reporting RPCs added by Migration 22.
--   No tables, columns, rows, RLS policies, or existing reporting functions are
--   changed by this rollback. Migration 17 reporting parity functions are intact.
-- =============================================================================

DROP FUNCTION IF EXISTS public.get_owner_sales_report(UUID, DATE, DATE);
DROP FUNCTION IF EXISTS public.compute_product_performance_for_range_internal(UUID, DATE, DATE);
