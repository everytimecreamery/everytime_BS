import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { hashSessionToken } from '@/lib/auth/staff-session';

describe('Revision 6 — Midnight IST Rollover, Payment-Bound Checkout, Fail-Closed Offline Review, Reporting Parity & Security Fixes (PGlite Migrations 00–18)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
  const OWNER_USER_ID = '11111111-1111-1111-1111-111111111111';
  const SUPABASE_STAFF_1_ID = '22222222-2222-2222-2222-222222222222';
  const SUPABASE_STAFF_2_ID = '33333333-3333-3333-3333-333333333333';

  let pinStaffMemberId: string;
  let pinStaffTokenHash: string;
  let pinStaff2MemberId: string;
  let pinStaff2TokenHash: string;
  let activeSessionId: string;
  let menuItemId: string;
  let menuItemPrice: number;
  let expectedTax: number;
  let expectedTotal: number;

  const cleanSql = (sql: string) =>
    sql
      .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
      .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
      .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');

  const loadMigration = (filename: string) =>
    cleanSql(fs.readFileSync(path.join(process.cwd(), 'supabase/migrations', filename), 'utf-8'));

  const loadRollback = (filename: string) =>
    cleanSql(fs.readFileSync(path.join(process.cwd(), 'supabase/rollbacks', filename), 'utf-8'));

  const formatDateValue = (val: unknown): string => {
    if (val instanceof Date) {
      const y = val.getFullYear();
      const m = String(val.getMonth() + 1).padStart(2, '0');
      const d = String(val.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return String(val ?? '').slice(0, 10);
  };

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
    ];
    for (const f of post) {
      await db.exec(loadMigration(f));
    }

    // Bootstrap owner + two Supabase staff + two PIN staff
    await setSession('postgres');
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at)
      VALUES
        ('${OWNER_USER_ID}', 'owner@everytimecreamery.com', now()),
        ('${SUPABASE_STAFF_1_ID}', 'staff1@everytimecreamery.com', now()),
        ('${SUPABASE_STAFF_2_ID}', 'staff2@everytimecreamery.com', now());

      SELECT public.bootstrap_initial_owner('owner@everytimecreamery.com');

      INSERT INTO public.profiles (id, store_id, role, full_name, is_active)
      VALUES
        ('${SUPABASE_STAFF_1_ID}', '${STORE_1_ID}', 'staff', 'Staff One', true),
        ('${SUPABASE_STAFF_2_ID}', '${STORE_1_ID}', 'staff', 'Staff Two', true)
      ON CONFLICT (id) DO UPDATE
      SET store_id = EXCLUDED.store_id, role = 'staff', is_active = true;
    `);

    const pin1Res = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
       VALUES ($1, 'PIN Cashier A', 'PIN-A1', 'hash_a', true)
       RETURNING id`,
      [STORE_1_ID]
    );
    pinStaffMemberId = pin1Res.rows[0].id;
    pinStaffTokenHash = await hashSessionToken('rev6-pin-token-a');

    const pin2Res = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
       VALUES ($1, 'PIN Cashier B', 'PIN-B2', 'hash_b', true)
       RETURNING id`,
      [STORE_1_ID]
    );
    pinStaff2MemberId = pin2Res.rows[0].id;
    pinStaff2TokenHash = await hashSessionToken('rev6-pin-token-b');

    await db.query(
      `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
       VALUES
         ($1, $2, $3, now() + interval '8 hours'),
         ($4, $2, $5, now() + interval '8 hours')`,
      [pinStaffMemberId, STORE_1_ID, pinStaffTokenHash, pinStaff2MemberId, pinStaff2TokenHash]
    );

    // Pick a direct-add gelato item (0 variants) for deterministic checkout tests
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
    expectedTax = Math.floor((menuItemPrice * 500 + 5000) / 10000);
    expectedTotal = menuItemPrice + expectedTax;

    // Start an active billing session on Terminal 1
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const sessRes = await db.query<{ res: { session_id: string } }>(
      `SELECT public.start_billing_session($1, $2, $3) AS res`,
      [STORE_1_ID, TERMINAL_1_ID, pinStaffMemberId]
    );
    activeSessionId = sessRes.rows[0].res.session_id;
  });

  afterAll(async () => {
    await db.close();
  });

  it('1. Preserves Migration 14 backup tables, hot chocolate variants, and sets midnight IST cutoff', async () => {
    await setSession('postgres');

    const m14Backups = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM information_schema.tables
       WHERE table_schema = 'private'
         AND table_name IN ('migration_14_menu_item_backups', 'migration_14_menu_variant_backups')`
    );
    expect(Number(m14Backups.rows[0].cnt)).toBe(2);

    const storeCutoff = await db.query<{ business_day_cutoff_hour: number }>(
      `SELECT business_day_cutoff_hour FROM public.stores WHERE id = $1`,
      [STORE_1_ID]
    );
    expect(storeCutoff.rows[0].business_day_cutoff_hour).toBe(0);

    // Midnight IST boundary checks:
    // 23:59:59 IST on Nov 30 -> 2026-11-30
    // 00:00:00 IST on Dec 1  -> 2026-12-01
    // 01:30:00 IST on Dec 1  -> 2026-12-01 (no longer rolled back to Nov 30!)
    const datesRes = await db.query<{ d1: unknown; d2: unknown; d3: unknown }>(
      `SELECT
         public.resolve_business_date($1::uuid, '2026-11-30T23:59:59+05:30'::timestamptz) AS d1,
         public.resolve_business_date($1::uuid, '2026-12-01T00:00:00+05:30'::timestamptz) AS d2,
         public.resolve_business_date($1::uuid, '2026-12-01T01:30:00+05:30'::timestamptz) AS d3`,
      [STORE_1_ID]
    );
    expect(formatDateValue(datesRes.rows[0].d1)).toBe('2026-11-30');
    expect(formatDateValue(datesRes.rows[0].d2)).toBe('2026-12-01');
    expect(formatDateValue(datesRes.rows[0].d3)).toBe('2026-12-01');

    // Billing status returns current_business_date and remains active across midnight
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const statusRes = await db.query<{ res: { active: boolean; current_business_date: string } }>(
      `SELECT public.get_terminal_billing_status($1) AS res`,
      [TERMINAL_1_ID]
    );
    expect(statusRes.rows[0].res.active).toBe(true);
    expect(statusRes.rows[0].res.current_business_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('2. Rejects payment method tampering (CASH -> UPI/CARD) and split-payment allocation tampering', async () => {
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const orderId = 'a0000000-0000-4000-8000-000000000001';
    const items = JSON.stringify([
      { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
    ]);
    const cashPay = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal, upi_utr: null }]);

    const prep = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout($1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120) AS res`,
      [orderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    const token = prep.rows[0].res.live_checkout_token;
    expect(token).toBeTruthy();

    // Tamper 1: Switch payment method CASH -> UPI
    const upiPay = JSON.stringify([{ method: 'upi', amount_paise: expectedTotal, upi_utr: null }]);
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, upiPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, token]
      )
    ).rejects.toThrow(/Live checkout authorization rejected/i);

    // Tamper 2: Switch single CASH to split CASH + CARD
    const part1 = Math.floor(expectedTotal / 2);
    const part2 = expectedTotal - part1;
    const splitPay = JSON.stringify([
      { method: 'cash', amount_paise: part1, upi_utr: null },
      { method: 'card', amount_paise: part2, upi_utr: null },
    ]);
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, splitPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, token]
      )
    ).rejects.toThrow(/Live checkout authorization rejected/i);

    // Now authorize the split payment properly, then tamper split amounts (60/40 vs 50/50)
    const prepSplit = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout($1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120) AS res`,
      [orderId, TERMINAL_1_ID, items, splitPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    const splitToken = prepSplit.rows[0].res.live_checkout_token;

    const tamperedSplitPay = JSON.stringify([
      { method: 'cash', amount_paise: part1 + 100, upi_utr: null },
      { method: 'card', amount_paise: part2 - 100, upi_utr: null },
    ]);
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, tamperedSplitPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, splitToken]
      )
    ).rejects.toThrow(/Live checkout authorization rejected/i);

    // Matching split payment succeeds!
    const okRes = await db.query<{ res: { status: string; order_id: string } }>(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
       ) AS res`,
      [orderId, TERMINAL_1_ID, items, splitPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, splitToken]
    );
    expect(okRes.rows[0].res.status).toBe('COMPLETED');
    expect(okRes.rows[0].res.order_id).toBe(orderId);
  });

  it('3. Rejects UPI UTR tampering and UTR on non-UPI tenders', async () => {
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const orderId = 'a0000000-0000-4000-8000-000000000002';
    const items = JSON.stringify([
      { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
    ]);

    // Non-UPI with UTR is rejected at prepare time
    const badCashUtr = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal, upi_utr: '412345678901' }]);
    await expect(
      db.query(
        `SELECT public.prepare_live_checkout($1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120)`,
        [orderId, TERMINAL_1_ID, items, badCashUtr, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
      )
    ).rejects.toThrow(/UPI UTR is only permitted on UPI/i);

    // Authorize UPI with UTR '412345678901'
    const upiPay1 = JSON.stringify([{ method: 'upi', amount_paise: expectedTotal, upi_utr: '412345678901' }]);
    const prep = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout($1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120) AS res`,
      [orderId, TERMINAL_1_ID, items, upiPay1, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    const token = prep.rows[0].res.live_checkout_token;

    // Tamper UTR to different value -> rejected
    const upiPay2 = JSON.stringify([{ method: 'upi', amount_paise: expectedTotal, upi_utr: '499999999999' }]);
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, upiPay2, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, token]
      )
    ).rejects.toThrow(/Live checkout authorization rejected/i);

    // Tamper UTR to NULL -> rejected
    const upiPayNull = JSON.stringify([{ method: 'upi', amount_paise: expectedTotal, upi_utr: null }]);
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, upiPayNull, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, token]
      )
    ).rejects.toThrow(/Live checkout authorization rejected/i);

    // Exact matching UPI + UTR succeeds
    const okRes = await db.query<{ res: { status: string } }>(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
       ) AS res`,
      [orderId, TERMINAL_1_ID, items, upiPay1, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, token]
    );
    expect(okRes.rows[0].res.status).toBe('COMPLETED');
  });

  it('4. Rejects invalid, expired, replayed, revoked, cross-actor tokens and blocks direct table access', async () => {
    const items = JSON.stringify([
      { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
    ]);
    const cashPay = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal, upi_utr: null }]);

    // Direct access to live_checkout_authorizations is forbidden for authenticated
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    await expect(
      db.query(`SELECT * FROM public.live_checkout_authorizations`)
    ).rejects.toThrow(/permission denied/i);

    const orderId = 'a0000000-0000-4000-8000-000000000003';

    // Invalid/garbage token rejected
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, 'forged-token-xyz', 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
      )
    ).rejects.toThrow(/Live checkout authorization rejected/i);

    // Missing token in LIVE mode fails closed
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, NULL, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
      )
    ).rejects.toThrow(/Missing live checkout authorization token/i);

    // Mint token as Staff 1
    const prep1 = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout($1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120) AS res`,
      [orderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    const token1 = prep1.rows[0].res.live_checkout_token;

    // Cross-actor: Staff 2 tries to use Staff 1's token -> rejected
    await setSession('authenticated', SUPABASE_STAFF_2_ID);
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_2_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, token1]
      )
    ).rejects.toThrow(/different cashier|authentication session/i);

    // Cross-actor: PIN Staff tries to use Supabase Staff 1's token -> rejected
    await setSession('service_role');
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [pinStaffTokenHash, orderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, token1]
      )
    ).rejects.toThrow(/different cashier|authentication session/i);

    // Re-preparing for same order revokes token1
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const prep2 = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout($1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120) AS res`,
      [orderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    const token2 = prep2.rows[0].res.live_checkout_token;

    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, token1]
      )
    ).rejects.toThrow(/revoked/i);

    // Verify immutability trigger rejects modifying expires_at even with RPC config set
    await setSession('postgres');
    await expect(
      db.exec(`
        BEGIN;
        SELECT pg_catalog.set_config('app.live_checkout_auth_rpc', 'true', true);
        UPDATE public.live_checkout_authorizations
        SET expires_at = now() - interval '5 seconds'
        WHERE order_id = '${orderId}' AND revoked_at IS NULL;
        COMMIT;
      `)
    ).rejects.toThrow(/immutable/i);
    await db.exec(`ROLLBACK;`).catch(() => {});

    // Insert an already-expired token row matching token2's exact payload_hash to verify expiry enforcement
    const expiredRawToken = 'expired-live-token-for-expiry-test';
    await db.exec(`
      BEGIN;
      SELECT pg_catalog.set_config('app.live_checkout_auth_rpc', 'true', true);
      INSERT INTO public.live_checkout_authorizations (
        id, store_id, terminal_id, billing_session_id, order_id,
        actor_type, actor_user_id, actor_staff_member_id, resolved_staff_member_id,
        token_hash, payload_hash, subtotal_paise, discount_paise, tax_paise, total_paise,
        normalized_payments, issued_at, expires_at
      )
      SELECT
        gen_random_uuid(), store_id, terminal_id, billing_session_id, order_id,
        actor_type, actor_user_id, actor_staff_member_id, resolved_staff_member_id,
        pg_catalog.encode(pg_catalog.sha256('${expiredRawToken}'::bytea), 'hex'),
        payload_hash, subtotal_paise, discount_paise, tax_paise, total_paise,
        normalized_payments, now() - interval '2 minutes', now() - interval '1 minute'
      FROM public.live_checkout_authorizations
      WHERE order_id = '${orderId}' AND revoked_at IS NULL
      LIMIT 1;
      SELECT pg_catalog.set_config('app.live_checkout_auth_rpc', 'false', true);
      COMMIT;
    `);

    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [orderId, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, expiredRawToken]
      )
    ).rejects.toThrow(/expired/i);

    // Confirm valid non-expired token2 still works if needed (suppress unused warning)
    expect(token2).toBeTruthy();

    // Mint fresh PIN staff token, consume it, then attempt replay on another order
    await setSession('service_role');
    const pinOrderId = 'a0000000-0000-4000-8000-000000000004';
    const pinPrep = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout_as_staff(
         $1, $2, $3, $4::jsonb, 0, NULL, NULL, $5::jsonb, $6, $7, $8, $9, 120
       ) AS res`,
      [pinStaffTokenHash, pinOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    const pinToken = pinPrep.rows[0].res.live_checkout_token;

    // Cross-PIN-actor check: PIN Staff B cannot consume PIN Staff A's token
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [pinStaff2TokenHash, pinOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaff2MemberId, activeSessionId, pinToken]
      )
    ).rejects.toThrow(/different cashier|authentication session/i);

    // PIN Staff A succeeds
    const pinComplete = await db.query<{ res: { status: string } }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, $10, 'LIVE'
       ) AS res`,
      [pinStaffTokenHash, pinOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, pinToken]
    );
    expect(pinComplete.rows[0].res.status).toBe('COMPLETED');

    // Replay consumed pinToken on a new order -> rejected!
    const replayOrderId = 'a0000000-0000-4000-8000-000000000005';
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, $10, 'LIVE'
         )`,
        [pinStaffTokenHash, replayOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, pinToken]
      )
    ).rejects.toThrow(/already been used|replay rejected/i);
  });

  it('5. Enforces fail-closed offline sync even while billing is ACTIVE, rejects tokens in OFFLINE_SYNC, and enforces strict two-choice Owner approval dates', async () => {
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const items = JSON.stringify([
      { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
    ]);
    const cashPay = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal, upi_utr: null }]);

    // Reject live token passed in OFFLINE_SYNC mode
    const offlineOrder1 = 'b0000000-0000-4000-8000-000000000001';
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, 'some-live-token', 'OFFLINE_SYNC'
         )`,
        [offlineOrder1, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
      )
    ).rejects.toThrow(/cannot include a live checkout token/i);

    // Offline sync while billing is ACTIVE still fails closed to delayed_offline_orders!
    const offlineRes1 = await db.query<{
      res: {
        delayed_review: boolean;
        status: string;
        review_status: string;
        server_received_date: string;
        claimed_business_date: string;
        claimed_business_date_valid: boolean;
      };
    }>(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [offlineOrder1, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    expect(offlineRes1.rows[0].res.delayed_review).toBe(true);
    expect(offlineRes1.rows[0].res.status).toBe('PENDING_OWNER_REVIEW');
    expect(offlineRes1.rows[0].res.review_status).toBe('PENDING_REVIEW');
    expect(offlineRes1.rows[0].res.claimed_business_date_valid).toBe(true);

    // Verify NOT in public.orders while pending
    await setSession('postgres');
    const inOrders = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.orders WHERE id = $1`,
      [offlineOrder1]
    );
    expect(Number(inOrders.rows[0].cnt)).toBe(0);

    // Create a second offline order with an INVALID claimed timestamp (60 days ago -> outside session & >31d lookback)
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const offlineOrder2 = 'b0000000-0000-4000-8000-000000000002';
    const offlineRes2 = await db.query<{
      res: {
        delayed_review: boolean;
        server_received_date: string;
        claimed_business_date_valid: boolean;
      };
    }>(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now() - interval '60 days', NULL, $5, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [offlineOrder2, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    expect(offlineRes2.rows[0].res.delayed_review).toBe(true);
    expect(offlineRes2.rows[0].res.claimed_business_date_valid).toBe(false);

    // Switch to Owner for strict approval-date validation tests
    await setSession('authenticated', OWNER_USER_ID);

    // Arbitrary date rejected on offlineOrder1
    await expect(
      db.query(
        `SELECT public.review_delayed_offline_order($1, 'APPROVED', NULL, 'SERVER_RECEIVED_DATE', '2025-01-15'::date)`,
        [offlineOrder1]
      )
    ).rejects.toThrow(/Arbitrary approval business date .* rejected/i);

    // Invalid choice string rejected
    await expect(
      db.query(
        `SELECT public.review_delayed_offline_order($1, 'APPROVED', NULL, 'CUSTOM_DATE', '2025-01-15'::date)`,
        [offlineOrder1]
      )
    ).rejects.toThrow(/Approval date choice/i);

    // CLAIMED_DATE rejected when claimed_business_date_valid = false (offlineOrder2)
    await expect(
      db.query(
        `SELECT public.review_delayed_offline_order($1, 'APPROVED', NULL, 'CLAIMED_DATE', NULL)`,
        [offlineOrder2]
      )
    ).rejects.toThrow(/Claimed business date/i);

    // Approve offlineOrder1 with validated CLAIMED_DATE -> succeeds!
    const approve1 = await db.query<{
      res: { review_status: string; approval_date_choice: string; approved_business_date: string };
    }>(
      `SELECT public.review_delayed_offline_order($1, 'APPROVED', 'Verified receipt', 'CLAIMED_DATE', NULL) AS res`,
      [offlineOrder1]
    );
    expect(approve1.rows[0].res.review_status).toBe('APPROVED');
    expect(approve1.rows[0].res.approval_date_choice).toBe('CLAIMED_DATE');
    expect(approve1.rows[0].res.approved_business_date).toBe(offlineRes1.rows[0].res.claimed_business_date);

    // Approve offlineOrder2 with SERVER_RECEIVED_DATE -> succeeds!
    const approve2 = await db.query<{
      res: { review_status: string; approval_date_choice: string; approved_business_date: string };
    }>(
      `SELECT public.review_delayed_offline_order($1, 'APPROVED', NULL, 'SERVER_RECEIVED_DATE', NULL) AS res`,
      [offlineOrder2]
    );
    expect(approve2.rows[0].res.review_status).toBe('APPROVED');
    expect(approve2.rows[0].res.approval_date_choice).toBe('SERVER_RECEIVED_DATE');
    expect(approve2.rows[0].res.approved_business_date).toBe(offlineRes2.rows[0].res.server_received_date);

    // Queue a 3rd pending offline order and leave it PENDING, plus a 4th and REJECT it
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const pendingOrder3 = 'b0000000-0000-4000-8000-000000000003';
    const rejectedOrder4 = 'b0000000-0000-4000-8000-000000000004';
    await db.query(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       )`,
      [pendingOrder3, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    await db.query(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       )`,
      [rejectedOrder4, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );

    await setSession('authenticated', OWNER_USER_ID);
    await db.query(
      `SELECT public.review_delayed_offline_order($1, 'REJECTED', 'Duplicate unverified slip')`,
      [rejectedOrder4]
    );
  });

  it('6. Guarantees Owner/Staff reporting parity, historical date accuracy, and strict exclusion of pending/rejected offline orders', async () => {
    // We have 5 COMPLETED orders today (order1, order2, pinOrderId, approved offlineOrder1, approved offlineOrder2)
    // Plus 1 PENDING_REVIEW (pendingOrder3) and 1 REJECTED (rejectedOrder4) which MUST be excluded from finalized totals!
    interface FinalizedSummaryRpc {
      finalized_sales: {
        order_count: number;
        net_sales_paise: number;
      };
      finalized_payments: {
        cash_paise: number;
        upi_paise: number;
        card_paise: number;
      };
      pending_offline_review: {
        pending_count: number;
        pending_total_paise: number;
        rejected_count: number;
        excluded_from_finalized_sales: boolean;
      };
    }

    await setSession('authenticated', OWNER_USER_ID);
    const ownerSummaryRes = await db.query<{ res: FinalizedSummaryRpc }>(
      `SELECT public.get_finalized_sales_summary($1, NULL, NULL) AS res`,
      [STORE_1_ID]
    );
    const ownerSummary = ownerSummaryRes.rows[0].res;

    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const staffSummaryRes = await db.query<{ res: FinalizedSummaryRpc }>(
      `SELECT public.get_finalized_sales_summary($1, NULL, NULL) AS res`,
      [STORE_1_ID]
    );
    const staffSummary = staffSummaryRes.rows[0].res;

    await setSession('service_role');
    const pinStaffSummaryRes = await db.query<{ res: FinalizedSummaryRpc }>(
      `SELECT public.get_finalized_sales_summary_as_staff($1, NULL, NULL) AS res`,
      [pinStaffTokenHash]
    );
    const pinSummary = pinStaffSummaryRes.rows[0].res;

    // Exact parity across Owner, Supabase Staff, and PIN Staff
    expect(ownerSummary.finalized_sales.order_count).toBe(5);
    expect(ownerSummary.finalized_sales.net_sales_paise).toBe(5 * expectedTotal);
    expect(ownerSummary.pending_offline_review.pending_count).toBe(1);
    expect(ownerSummary.pending_offline_review.pending_total_paise).toBe(expectedTotal);
    expect(ownerSummary.pending_offline_review.rejected_count).toBe(1);
    expect(ownerSummary.pending_offline_review.excluded_from_finalized_sales).toBe(true);

    expect(staffSummary.finalized_sales).toEqual(ownerSummary.finalized_sales);
    expect(staffSummary.finalized_payments).toEqual(ownerSummary.finalized_payments);

    expect(pinSummary.finalized_sales).toEqual(ownerSummary.finalized_sales);
    expect(pinSummary.finalized_payments).toEqual(ownerSummary.finalized_payments);

    // Orders list parity
    const pinOrdersRes = await db.query<{ res: { orders: unknown[] } }>(
      `SELECT public.get_finalized_orders_for_date_range_as_staff($1, NULL, NULL, 100) AS res`,
      [pinStaffTokenHash]
    );
    expect(pinOrdersRes.rows[0].res.orders.length).toBe(5);

    // Historical empty date returns 0 cleanly without affecting today's orders
    const histRes = await db.query<{
      res: { finalized_sales: { order_count: number; net_sales_paise: number } };
    }>(
      `SELECT public.get_finalized_sales_summary_as_staff($1, '2026-01-01'::date, '2026-01-01'::date) AS res`,
      [pinStaffTokenHash]
    );
    expect(histRes.rows[0].res.finalized_sales.order_count).toBe(0);
    expect(histRes.rows[0].res.finalized_sales.net_sales_paise).toBe(0);
  });

  it('6b. get_business_day_overview() uses one captured server timestamp and one resolved business date even when IST midnight crosses mid-execution', async () => {
    // Instrument resolve_business_date() with a test-only clock offset + call counter,
    // and wrap compute_business_day_financials() so IST midnight crosses AFTER v_now / v_current_date
    // are captured in get_business_day_overview() and BEFORE unresolved items are evaluated.
    await setSession('postgres');
    try {
      await db.exec(`
        CREATE OR REPLACE FUNCTION public.resolve_business_date(
            p_store_id UUID,
            p_at TIMESTAMPTZ DEFAULT NULL
        )
        RETURNS DATE
        LANGUAGE plpgsql
        VOLATILE
        SECURITY DEFINER
        SET search_path = ''
        AS $test_mid$
        DECLARE
            v_calls INT;
            v_shift INTERVAL;
            v_ts TIMESTAMPTZ;
        BEGIN
            v_calls := COALESCE(nullif(pg_catalog.current_setting('app.test_resolve_calls', true), ''), '0')::INT + 1;
            PERFORM pg_catalog.set_config('app.test_resolve_calls', v_calls::TEXT, false);
            v_shift := COALESCE(
                nullif(pg_catalog.current_setting('app.test_ist_clock_offset', true), '')::INTERVAL,
                INTERVAL '0'
            );
            v_ts := COALESCE(p_at, pg_catalog.clock_timestamp()) + v_shift;
            RETURN (v_ts AT TIME ZONE 'Asia/Kolkata')::DATE;
        END;
        $test_mid$;

        ALTER FUNCTION public.compute_business_day_financials(UUID, DATE)
            RENAME TO compute_business_day_financials_orig_test;

        CREATE OR REPLACE FUNCTION public.compute_business_day_financials(
            p_store_id UUID,
            p_business_date DATE
        )
        RETURNS JSONB
        LANGUAGE plpgsql
        VOLATILE
        SECURITY DEFINER
        SET search_path = ''
        AS $test_mid_fin$
        DECLARE
            v_res JSONB;
            v_advance TEXT;
        BEGIN
            v_res := public.compute_business_day_financials_orig_test(p_store_id, p_business_date);
            v_advance := nullif(pg_catalog.current_setting('app.test_advance_offset_on_fin', true), '');
            IF v_advance IS NOT NULL THEN
                PERFORM pg_catalog.set_config('app.test_ist_clock_offset', v_advance, false);
                PERFORM pg_catalog.set_config('app.test_advance_offset_on_fin', '', false);
            END IF;
            RETURN v_res;
        END;
        $test_mid_fin$;
      `);

      // Compute two offsets relative to current clock_timestamp():
      // - preShift places clock_timestamp() at 2026-11-30 23:59:59 IST (D1)
      // - postShift places clock_timestamp() at 2026-12-01 00:00:02 IST (D2, across midnight)
      const shiftRes = await db.query<{ pre_shift: string; post_shift: string }>(
        `SELECT
           ('2026-11-30T23:59:59+05:30'::timestamptz - pg_catalog.clock_timestamp())::text AS pre_shift,
           ('2026-12-01T00:00:02+05:30'::timestamptz - pg_catalog.clock_timestamp())::text AS post_shift`
      );
      const { pre_shift: preShift, post_shift: postShift } = shiftRes.rows[0];

      await setSession('authenticated', OWNER_USER_ID);
      await db.query(`SELECT pg_catalog.set_config('app.test_resolve_calls', '0', false)`);
      await db.query(`SELECT pg_catalog.set_config('app.test_ist_clock_offset', $1, false)`, [preShift]);
      await db.query(`SELECT pg_catalog.set_config('app.test_advance_offset_on_fin', $1, false)`, [postShift]);

      // Active billing session is ON, and midnight occurs mid-call during compute_business_day_financials().
      // get_business_day_overview() MUST evaluate unresolved_items against the SAME single resolved date (2026-11-30),
      // so ACTIVE_BILLING_SESSIONS is consistently reported alongside current_business_date = 2026-11-30!
      const overviewRes = await db.query<{
        res: {
          server_now: string;
          current_business_date: string;
          business_date: string;
          financials: { active_billing_sessions: number };
          unresolved_items: Array<{ code: string; severity: string }>;
        };
      }>(`SELECT public.get_business_day_overview($1, NULL) AS res`, [STORE_1_ID]);

      const overview = overviewRes.rows[0].res;
      expect(overview.current_business_date).toBe('2026-11-30');
      expect(overview.business_date).toBe('2026-11-30');
      expect(overview.financials.active_billing_sessions).toBeGreaterThanOrEqual(1);
      expect(
        overview.unresolved_items.some(
          (item) => item.code === 'ACTIVE_BILLING_SESSIONS' && item.severity === 'BLOCKING'
        )
      ).toBe(true);

      // Confirm resolve_business_date() was invoked STRICTLY ONCE during get_business_day_overview()
      const callCountRes = await db.query<{ calls: string }>(
        `SELECT pg_catalog.current_setting('app.test_resolve_calls', true) AS calls`
      );
      expect(Number(callCountRes.rows[0].calls)).toBe(1);

      // Confirm server_now + preShift resolves to the exact same date as current_business_date
      const serverNowDateRes = await db.query<{ d: string }>(
        `SELECT ((($1::timestamptz + $2::interval) AT TIME ZONE 'Asia/Kolkata')::date)::text AS d`,
        [overview.server_now, preShift]
      );
      expect(serverNowDateRes.rows[0].d).toBe(overview.current_business_date);

      // Confirm midnight genuinely occurred during the call (a subsequent call now resolves to 2026-12-01)
      const afterMidnightDate = await db.query<{ d: string }>(
        `SELECT public.resolve_business_date($1::uuid, NULL)::text AS d`,
        [STORE_1_ID]
      );
      expect(afterMidnightDate.rows[0].d).toBe('2026-12-01');
    } finally {
      await setSession('postgres');
      await db.query(`SELECT pg_catalog.set_config('app.test_resolve_calls', '', false)`).catch(() => {});
      await db.query(`SELECT pg_catalog.set_config('app.test_ist_clock_offset', '', false)`).catch(() => {});
      await db.query(`SELECT pg_catalog.set_config('app.test_advance_offset_on_fin', '', false)`).catch(() => {});
      await db.exec(`DROP FUNCTION IF EXISTS public.compute_business_day_financials_orig_test(UUID, DATE);`).catch(() => {});
      await db.exec(loadMigration('20261202000015_midnight_ist_business_date_rollover.sql'));
      await db.exec(loadMigration('20261202000017_owner_staff_reporting_parity.sql'));
    }
  });

  it('6c. Pending offline orders appear consistently across Owner reporting, preserve distinct dates, leave historical orders unchanged, and stay excluded from finalized sales', async () => {
    const D_HIST = '2026-11-25';
    const D_CLAIMED = '2026-11-26';
    const D_RECEIVED = '2026-11-27';

    // Snapshot existing finalized orders before test mutations
    await setSession('postgres');
    const histSnapshotBefore = await db.query<{
      id: string;
      business_date: string;
      total_paise: string;
    }>(
      `SELECT id, business_date::text AS business_date, total_paise::text AS total_paise
       FROM public.orders
       ORDER BY id ASC`
    );

    // Seed one historical finalized order on D_HIST to prove historical orders remain untouched
    const historicalOrderId = 'c0000000-0000-4000-8000-000000000001';
    const itemsJson = JSON.stringify([
      {
        menu_item_id: menuItemId,
        product_name: 'Gelato Test',
        variant_label: null,
        addon_label: null,
        quantity: 1,
        unit_price_paise: menuItemPrice,
        addon_price_paise: 0,
        total_price_paise: menuItemPrice,
      },
    ]);
    const cashPayJson = JSON.stringify([
      { method: 'cash', amount_paise: expectedTotal, upi_utr: null },
    ]);
    const cgstPaise = Math.floor((expectedTax + 1) / 2);
    const sgstPaise = expectedTax - cgstPaise;

    await db.exec(`
      BEGIN;
      SELECT pg_catalog.set_config('app.checkout_rpc', 'true', true);
      INSERT INTO public.orders (
        id, store_id, terminal_id, cashier_id, billing_session_id, staff_member_id,
        token_terminal, token_seq, status, subtotal_paise, discount_paise,
        tax_paise, cgst_paise, sgst_paise, total_paise,
        client_completed_at, server_received_at, business_date
      ) VALUES (
        '${historicalOrderId}', '${STORE_1_ID}', '${TERMINAL_1_ID}', '${SUPABASE_STAFF_1_ID}',
        '${activeSessionId}', '${pinStaffMemberId}', 'T1', 1, 'COMPLETED',
        ${menuItemPrice}, 0, ${expectedTax}, ${cgstPaise}, ${sgstPaise}, ${expectedTotal},
        '2026-11-25T14:00:00+05:30'::timestamptz, '2026-11-25T14:00:01+05:30'::timestamptz,
        '${D_HIST}'::date
      );
      INSERT INTO public.payments (id, order_id, method, amount_paise, upi_utr, created_at)
      VALUES (gen_random_uuid(), '${historicalOrderId}', 'cash', ${expectedTotal}, NULL, '2026-11-25T14:00:01+05:30'::timestamptz);
      SELECT pg_catalog.set_config('app.checkout_rpc', 'false', true);
      COMMIT;
    `);

    // Seed three delayed offline orders all received on D_RECEIVED (2026-11-27):
    //   1) legacyPendingId: pre-M16 shape where legacy business_date = D_CLAIMED (Nov 26)
    //      differs from server_received_date = D_RECEIVED (Nov 27), claimed_business_date = NULL.
    //      (Previously caused mismatch between Migration 11 overview and Migration 17 financials!)
    //   2) r6CrossDayPendingId: post-M16 shape where business_date = D_RECEIVED,
    //      server_received_date = D_RECEIVED, claimed_business_date = D_CLAIMED (valid = true).
    //   3) r6CrossDayRejectId: post-M16 shape received on D_RECEIVED, claimed D_CLAIMED,
    //      which Owner will reject.
    const legacyPendingId = 'c0000000-0000-4000-8000-000000000002';
    const r6CrossDayPendingId = 'c0000000-0000-4000-8000-000000000003';
    const r6CrossDayRejectId = 'c0000000-0000-4000-8000-000000000004';

    await db.query('BEGIN');
    await db.query(`SELECT pg_catalog.set_config('app.delayed_order_rpc', 'true', true)`);
    await db.query(
      `INSERT INTO public.delayed_offline_orders (
         id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id,
         token_terminal, token_seq, subtotal_paise, discount_paise, discount_percent,
         tax_paise, cgst_paise, sgst_paise, total_paise, items, payments,
         client_completed_at, client_timestamp_untrusted,
         business_date, server_received_date, claimed_business_date, claimed_business_date_valid,
         queue_reason_code, server_received_at, review_status, created_at, updated_at
       ) VALUES
       (
         $1, $4, $5, $6, $7, $8,
         'T1', NULL, $9, 0, 0,
         $10, $11, $12, $13, $14::jsonb, $15::jsonb,
         '2026-11-26T22:15:00+05:30'::timestamptz, true,
         '${D_CLAIMED}'::date, '${D_RECEIVED}'::date, NULL, false,
         'OFFLINE_NO_LIVE_AUTH', '2026-11-27T09:00:00+05:30'::timestamptz, 'PENDING_REVIEW',
         '2026-11-27T09:00:00+05:30'::timestamptz, '2026-11-27T09:00:00+05:30'::timestamptz
       ),
       (
         $2, $4, $5, $6, $7, $8,
         'T1', NULL, $9, 0, 0,
         $10, $11, $12, $13, $14::jsonb, $15::jsonb,
         '2026-11-26T22:30:00+05:30'::timestamptz, true,
         '${D_RECEIVED}'::date, '${D_RECEIVED}'::date, '${D_CLAIMED}'::date, true,
         'OFFLINE_NO_LIVE_AUTH', '2026-11-27T09:05:00+05:30'::timestamptz, 'PENDING_REVIEW',
         '2026-11-27T09:05:00+05:30'::timestamptz, '2026-11-27T09:05:00+05:30'::timestamptz
       ),
       (
         $3, $4, $5, $6, $7, $8,
         'T1', NULL, $9, 0, 0,
         $10, $11, $12, $13, $14::jsonb, $15::jsonb,
         '2026-11-26T22:45:00+05:30'::timestamptz, true,
         '${D_RECEIVED}'::date, '${D_RECEIVED}'::date, '${D_CLAIMED}'::date, true,
         'OFFLINE_NO_LIVE_AUTH', '2026-11-27T09:10:00+05:30'::timestamptz, 'PENDING_REVIEW',
         '2026-11-27T09:10:00+05:30'::timestamptz, '2026-11-27T09:10:00+05:30'::timestamptz
       )`,
      [
        legacyPendingId,
        r6CrossDayPendingId,
        r6CrossDayRejectId,
        STORE_1_ID,
        TERMINAL_1_ID,
        activeSessionId,
        SUPABASE_STAFF_1_ID,
        pinStaffMemberId,
        menuItemPrice,
        expectedTax,
        cgstPaise,
        sgstPaise,
        expectedTotal,
        itemsJson,
        cashPayJson,
      ]
    );
    await db.query(`SELECT pg_catalog.set_config('app.delayed_order_rpc', 'false', true)`);
    await db.query('COMMIT');

    // Owner rejects r6CrossDayRejectId
    await setSession('authenticated', OWNER_USER_ID);
    await db.query(
      `SELECT public.review_delayed_offline_order($1, 'REJECTED', 'Unverified offline receipt')`,
      [r6CrossDayRejectId]
    );

    // --- 1) Check D_RECEIVED (2026-11-27): ALL Owner & Staff reporting RPCs MUST agree! ---
    interface OverviewRpc {
      business_date: string;
      financials: {
        sales: { order_count: number; net_sales_paise: number };
        payments: { cash_paise: number; total_collected_paise: number };
        delayed: {
          pending_count: number;
          pending_total_paise: number;
          approved_count: number;
          rejected_count: number;
          rejected_total_paise: number;
        };
      };
      unresolved_items: Array<{ code: string; count: number; amount_paise?: number }>;
      pending_delayed_orders: Array<{
        id: string;
        server_received_date: string;
        claimed_business_date: string | null;
        claimed_business_date_valid: boolean;
        approved_business_date: string | null;
      }>;
    }

    const overviewReceived = (
      await db.query<{ res: OverviewRpc }>(
        `SELECT public.get_business_day_overview($1, $2::date) AS res`,
        [STORE_1_ID, D_RECEIVED]
      )
    ).rows[0].res;

    const summaryReceived = (
      await db.query<{
        res: {
          finalized_sales: { order_count: number; net_sales_paise: number };
          pending_offline_review: {
            pending_count: number;
            pending_total_paise: number;
            rejected_count: number;
            rejected_total_paise: number;
            excluded_from_finalized_sales: boolean;
          };
        };
      }>(
        `SELECT public.get_finalized_sales_summary($1, $2::date, $2::date) AS res`,
        [STORE_1_ID, D_RECEIVED]
      )
    ).rows[0].res;

    // Finalized sales strictly exclude BOTH pending and rejected offline orders!
    expect(overviewReceived.financials.sales.order_count).toBe(0);
    expect(overviewReceived.financials.sales.net_sales_paise).toBe(0);
    expect(overviewReceived.financials.payments.total_collected_paise).toBe(0);
    expect(summaryReceived.finalized_sales.order_count).toBe(0);
    expect(summaryReceived.finalized_sales.net_sales_paise).toBe(0);

    // Pending orders (BOTH legacyPendingId AND r6CrossDayPendingId) appear consistently under server_received_date!
    expect(overviewReceived.financials.delayed.pending_count).toBe(2);
    expect(overviewReceived.financials.delayed.pending_total_paise).toBe(2 * expectedTotal);
    expect(overviewReceived.financials.delayed.rejected_count).toBe(1);
    expect(overviewReceived.financials.delayed.rejected_total_paise).toBe(expectedTotal);

    expect(summaryReceived.pending_offline_review.pending_count).toBe(2);
    expect(summaryReceived.pending_offline_review.pending_total_paise).toBe(2 * expectedTotal);
    expect(summaryReceived.pending_offline_review.rejected_count).toBe(1);
    expect(summaryReceived.pending_offline_review.rejected_total_paise).toBe(expectedTotal);
    expect(summaryReceived.pending_offline_review.excluded_from_finalized_sales).toBe(true);

    // unresolved_items PENDING_DELAYED_ORDERS matches financials.delayed AND pending_delayed_orders list!
    const pendingUnresolved = overviewReceived.unresolved_items.find(
      (i) => i.code === 'PENDING_DELAYED_ORDERS'
    );
    expect(pendingUnresolved).toBeDefined();
    expect(pendingUnresolved?.count).toBe(2);
    expect(pendingUnresolved?.amount_paise).toBe(2 * expectedTotal);

    expect(overviewReceived.pending_delayed_orders.map((p) => p.id)).toEqual([
      legacyPendingId,
      r6CrossDayPendingId,
    ]);
    // Distinct date fields are preserved on each pending item
    const legacyItem = overviewReceived.pending_delayed_orders.find((p) => p.id === legacyPendingId);
    expect(legacyItem?.server_received_date).toBe(D_RECEIVED);
    expect(legacyItem?.claimed_business_date).toBeNull();
    expect(legacyItem?.claimed_business_date_valid).toBe(false);
    expect(legacyItem?.approved_business_date).toBeNull();

    const r6Item = overviewReceived.pending_delayed_orders.find((p) => p.id === r6CrossDayPendingId);
    expect(r6Item?.server_received_date).toBe(D_RECEIVED);
    expect(r6Item?.claimed_business_date).toBe(D_CLAIMED);
    expect(r6Item?.claimed_business_date_valid).toBe(true);
    expect(r6Item?.approved_business_date).toBeNull();

    // --- 2) Check D_CLAIMED (2026-11-26): pending/rejected orders must NOT leak here before approval! ---
    const overviewClaimed = (
      await db.query<{ res: OverviewRpc }>(
        `SELECT public.get_business_day_overview($1, $2::date) AS res`,
        [STORE_1_ID, D_CLAIMED]
      )
    ).rows[0].res;
    const summaryClaimed = (
      await db.query<{
        res: {
          finalized_sales: { order_count: number; net_sales_paise: number };
          pending_offline_review: { pending_count: number; rejected_count: number };
        };
      }>(
        `SELECT public.get_finalized_sales_summary($1, $2::date, $2::date) AS res`,
        [STORE_1_ID, D_CLAIMED]
      )
    ).rows[0].res;

    expect(overviewClaimed.financials.sales.order_count).toBe(0);
    expect(overviewClaimed.financials.delayed.pending_count).toBe(0);
    expect(overviewClaimed.financials.delayed.rejected_count).toBe(0);
    expect(overviewClaimed.pending_delayed_orders).toEqual([]);
    expect(
      overviewClaimed.unresolved_items.some((i) => i.code === 'PENDING_DELAYED_ORDERS')
    ).toBe(false);
    expect(summaryClaimed.finalized_sales.order_count).toBe(0);
    expect(summaryClaimed.pending_offline_review.pending_count).toBe(0);
    expect(summaryClaimed.pending_offline_review.rejected_count).toBe(0);

    // --- 3) Approve r6CrossDayPendingId for CLAIMED_DATE (D_CLAIMED) and verify all three dates remain distinct ---
    await db.query(
      `SELECT public.review_delayed_offline_order($1, 'APPROVED', 'Verified slip for Nov 26', 'CLAIMED_DATE', NULL)`,
      [r6CrossDayPendingId]
    );

    const overviewClaimedAfter = (
      await db.query<{ res: OverviewRpc }>(
        `SELECT public.get_business_day_overview($1, $2::date) AS res`,
        [STORE_1_ID, D_CLAIMED]
      )
    ).rows[0].res;
    const overviewReceivedAfter = (
      await db.query<{ res: OverviewRpc }>(
        `SELECT public.get_business_day_overview($1, $2::date) AS res`,
        [STORE_1_ID, D_RECEIVED]
      )
    ).rows[0].res;
    const dashboardAfter = (
      await db.query<{
        res: {
          recent_approved_delayed: Array<{
            id: string;
            business_date: string;
            approved_business_date: string;
            approved_business_date_choice: string;
            server_received_date: string;
            claimed_business_date: string | null;
          }>;
          recent_rejected_delayed: Array<{
            id: string;
            business_date: string;
            server_received_date: string;
            claimed_business_date: string | null;
            approved_business_date: string | null;
          }>;
        };
      }>(`SELECT public.get_owner_financial_dashboard($1) AS res`, [STORE_1_ID])
    ).rows[0].res;

    // Approved order moves to D_CLAIMED finalized sales & approved_count
    expect(overviewClaimedAfter.financials.sales.order_count).toBe(1);
    expect(overviewClaimedAfter.financials.sales.net_sales_paise).toBe(expectedTotal);
    expect(overviewClaimedAfter.financials.delayed.approved_count).toBe(1);

    // D_RECEIVED now has only legacyPendingId pending, 0 finalized sales, 0 approved_count, 1 rejected
    expect(overviewReceivedAfter.financials.sales.order_count).toBe(0);
    expect(overviewReceivedAfter.financials.delayed.pending_count).toBe(1);
    expect(overviewReceivedAfter.financials.delayed.approved_count).toBe(0);
    expect(overviewReceivedAfter.financials.delayed.rejected_count).toBe(1);
    expect(overviewReceivedAfter.pending_delayed_orders.map((p) => p.id)).toEqual([legacyPendingId]);

    // Owner dashboard recent_approved_delayed & recent_rejected_delayed preserve all three distinct dates
    const approvedEntry = dashboardAfter.recent_approved_delayed.find(
      (r) => r.id === r6CrossDayPendingId
    );
    expect(approvedEntry).toBeDefined();
    expect(approvedEntry?.business_date).toBe(D_CLAIMED);
    expect(approvedEntry?.approved_business_date).toBe(D_CLAIMED);
    expect(approvedEntry?.approved_business_date_choice).toBe('CLAIMED_DATE');
    expect(approvedEntry?.server_received_date).toBe(D_RECEIVED);
    expect(approvedEntry?.claimed_business_date).toBe(D_CLAIMED);

    const rejectedEntry = dashboardAfter.recent_rejected_delayed.find(
      (r) => r.id === r6CrossDayRejectId
    );
    expect(rejectedEntry).toBeDefined();
    expect(rejectedEntry?.business_date).toBe(D_RECEIVED);
    expect(rejectedEntry?.server_received_date).toBe(D_RECEIVED);
    expect(rejectedEntry?.claimed_business_date).toBe(D_CLAIMED);
    expect(rejectedEntry?.approved_business_date).toBeNull();

    // --- 4) Verify historical orders (both pre-existing and D_HIST) remained completely unchanged ---
    await setSession('postgres');
    const histOrderCheck = await db.query<{ business_date: string; total_paise: string }>(
      `SELECT business_date::text AS business_date, total_paise::text AS total_paise
       FROM public.orders
       WHERE id = $1`,
      [historicalOrderId]
    );
    expect(histOrderCheck.rows[0]).toEqual({
      business_date: D_HIST,
      total_paise: String(expectedTotal),
    });

    const histSnapshotAfter = await db.query<{
      id: string;
      business_date: string;
      total_paise: string;
    }>(
      `SELECT id, business_date::text AS business_date, total_paise::text AS total_paise
       FROM public.orders
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC`,
      [histSnapshotBefore.rows.map((r) => r.id)]
    );
    expect(histSnapshotAfter.rows).toEqual(histSnapshotBefore.rows);

    // Clean up D_HIST + r6CrossDayPendingId count awareness: test 7 expects exact count check
  });

  it('7. Verifies migration idempotency, reverse rollback safety (preserving historical orders & M14 backups), and clean reapplication', async () => {
    await setSession('postgres');

    // A. Idempotent re-application of Pre-15, M15, M16, M17, M18
    const r6Migrations = [
      '20261202000014_pre_m15_billing_lock_order_fix.sql',
      '20261202000015_midnight_ist_business_date_rollover.sql',
      '20261202000016_payment_bound_checkout_and_offline_review.sql',
      '20261202000017_owner_staff_reporting_parity.sql',
      '20261203000018_revision6_security_fixes.sql',
    ];
    for (const f of r6Migrations) {
      await db.exec(loadMigration(f));
    }

    // B. Reverse rollback: R18 -> R17 -> R16 -> R15 -> RPre-15 (twice to verify rollback idempotency)
    const r6Rollbacks = [
      '20261203000018_revision6_security_fixes_rollback.sql',
      '20261202000017_owner_staff_reporting_parity_rollback.sql',
      '20261202000016_payment_bound_checkout_and_offline_review_rollback.sql',
      '20261202000015_midnight_ist_business_date_rollover_rollback.sql',
      '20261202000014_pre_m15_billing_lock_order_fix_rollback.sql',
    ];
    for (const f of r6Rollbacks) {
      await db.exec(loadRollback(f));
    }
    for (const f of r6Rollbacks) {
      await db.exec(loadRollback(f));
    }

    // Verify historical orders were NEVER deleted and store cutoff restored to 4 AM
    // (5 from tests 1-6 + 1 historical D_HIST + 1 approved r6CrossDayPendingId = 7 total COMPLETED orders)
    const orderCountAfterRollback = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.orders WHERE status = 'COMPLETED'`
    );
    expect(Number(orderCountAfterRollback.rows[0].cnt)).toBe(7);

    const restoredCutoff = await db.query<{ business_day_cutoff_hour: number }>(
      `SELECT business_day_cutoff_hour FROM public.stores WHERE id = $1`,
      [STORE_1_ID]
    );
    expect(restoredCutoff.rows[0].business_day_cutoff_hour).toBe(4);

    // Verify Rollback 15 dropped compute_business_day_unresolved_items and restored Migration 11 volatility & now()
    const droppedHelper = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname = 'compute_business_day_unresolved_items'`
    );
    expect(Number(droppedHelper.rows[0].cnt)).toBe(0);

    // Verify Rollback 15 restored Migration 11 business-day function volatility & now()
    const rollbackProcs = await db.query<{ proname: string; provolatile: string }>(
      `SELECT p.proname, p.provolatile::text
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'resolve_business_date',
           'business_day_unresolved_items',
           'get_business_day_overview',
           'get_owner_financial_dashboard'
         )`
    );
    for (const row of rollbackProcs.rows) {
      expect(row.provolatile).toBe('s');
    }

    // Verify Migration 14 backup tables are still intact
    const m14Check = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM information_schema.tables
       WHERE table_schema = 'private'
         AND table_name IN ('migration_14_menu_item_backups', 'migration_14_menu_variant_backups')`
    );
    expect(Number(m14Check.rows[0].cnt)).toBe(2);

    // C. Re-apply Pre-15 -> M15 -> M16 -> M17 and verify live checkout + parity work again
    for (const f of r6Migrations) {
      await db.exec(loadMigration(f));
    }

    const reapplyProcs = await db.query<{ proname: string; provolatile: string }>(
      `SELECT p.proname, p.provolatile::text
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'resolve_business_date',
           'business_day_unresolved_items',
           'open_business_day',
           'get_business_day_overview',
           'get_owner_financial_dashboard'
         )`
    );
    expect(reapplyProcs.rows).toHaveLength(5);
    for (const row of reapplyProcs.rows) {
      expect(row.provolatile).toBe('v');
    }

    await setSession('authenticated', OWNER_USER_ID);
    const postReapplySummary = await db.query<{
      res: { finalized_sales: { order_count: number; net_sales_paise: number } };
    }>(
      `SELECT public.get_finalized_sales_summary($1, NULL, NULL) AS res`,
      [STORE_1_ID]
    );
    expect(postReapplySummary.rows[0].res.finalized_sales.order_count).toBe(5);
    expect(postReapplySummary.rows[0].res.finalized_sales.net_sales_paise).toBe(5 * expectedTotal);
  });

  it('8. Migration 18 enforces cross-store read isolation and restricts staff direct reads while preserving owner review', async () => {
    const STORE_2_ID = '00000000-0000-0000-0000-000000000099';
    const TERMINAL_2_ID = '00000000-0000-0000-0000-000000000098';
    const OWNER_2_ID = '11111111-1111-1111-1111-111111111199';
    const OWNER_UNASSIGNED_ID = '11111111-1111-1111-1111-111111111198';
    const STAFF_STORE2_ID = '22222222-2222-2222-2222-222222222299';

    await setSession('postgres');
    await db.exec(`
      INSERT INTO public.stores (id, name, address, phone, currency)
      VALUES ('${STORE_2_ID}', 'Everytime Creamery - Store 2', 'Juhu, Mumbai', '+91 98200 99999', 'INR')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.terminals (id, store_id, terminal_number, device_name)
      VALUES ('${TERMINAL_2_ID}', '${STORE_2_ID}', '01', 'Store 2 Counter #01')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO auth.users (id, email, email_confirmed_at)
      VALUES
        ('${OWNER_2_ID}', 'owner2@everytimecreamery.com', now()),
        ('${OWNER_UNASSIGNED_ID}', 'owner-unassigned@everytimecreamery.com', now()),
        ('${STAFF_STORE2_ID}', 'staff-store2@everytimecreamery.com', now())
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.profiles (id, store_id, role, full_name, is_active)
      VALUES
        ('${OWNER_2_ID}', '${STORE_2_ID}', 'owner', 'Store Two Owner', true),
        ('${OWNER_UNASSIGNED_ID}', NULL, 'owner', 'Unassigned Owner', true),
        ('${STAFF_STORE2_ID}', '${STORE_2_ID}', 'staff', 'Store Two Staff', true)
      ON CONFLICT (id) DO UPDATE
      SET store_id = EXCLUDED.store_id, role = EXCLUDED.role, is_active = true;
    `);

    // 1. Store 1 Owner sees Store 1 delayed orders & audit events
    await setSession('authenticated', OWNER_USER_ID);
    const owner1Delayed = await db.query<{ id: string; store_id: string }>(
      `SELECT id, store_id FROM public.delayed_offline_orders`
    );
    const owner1Events = await db.query<{ id: string; store_id: string }>(
      `SELECT id, store_id FROM public.delayed_offline_order_events`
    );
    expect(owner1Delayed.rows.length).toBeGreaterThan(0);
    expect(owner1Delayed.rows.every((r) => r.store_id === STORE_1_ID)).toBe(true);
    expect(owner1Events.rows.length).toBeGreaterThan(0);
    expect(owner1Events.rows.every((r) => r.store_id === STORE_1_ID)).toBe(true);

    // 2. Store 2 Owner sees ZERO Store 1 records across delayed_offline_orders,
    //    delayed_offline_order_events, billing_sessions, billing_session_events, and orders
    await setSession('authenticated', OWNER_2_ID);
    const owner2Delayed = await db.query(`SELECT id FROM public.delayed_offline_orders`);
    const owner2DelayedEvents = await db.query(`SELECT id FROM public.delayed_offline_order_events`);
    const owner2Sessions = await db.query(`SELECT id FROM public.billing_sessions WHERE store_id = $1`, [STORE_1_ID]);
    const owner2SessionEvents = await db.query(`SELECT id FROM public.billing_session_events WHERE store_id = $1`, [STORE_1_ID]);
    const owner2Orders = await db.query(`SELECT id FROM public.orders WHERE store_id = $1`, [STORE_1_ID]);

    expect(owner2Delayed.rows).toHaveLength(0);
    expect(owner2DelayedEvents.rows).toHaveLength(0);
    expect(owner2Sessions.rows).toHaveLength(0);
    expect(owner2SessionEvents.rows).toHaveLength(0);
    expect(owner2Orders.rows).toHaveLength(0);

    // 3. Unassigned owner (store_id IS NULL) fails closed with 0 rows
    await setSession('authenticated', OWNER_UNASSIGNED_ID);
    expect((await db.query(`SELECT id FROM public.delayed_offline_orders`)).rows).toHaveLength(0);
    expect((await db.query(`SELECT id FROM public.delayed_offline_order_events`)).rows).toHaveLength(0);

    // 4. Staff (same store AND other store) cannot directly SELECT delayed_offline_orders or events
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    expect((await db.query(`SELECT id FROM public.delayed_offline_orders`)).rows).toHaveLength(0);
    expect((await db.query(`SELECT id FROM public.delayed_offline_order_events`)).rows).toHaveLength(0);

    await setSession('authenticated', STAFF_STORE2_ID);
    expect((await db.query(`SELECT id FROM public.delayed_offline_orders`)).rows).toHaveLength(0);
    expect((await db.query(`SELECT id FROM public.delayed_offline_order_events`)).rows).toHaveLength(0);

    // 5. Preserve Owner Review: Store 1 Owner can still review & approve a Store 1 delayed order,
    //    while Store 2 Owner is rejected.
    const items = JSON.stringify([
      { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
    ]);
    const cashPay = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal, upi_utr: null }]);
    const reviewOrderId = 'd1000000-0000-4000-8000-000000000001';

    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const queued = await db.query<{ res: { review_status: string } }>(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [reviewOrderId, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    expect(queued.rows[0].res.review_status).toBe('PENDING_REVIEW');

    await setSession('authenticated', OWNER_2_ID);
    await expect(
      db.query(`SELECT public.review_delayed_offline_order($1, 'APPROVED', 'Cross-store attempt')`, [reviewOrderId])
    ).rejects.toThrow(/another store/i);

    await setSession('authenticated', OWNER_USER_ID);
    const approved = await db.query<{ res: { review_status: string; order_id: string } }>(
      `SELECT public.review_delayed_offline_order($1, 'APPROVED', 'Own-store owner verified') AS res`,
      [reviewOrderId]
    );
    expect(approved.rows[0].res.review_status).toBe('APPROVED');
    expect(approved.rows[0].res.order_id).toBe(reviewOrderId);
  });

  it('9. Migration 18 enforces offline staff attribution, rejects inactive/unrelated staff, preserves owner attribution, and aligns audit events', async () => {
    const STORE_2_ID = '00000000-0000-0000-0000-000000000099';
    const items = JSON.stringify([
      { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
    ]);
    const cashPay = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal, upi_utr: null }]);

    await setSession('postgres');
    const inactiveStaffRes = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
       VALUES ($1, 'Inactive Cashier', 'INACT-01', 'hash_inact', false)
       RETURNING id`,
      [STORE_1_ID]
    );
    const inactiveStaffId = inactiveStaffRes.rows[0].id;

    const store2StaffRes = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
       VALUES ($1, 'Store2 Cashier', 'S2-01', 'hash_s2', true)
       RETURNING id`,
      [STORE_2_ID]
    );
    const store2StaffId = store2StaffRes.rows[0].id;

    // A. PIN Staff A offline sync rejects impersonating PIN Staff B, inactive staff, or Store 2 staff
    await setSession('service_role');
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
         )`,
        [pinStaffTokenHash, 'd2000000-0000-4000-8000-000000000001', TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaff2MemberId, activeSessionId]
      )
    ).rejects.toThrow(/impersonation denied/i);

    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
         )`,
        [pinStaffTokenHash, 'd2000000-0000-4000-8000-000000000002', TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, inactiveStaffId, activeSessionId]
      )
    ).rejects.toThrow(/impersonation denied/i);

    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
         )`,
        [pinStaffTokenHash, 'd2000000-0000-4000-8000-000000000003', TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, store2StaffId, activeSessionId]
      )
    ).rejects.toThrow(/impersonation denied/i);

    // B. PIN Staff B syncing offline with p_staff_member_id = NULL on a session started by PIN Staff A
    //    MUST attribute BOTH delayed_offline_orders and delayed_offline_order_events to PIN Staff B (authenticated actor)!
    const pinBOfflineId = 'd2000000-0000-4000-8000-000000000004';
    const pinBRes = await db.query<{ res: { staff_member_id: string; cashier_id: string | null; review_status: string } }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, NULL, $8, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [pinStaff2TokenHash, pinBOfflineId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, activeSessionId]
    );
    expect(pinBRes.rows[0].res.review_status).toBe('PENDING_REVIEW');
    expect(pinBRes.rows[0].res.staff_member_id).toBe(pinStaff2MemberId);
    expect(pinBRes.rows[0].res.cashier_id).toBeNull();

    await setSession('postgres');
    const pinBDelayedRow = await db.query<{ cashier_id: string | null; staff_member_id: string }>(
      `SELECT cashier_id, staff_member_id FROM public.delayed_offline_orders WHERE id = $1`,
      [pinBOfflineId]
    );
    const pinBEventRow = await db.query<{ actor_id: string | null; staff_member_id: string; actor_role: string }>(
      `SELECT actor_id, staff_member_id, actor_role FROM public.delayed_offline_order_events WHERE delayed_order_id = $1`,
      [pinBOfflineId]
    );
    expect(pinBDelayedRow.rows[0]).toEqual({ cashier_id: null, staff_member_id: pinStaff2MemberId });
    expect(pinBEventRow.rows[0]).toEqual({ actor_id: null, staff_member_id: pinStaff2MemberId, actor_role: 'staff' });

    // C. Supabase Staff & Owner reject inactive staff_member_id even in OFFLINE_SYNC mode
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
         )`,
        ['d2000000-0000-4000-8000-000000000005', TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, inactiveStaffId, activeSessionId]
      )
    ).rejects.toThrow(/Selected staff member is inactive/i);

    // D. Preserve legitimate owner-only offline attribution when session has no staff_member_id
    await setSession('authenticated', OWNER_USER_ID);
    await db.query(`SELECT public.stop_billing_session($1, 'Switch to owner-operated shift')`, [activeSessionId]);
    const ownerSessionRes = await db.query<{ res: { session_id: string } }>(
      `SELECT public.start_billing_session($1, $2, NULL) AS res`,
      [STORE_1_ID, TERMINAL_1_ID]
    );
    const ownerOnlySessionId = ownerSessionRes.rows[0].res.session_id;

    // Owner still cannot attribute an inactive staff member in OFFLINE_SYNC
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
         )`,
        ['d2000000-0000-4000-8000-000000000006', TERMINAL_1_ID, items, cashPay, OWNER_USER_ID, menuItemPrice, expectedTotal, inactiveStaffId, ownerOnlySessionId]
      )
    ).rejects.toThrow(/Selected staff member is inactive/i);

    // Legitimate owner-only offline sync succeeds with consistent owner attribution
    const ownerOfflineId = 'd2000000-0000-4000-8000-000000000007';
    const ownerOfflineRes = await db.query<{ res: { cashier_id: string; staff_member_id: string | null; review_status: string } }>(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, NULL, $8, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [ownerOfflineId, TERMINAL_1_ID, items, cashPay, OWNER_USER_ID, menuItemPrice, expectedTotal, ownerOnlySessionId]
    );
    expect(ownerOfflineRes.rows[0].res.review_status).toBe('PENDING_REVIEW');
    expect(ownerOfflineRes.rows[0].res.cashier_id).toBe(OWNER_USER_ID);
    expect(ownerOfflineRes.rows[0].res.staff_member_id).toBeNull();

    await setSession('postgres');
    const ownerDelayedRow = await db.query<{ cashier_id: string; staff_member_id: string | null }>(
      `SELECT cashier_id, staff_member_id FROM public.delayed_offline_orders WHERE id = $1`,
      [ownerOfflineId]
    );
    const ownerEventRow = await db.query<{ actor_id: string; staff_member_id: string | null; actor_role: string }>(
      `SELECT actor_id, staff_member_id, actor_role FROM public.delayed_offline_order_events WHERE delayed_order_id = $1`,
      [ownerOfflineId]
    );
    expect(ownerDelayedRow.rows[0]).toEqual({ cashier_id: OWNER_USER_ID, staff_member_id: null });
    expect(ownerEventRow.rows[0]).toEqual({ actor_id: OWNER_USER_ID, staff_member_id: null, actor_role: 'owner' });

    // Restore activeSessionId pointing to the active session for test 10
    activeSessionId = ownerOnlySessionId;
  });

  it('10. Migration 18 blocks cross-cashier idempotent order disclosure in complete_pos_checkout_as_staff while preserving legitimate retries', async () => {
    const items = JSON.stringify([
      { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
    ]);
    const cashPay = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal, upi_utr: null }]);
    const upiPay = JSON.stringify([{ method: 'upi', amount_paise: expectedTotal, upi_utr: null }]);

    // A. PIN Staff A completes a LIVE order
    await setSession('service_role');
    const pinALiveOrderId = 'd3000000-0000-4000-8000-000000000001';
    const prepA = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout_as_staff(
         $1, $2, $3, $4::jsonb, 0, NULL, NULL, $5::jsonb, $6, $7, $8, $9, 120
       ) AS res`,
      [pinStaffTokenHash, pinALiveOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    const liveA = await db.query<{ res: { status: string; token_seq: number; idempotent: boolean } }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, $10, 'LIVE'
       ) AS res`,
      [pinStaffTokenHash, pinALiveOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, prepA.rows[0].res.live_checkout_token]
    );
    expect(liveA.rows[0].res.status).toBe('COMPLETED');
    expect(liveA.rows[0].res.idempotent).toBe(false);

    // Unrelated same-store PIN Staff B MUST NOT receive PIN Staff A's finalized order
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'LIVE'
         )`,
        [pinStaff2TokenHash, pinALiveOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaff2MemberId, activeSessionId]
      )
    ).rejects.toThrow(/belongs to another store or cashier/i);

    // PIN Staff B passing PIN Staff A's staff_member_id is rejected as impersonation
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'LIVE'
         )`,
        [pinStaff2TokenHash, pinALiveOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
      )
    ).rejects.toThrow(/impersonation denied/i);

    // Original PIN Staff A legitimate retry succeeds with idempotent: true and matching token_seq
    const retryA = await db.query<{ res: { status: string; token_seq: number; idempotent: boolean; staff_member_id: string } }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, $10, 'LIVE'
       ) AS res`,
      [pinStaffTokenHash, pinALiveOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, prepA.rows[0].res.live_checkout_token]
    );
    expect(retryA.rows[0].res.status).toBe('COMPLETED');
    expect(retryA.rows[0].res.idempotent).toBe(true);
    expect(retryA.rows[0].res.token_seq).toBe(liveA.rows[0].res.token_seq);
    expect(retryA.rows[0].res.staff_member_id).toBe(pinStaffMemberId);

    // B. PIN Staff A MUST NOT claim a Supabase-authenticated user's order even if staff_member_id matches PIN Staff A
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const supaOrderId = 'd3000000-0000-4000-8000-000000000002';
    const prepSupa = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout(
         $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
       ) AS res`,
      [supaOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    await db.query(
      `SELECT public.complete_pos_checkout(
         $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
       )`,
      [supaOrderId, TERMINAL_1_ID, items, cashPay, SUPABASE_STAFF_1_ID, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId, prepSupa.rows[0].res.live_checkout_token]
    );

    await setSession('service_role');
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'LIVE'
         )`,
        [pinStaffTokenHash, supaOrderId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
      )
    ).rejects.toThrow(/belongs to another store or cashier/i);

    // C. Delayed offline order idempotent retry: PIN Staff B blocked, PIN Staff A succeeds (PENDING & REJECTED), payment tamper blocked
    const pinADelayedId = 'd3000000-0000-4000-8000-000000000003';
    await db.query(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       )`,
      [pinStaffTokenHash, pinADelayedId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );

    // Unrelated PIN Staff B blocked on delayed offline order retry
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
         )`,
        [pinStaff2TokenHash, pinADelayedId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaff2MemberId, activeSessionId]
      )
    ).rejects.toThrow(/belongs to another store or cashier/i);

    // Tampered payment method rejected on delayed offline order retry
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
         )`,
        [pinStaffTokenHash, pinADelayedId, TERMINAL_1_ID, items, upiPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
      )
    ).rejects.toThrow(/Payment tampering rejected/i);

    // Legitimate PIN Staff A delayed retry succeeds
    const retryDelayedPending = await db.query<{ res: { review_status: string; idempotent: boolean } }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [pinStaffTokenHash, pinADelayedId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    expect(retryDelayedPending.rows[0].res.review_status).toBe('PENDING_REVIEW');
    expect(retryDelayedPending.rows[0].res.idempotent).toBe(true);

    // After Owner rejects, PIN Staff B is still blocked while PIN Staff A gets idempotent REJECTED
    await setSession('authenticated', OWNER_USER_ID);
    await db.query(
      `SELECT public.review_delayed_offline_order($1, 'REJECTED', 'Unverified offline slip')`,
      [pinADelayedId]
    );

    await setSession('service_role');
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
         )`,
        [pinStaff2TokenHash, pinADelayedId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaff2MemberId, activeSessionId]
      )
    ).rejects.toThrow(/belongs to another store or cashier/i);

    const retryDelayedRejected = await db.query<{ res: { review_status: string; idempotent: boolean } }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'OFFLINE_SYNC'
       ) AS res`,
      [pinStaffTokenHash, pinADelayedId, TERMINAL_1_ID, items, cashPay, menuItemPrice, expectedTotal, pinStaffMemberId, activeSessionId]
    );
    expect(retryDelayedRejected.rows[0].res.review_status).toBe('REJECTED');
    expect(retryDelayedRejected.rows[0].res.idempotent).toBe(true);

    // D. Verify SECURITY DEFINER, SET search_path = '', and least-privilege grants remain intact
    await setSession('postgres');
    const securityMeta = await db.query<{
      proname: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      anon_exec: boolean;
      auth_exec: boolean;
      sr_exec: boolean;
    }>(
      `SELECT
         p.proname,
         p.prosecdef,
         p.proconfig,
         has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
         has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
         has_function_privilege('service_role', p.oid, 'EXECUTE') AS sr_exec
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('complete_pos_checkout', 'complete_pos_checkout_as_staff')
       ORDER BY p.proname ASC`
    );
    expect(securityMeta.rows).toHaveLength(2);
    expect(securityMeta.rows[0]).toEqual({
      proname: 'complete_pos_checkout',
      prosecdef: true,
      proconfig: ['search_path=""'],
      anon_exec: false,
      auth_exec: true,
      sr_exec: true,
    });
    expect(securityMeta.rows[1]).toEqual({
      proname: 'complete_pos_checkout_as_staff',
      prosecdef: true,
      proconfig: ['search_path=""'],
      anon_exec: false,
      auth_exec: false,
      sr_exec: true,
    });
  });
});
