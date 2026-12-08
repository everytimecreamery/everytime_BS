import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { hashSessionToken } from '@/lib/auth/staff-session';

describe('Phase 3 — Real PostgreSQL Idempotency, Delayed Offline Review & Billing Lifecycle Isolation (Migrations 00–21)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
  const OWNER_USER_ID = '11111111-1111-1111-1111-111111111111';
  const SUPABASE_STAFF_1_ID = '22222222-2222-2222-2222-222222222222';

  let pinStaffMemberId: string;
  let pinStaffTokenHash: string;
  let menuItemId: string;
  let menuItemPrice: number;
  let expectedTotal: number;
  let activeSessionId: string;

  const cleanSql = (sql: string) =>
    sql
      .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
      .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
      .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');

  const loadMigration = (filename: string) =>
    cleanSql(fs.readFileSync(path.join(process.cwd(), 'supabase/migrations', filename), 'utf-8'));

  async function setSession(
    role: 'postgres' | 'service_role' | 'authenticated' | 'anon',
    uid = ''
  ) {
    await db.exec(`
      SET ROLE ${role};
      SET request.jwt.claim.sub = '${uid}';
      SET request.jwt.claim.role = '${role === 'postgres' ? '' : role}';
    `);
  }

  beforeAll(async () => {
    db = new PGlite();

    await db.exec(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          CREATE ROLE anon NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          CREATE ROLE service_role NOLOGIN BYPASSRLS;
        ELSE
          ALTER ROLE service_role BYPASSRLS;
        END IF;
      END $$;

      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (
        id UUID PRIMARY KEY,
        email TEXT UNIQUE,
        raw_user_meta_data JSONB DEFAULT '{}'::jsonb,
        invited_at TIMESTAMPTZ,
        email_confirmed_at TIMESTAMPTZ
      );

      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$ LANGUAGE sql STABLE;

      CREATE OR REPLACE FUNCTION auth.role() RETURNS text AS $$
        SELECT nullif(current_setting('request.jwt.claim.role', true), '')::text;
      $$ LANGUAGE sql STABLE;

      GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
      GRANT SELECT ON auth.users TO anon, authenticated, service_role;
    `);

    const pre = [
      '20261122000000_init_billing_schema.sql',
      '20261122000001_seed_menu_items.sql',
      '20261122000002_menu_management_columns.sql',
    ];
    for (const f of pre) {
      await db.exec(loadMigration(f));
    }

    await db.exec(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
    `);

    const post = [
      '20261122000003_rbac_security_policies.sql',
      '20261122000004_financial_audit_security.sql',
      '20261122000005_secure_pos_checkout.sql',
      '20261122000006_final_security_hardening.sql',
      '20261122000007_staff_onboarding_and_discount_bounds.sql',
      '20261128000008_staff_members_employee_records.sql',
      '20261128000009_manual_billing_sessions.sql',
      '20261128000010_checkout_integrity_hardening.sql',
      '20261129000011_business_operations_financials.sql',
      '20261129000012_staff_pin_authentication.sql',
      '20261130000013_checkout_authoritative_business_date.sql',
      '20261201000014_hot_chocolate_variants.sql',
      '20261202000014_pre_m15_billing_lock_order_fix.sql',
      '20261202000015_midnight_ist_business_date_rollover.sql',
      '20261202000016_payment_bound_checkout_and_offline_review.sql',
      '20261202000017_owner_staff_reporting_parity.sql',
      '20261203000018_revision6_security_fixes.sql',
      '20261204000019_auto_billing_activation.sql',
      '20261204000020_staff_login_logout_billing_lifecycle.sql',
      '20261205000021_staff_billing_lifecycle_security_and_hardening.sql',
    ];
    for (const f of post) {
      await db.exec(loadMigration(f));
    }

    await setSession('postgres');
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at)
      VALUES
        ('${OWNER_USER_ID}', 'owner@everytimecreamery.com', now()),
        ('${SUPABASE_STAFF_1_ID}', 'staff1@everytimecreamery.com', now());

      SELECT public.bootstrap_initial_owner('owner@everytimecreamery.com');

      INSERT INTO public.profiles (id, store_id, role, full_name, is_active)
      VALUES ('${SUPABASE_STAFF_1_ID}', '${STORE_1_ID}', 'staff', 'Staff One', true)
      ON CONFLICT (id) DO UPDATE
      SET store_id = EXCLUDED.store_id, role = 'staff', is_active = true;
    `);

    const pin1Res = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
       VALUES ($1, 'PIN Cashier Phase3', 'PH3-01', 'hash_ph3', true)
       RETURNING id`,
      [STORE_1_ID]
    );
    pinStaffMemberId = pin1Res.rows[0].id;
    pinStaffTokenHash = await hashSessionToken('phase3-pin-token-01');

    await db.query(
      `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '8 hours')`,
      [pinStaffMemberId, STORE_1_ID, pinStaffTokenHash]
    );

    const itemRes = await db.query<{ id: string; base_price_paise: number }>(
      `SELECT mi.id, mi.base_price_paise
       FROM public.menu_items mi
       WHERE mi.category_id = 'gelato'
         AND mi.is_available = true
         AND mi.is_archived = false
         AND NOT EXISTS (
           SELECT 1 FROM public.menu_variants mv
           WHERE mv.menu_item_id = mi.id AND mv.is_archived = false
         )
       ORDER BY mi.id ASC
       LIMIT 1`
    );
    menuItemId = itemRes.rows[0].id;
    menuItemPrice = Number(itemRes.rows[0].base_price_paise);
    const tax = Math.floor((menuItemPrice * 500 + 5000) / 10000);
    expectedTotal = menuItemPrice + tax;
  });

  afterAll(async () => {
    await db.close();
  });

  it('1. Enforces Staff PIN billing activation/idempotent reuse without Owner creating active billing sessions', async () => {
    await setSession('postgres');
    const preActive = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.billing_sessions WHERE store_id = $1 AND status = 'ACTIVE'`,
      [STORE_1_ID]
    );
    expect(Number(preActive.rows[0].cnt)).toBe(0);

    // Staff PIN login activates billing session cleanly
    await setSession('service_role');
    const staffLoginRes = await db.query<{ res: { session_id: string; status: string } }>(
      `SELECT public.ensure_active_billing_session_as_staff($1, $2) AS res`,
      [pinStaffTokenHash, TERMINAL_1_ID]
    );
    activeSessionId = staffLoginRes.rows[0].res.session_id;
    expect(activeSessionId).toBeTruthy();
    expect(staffLoginRes.rows[0].res.status).toBe('ACTIVE');

    // Re-calling on reconnect/re-login reuses the SAME active session without creating duplicates
    const reuseRes = await db.query<{ res: { session_id: string; reused?: boolean } }>(
      `SELECT public.ensure_active_billing_session_as_staff($1, $2) AS res`,
      [pinStaffTokenHash, TERMINAL_1_ID]
    );
    expect(reuseRes.rows[0].res.session_id).toBe(activeSessionId);

    await setSession('postgres');
    const activeCount = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.billing_sessions WHERE store_id = $1 AND status = 'ACTIVE'`,
      [STORE_1_ID]
    );
    expect(Number(activeCount.rows[0].cnt)).toBe(1);
  });

  it('2. Deduplicates concurrent/duplicate OFFLINE_SYNC retries by order UUID and promotes cleanly once on Owner approval', async () => {
    const offlineOrderId = 'c1000000-0000-4000-8000-000000000001';
    const items = JSON.stringify([
      { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
    ]);
    const cashPay = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal, upi_utr: null }]);

    await setSession('service_role');
    const firstSync = await db.query<{
      res: { delayed_review: boolean; status: string; review_status: string; id: string };
    }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [
        pinStaffTokenHash,
        offlineOrderId,
        TERMINAL_1_ID,
        items,
        cashPay,
        menuItemPrice,
        expectedTotal,
        pinStaffMemberId,
        activeSessionId,
      ]
    );
    expect(firstSync.rows[0].res.delayed_review).toBe(true);
    expect(firstSync.rows[0].res.status).toBe('PENDING_OWNER_REVIEW');

    // Duplicate retry with identical order UUID returns idempotently without creating a 2nd delayed row
    const secondSync = await db.query<{
      res: { delayed_review: boolean; idempotent?: boolean; status: string };
    }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [
        pinStaffTokenHash,
        offlineOrderId,
        TERMINAL_1_ID,
        items,
        cashPay,
        menuItemPrice,
        expectedTotal,
        pinStaffMemberId,
        activeSessionId,
      ]
    );
    expect(secondSync.rows[0].res.delayed_review).toBe(true);

    await setSession('postgres');
    const delayedCount = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.delayed_offline_orders WHERE id = $1`,
      [offlineOrderId]
    );
    expect(Number(delayedCount.rows[0].cnt)).toBe(1);

    // Owner approves once -> promoted cleanly to public.orders + public.payments with original session & staff attribution
    await setSession('authenticated', OWNER_USER_ID);
    const approveRes = await db.query<{ res: { review_status: string; order_id: string } }>(
      `SELECT public.review_delayed_offline_order($1, 'APPROVED', 'Matched cash drawer', 'CLAIMED_DATE', NULL) AS res`,
      [offlineOrderId]
    );
    expect(approveRes.rows[0].res.review_status).toBe('APPROVED');

    // Second identical approval is idempotent and creates zero duplicates; conflicting REJECTED raises
    const approveAgain = await db.query<{
      res: { idempotent?: boolean; review_status: string; order_id: string };
    }>(
      `SELECT public.review_delayed_offline_order($1, 'APPROVED', NULL, 'CLAIMED_DATE', NULL) AS res`,
      [offlineOrderId]
    );
    expect(approveAgain.rows[0].res.idempotent).toBe(true);
    expect(approveAgain.rows[0].res.review_status).toBe('APPROVED');

    await expect(
      db.query(
        `SELECT public.review_delayed_offline_order($1, 'REJECTED', 'Late reject attempt', 'CLAIMED_DATE', NULL)`,
        [offlineOrderId]
      )
    ).rejects.toThrow();

    await setSession('postgres');
    const orderRows = await db.query<{
      billing_session_id: string;
      terminal_id: string;
      staff_member_id: string;
      total_paise: number;
    }>(
      `SELECT billing_session_id, terminal_id, staff_member_id, total_paise
       FROM public.orders WHERE id = $1`,
      [offlineOrderId]
    );
    expect(orderRows.rows).toHaveLength(1);
    expect(orderRows.rows[0].billing_session_id).toBe(activeSessionId);
    expect(orderRows.rows[0].terminal_id).toBe(TERMINAL_1_ID);
    expect(orderRows.rows[0].staff_member_id).toBe(pinStaffMemberId);
    expect(Number(orderRows.rows[0].total_paise)).toBe(expectedTotal);

    const paymentRows = await db.query<{ amount_paise: number }>(
      `SELECT amount_paise FROM public.payments WHERE order_id = $1`,
      [offlineOrderId]
    );
    expect(paymentRows.rows).toHaveLength(1);
    expect(Number(paymentRows.rows[0].amount_paise)).toBe(expectedTotal);

    // Even after promotion into orders, a late duplicate OFFLINE_SYNC retry returns idempotent COMPLETED order (0 duplicates)
    await setSession('service_role');
    const lateRetry = await db.query<{ res: { order_id: string; idempotent?: boolean; status?: string } }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [
        pinStaffTokenHash,
        offlineOrderId,
        TERMINAL_1_ID,
        items,
        cashPay,
        menuItemPrice,
        expectedTotal,
        pinStaffMemberId,
        activeSessionId,
      ]
    );
    expect(lateRetry.rows[0].res.order_id).toBe(offlineOrderId);
    expect(lateRetry.rows[0].res.idempotent).toBe(true);

    await setSession('postgres');
    const finalPaymentCount = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.payments WHERE order_id = $1`,
      [offlineOrderId]
    );
    expect(Number(finalPaymentCount.rows[0].cnt)).toBe(1);
  });

  it('3. Stops billing idempotently on repeated Staff logout without disturbing existing orders', async () => {
    await setSession('service_role');
    const out1 = await db.query<{ res: { logged_out: boolean; billing_stopped: boolean } }>(
      `SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Shift end', $2) AS res`,
      [pinStaffTokenHash, TERMINAL_1_ID]
    );
    expect(out1.rows[0].res.billing_stopped).toBe(true);

    // Repeated logout is strictly idempotent
    const out2 = await db.query<{ res: { idempotent: boolean; billing_stopped: boolean } }>(
      `SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Shift end', $2) AS res`,
      [pinStaffTokenHash, TERMINAL_1_ID]
    );
    expect(out2.rows[0].res.idempotent).toBe(true);
    expect(out2.rows[0].res.billing_stopped).toBe(false);
  });
});
