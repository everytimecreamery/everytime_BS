# Manual Database Rollback Scripts

This directory contains manual rollback SQL scripts corresponding to forward migrations in `supabase/migrations/`.

## Why These Scripts Are Separate from `supabase/migrations/`

The Supabase CLI discovers forward migrations inside `supabase/migrations/` by matching filenames against the pattern `<version>_<name>.sql` (`^(\d+)_([a-zA-Z0-9_]+)\.sql$`). Because rollback filenames share the `<version>_` prefix of their corresponding forward migration, keeping `*_rollback.sql` files inside `supabase/migrations/` causes them to be discovered as forward migrations with duplicate version prefixes—risking duplicate-version errors or accidental execution during migration runs.

Forward migrations remain exclusively in `supabase/migrations/`, and rollback scripts live here in `supabase/rollbacks/`.

## Migration-to-Rollback Mapping

| Sequence | Forward Migration (`supabase/migrations/`) | Rollback Script (`supabase/rollbacks/`) |
| --- | --- | --- |
| 00 | `20261122000000_init_billing_schema.sql` | *(None — initial schema baseline)* |
| 01 | `20261122000001_seed_menu_items.sql` | *(None — initial seed data)* |
| 02 | `20261122000002_menu_management_columns.sql` | *(None — additive menu columns)* |
| 03 | `20261122000003_rbac_security_policies.sql` | `20261122000003_rbac_security_policies_rollback.sql` |
| 04 | `20261122000004_financial_audit_security.sql` | `20261122000004_financial_audit_security_rollback.sql` |
| 05 | `20261122000005_secure_pos_checkout.sql` | `20261122000005_secure_pos_checkout_rollback.sql` |
| 06 | `20261122000006_final_security_hardening.sql` | `20261122000006_final_security_hardening_rollback.sql` |
| 07 | `20261122000007_staff_onboarding_and_discount_bounds.sql` | `20261122000007_staff_onboarding_and_discount_bounds_rollback.sql` |
| 08 | `20261128000008_staff_members_employee_records.sql` | `20261128000008_staff_members_employee_records_rollback.sql` |
| 09 | `20261128000009_manual_billing_sessions.sql` | `20261128000009_manual_billing_sessions_rollback.sql` |
| 10 | `20261128000010_checkout_integrity_hardening.sql` | `20261128000010_checkout_integrity_hardening_rollback.sql` |
| 11 | `20261129000011_business_operations_financials.sql` | `20261129000011_business_operations_financials_rollback.sql` |
| 12 | `20261129000012_staff_pin_authentication.sql` | `20261129000012_staff_pin_authentication_rollback.sql` |
| 13 | `20261130000013_checkout_authoritative_business_date.sql` | `20261130000013_checkout_authoritative_business_date_rollback.sql` |
| 14 | `20261201000014_hot_chocolate_variants.sql` | `20261201000014_hot_chocolate_variants_rollback.sql` |
| 14b (Pre-15) | `20261202000014_pre_m15_billing_lock_order_fix.sql` | `20261202000014_pre_m15_billing_lock_order_fix_rollback.sql` |
| 15 | `20261202000015_midnight_ist_business_date_rollover.sql` | `20261202000015_midnight_ist_business_date_rollover_rollback.sql` |
| 16 | `20261202000016_payment_bound_checkout_and_offline_review.sql` | `20261202000016_payment_bound_checkout_and_offline_review_rollback.sql` |
| 17 | `20261202000017_owner_staff_reporting_parity.sql` | `20261202000017_owner_staff_reporting_parity_rollback.sql` |
| 18 | `20261203000018_revision6_security_fixes.sql` | `20261203000018_revision6_security_fixes_rollback.sql` |
| 19 | `20261204000019_auto_billing_activation.sql` | `20261204000019_auto_billing_activation_rollback.sql` |
| 20 | `20261204000020_staff_login_logout_billing_lifecycle.sql` | `20261204000020_staff_login_logout_billing_lifecycle_rollback.sql` |
| 21 | `20261205000021_staff_billing_lifecycle_security_and_hardening.sql` | `20261205000021_staff_billing_lifecycle_security_and_hardening_rollback.sql` |

## Manual Rollback Procedure

1. **Do not** move or copy rollback scripts back into `supabase/migrations/`.
2. **Take a database backup/snapshot** before running any rollback against a non-ephemeral environment.
3. **Read the header comments** in the rollback script(s) you plan to run. Several scripts intentionally preserve non-regressable security invariants and irreversible financial audit history (for example, `handle_new_user()` defaulting to `'staff'`, `ON DELETE RESTRICT` on financial tables, `payment_corrections` audit history, `pin_hash` column restrictions, `public.refunds` NO REFUNDS write prohibition, `terminals.last_synced_at` direct client update prohibition, and `delayed_offline_orders` / `delayed_offline_order_events` when pending or decided delayed offline orders exist).
4. **Apply rollbacks strictly in reverse order** (highest version down to the target version) using `psql` or the Supabase Dashboard SQL Editor:
   ```bash
   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/rollbacks/<version>_<name>_rollback.sql
   ```
5. **Reconcile Supabase migration history** for every rolled-back version so `supabase_migrations.schema_migrations` matches the actual database state:
   ```bash
   supabase migration repair --status reverted <version>
   ```
   For example, after rolling back migration 08:
   ```bash
   supabase migration repair --status reverted 20261128000008
   ```
6. **Verify** schema state and test locally before re-running `supabase db push` or `supabase migration up`.
