import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { hashSessionToken } from '@/lib/auth/staff-session';

describe('Migration 19 — Automatic Billing Activation, Reuse, Midnight IST, Authorized Daily Closure & Rollback (PGlite Migrations 00–19)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const STORE_2_ID = '00000000-0000-0000-0000-000000000099';
  const STORE_NO_TERM_ID = '00000000-0000-0000-0000-000000000088';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
  const TERMINAL_2_ID = '00000000-0000-0000-0000-000000000003';
  const STORE_2_TERMINAL_ID = '00000000-0000-0000-0000-000000000092';

  const OWNER_1_ID = '11111111-1111-1111-1111-111111111111';
  const OWNER_2_ID = '11111111-1111-1111-1111-111111111199';
  const OWNER_NO_TERM_ID = '11111111-1111-1111-1111-111111111188';
  const INACTIVE_OWNER_ID = '11111111-1111-1111-1111-111111111177';
  const SUPABASE_STAFF_1_ID = '22222222-2222-2222-2222-222222222222';

  let pinStaff1Id: string;
  let pinStaff1TokenHash: string;
  let pinStaff2Id: string;
  let pinStaff2TokenHash: string;
  let pinStaffStore2Id: string;
  let pinStaffStore2TokenHash: string;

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
    ];
    for (const f of post) {
      await db.exec(loadMigration(f));
    }

    await setSession('postgres');
    await db.exec(`
      INSERT INTO public.stores (id, name) VALUES
        ('${STORE_2_ID}', 'Everytime Creamery - Second Store'),
        ('${STORE_NO_TERM_ID}', 'Everytime Creamery - Unconfigured Store')
      ON CONFLICT (id) DO NOTHING;

      -- Add a second terminal to Store 1 (created AFTER Terminal 1) to verify deterministic primary-only activation
      INSERT INTO public.terminals (id, store_id, terminal_number, device_name, created_at)
      VALUES
        ('${TERMINAL_2_ID}', '${STORE_1_ID}', '02', 'Counter Terminal #02', NOW() + INTERVAL '1 hour'),
        ('${STORE_2_TERMINAL_ID}', '${STORE_2_ID}', '01', 'Store 2 Terminal #01', NOW())
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO auth.users (id, email) VALUES
        ('${OWNER_1_ID}', 'owner1@everytimecreamery.com'),
        ('${OWNER_2_ID}', 'owner2@everytimecreamery.com'),
        ('${OWNER_NO_TERM_ID}', 'owner-noterm@everytimecreamery.com'),
        ('${INACTIVE_OWNER_ID}', 'inactive-owner@everytimecreamery.com'),
        ('${SUPABASE_STAFF_1_ID}', 'staff1@everytimecreamery.com')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.profiles (id, store_id, role, full_name, cashier_code, is_active) VALUES
        ('${OWNER_1_ID}', '${STORE_1_ID}', 'owner', 'Store 1 Owner', 'OWN-01', true),
        ('${OWNER_2_ID}', '${STORE_2_ID}', 'owner', 'Store 2 Owner', 'OWN-02', true),
        ('${OWNER_NO_TERM_ID}', '${STORE_NO_TERM_ID}', 'owner', 'No-Terminal Owner', 'OWN-NT', true),
        ('${INACTIVE_OWNER_ID}', '${STORE_1_ID}', 'owner', 'Inactive Owner', 'OWN-OFF', false),
        ('${SUPABASE_STAFF_1_ID}', '${STORE_1_ID}', 'staff', 'Supabase Staff 1', 'SUP-01', true)
      ON CONFLICT (id) DO UPDATE SET
        store_id = EXCLUDED.store_id,
        role = EXCLUDED.role,
        full_name = EXCLUDED.full_name,
        is_active = EXCLUDED.is_active;
    `);

    const s1 = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
       VALUES ($1, 'Rohan PIN', 'PIN-01', true) RETURNING id`,
      [STORE_1_ID]
    );
    pinStaff1Id = s1.rows[0].id;
    pinStaff1TokenHash = await hashSessionToken('pin-staff-1-secret-token-auto-billing-123456');

    const s2 = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
       VALUES ($1, 'Meera PIN', 'PIN-02', true) RETURNING id`,
      [STORE_1_ID]
    );
    pinStaff2Id = s2.rows[0].id;
    pinStaff2TokenHash = await hashSessionToken('pin-staff-2-secret-token-auto-billing-123456');

    const s3 = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
       VALUES ($1, 'Store2 PIN', 'PIN-S2', true) RETURNING id`,
      [STORE_2_ID]
    );
    pinStaffStore2Id = s3.rows[0].id;
    pinStaffStore2TokenHash = await hashSessionToken('pin-staff-store2-secret-token-1234567890');

    await db.query(
      `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
       VALUES
         ($1, $2, $3, NOW() + INTERVAL '12 hours'),
         ($4, $2, $5, NOW() + INTERVAL '12 hours'),
         ($6, $7, $8, NOW() + INTERVAL '12 hours')`,
      [
        pinStaff1Id,
        STORE_1_ID,
        pinStaff1TokenHash,
        pinStaff2Id,
        pinStaff2TokenHash,
        pinStaffStore2Id,
        STORE_2_ID,
        pinStaffStore2TokenHash,
      ]
    );

    const itemRes = await db.query<{ id: string; base_price_paise: string }>(
      `SELECT id, base_price_paise FROM public.menu_items
       WHERE category_id = 'gelato' AND is_archived = false AND is_available = true
       LIMIT 1`
    );
    menuItemId = itemRes.rows[0].id;
    menuItemPrice = Number(itemRes.rows[0].base_price_paise);
    expectedTax = Math.floor((menuItemPrice * 500 + 5000) / 10000);
    expectedTotal = menuItemPrice + expectedTax;
  }, 30000);

  afterAll(async () => {
    if (db) {
      await db.close();
    }
  });

  it('1. Owner login activates ONLY the primary/default terminal, and subsequent Owner + Staff PIN logins reuse it without duplicate audit events or metadata mutation', async () => {
    await setSession('authenticated', OWNER_1_ID);
    const ownerStartRes = await db.query<{
      res: {
        success: boolean;
        created: boolean;
        reused: boolean;
        session_id: string;
        terminal_id: string;
        started_at: string;
        started_by: string;
      };
    }>(`SELECT public.ensure_active_billing_session($1, NULL, NULL) AS res`, [STORE_1_ID]);

    const first = ownerStartRes.rows[0].res;
    expect(first.success).toBe(true);
    expect(first.created).toBe(true);
    expect(first.reused).toBe(false);
    expect(first.terminal_id).toBe(TERMINAL_1_ID);

    // Terminal 2 MUST remain inactive (Owner login activates primary/default terminal only)
    await setSession('postgres');
    const term2Sessions = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
      [TERMINAL_2_ID]
    );
    expect(Number(term2Sessions.rows[0].cnt)).toBe(0);

    // Audit metadata records owner_login + supabase_user
    const eventsAfter1 = await db.query<{ event_type: string; metadata: Record<string, unknown> }>(
      `SELECT event_type, metadata FROM public.billing_session_events WHERE session_id = $1`,
      [first.session_id]
    );
    expect(eventsAfter1.rows).toHaveLength(1);
    expect(eventsAfter1.rows[0].event_type).toBe('SESSION_STARTED');
    expect(eventsAfter1.rows[0].metadata).toMatchObject({
      auth_type: 'supabase_user',
      activation_source: 'owner_login',
    });

    // Subsequent Owner login reuses the exact same session
    await setSession('authenticated', OWNER_1_ID);
    const ownerReuseRes = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string; started_at: string; started_by: string };
    }>(`SELECT public.ensure_active_billing_session($1, NULL, NULL) AS res`, [STORE_1_ID]);
    expect(ownerReuseRes.rows[0].res.created).toBe(false);
    expect(ownerReuseRes.rows[0].res.reused).toBe(true);
    expect(ownerReuseRes.rows[0].res.session_id).toBe(first.session_id);
    expect(ownerReuseRes.rows[0].res.started_at).toBe(first.started_at);
    expect(ownerReuseRes.rows[0].res.started_by).toBe(OWNER_1_ID);

    // Subsequent Staff PIN login ALSO reuses the exact same active session
    await setSession('service_role');
    const staffReuseRes = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string; started_at: string; started_by: string };
    }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [pinStaff1TokenHash]);
    expect(staffReuseRes.rows[0].res.created).toBe(false);
    expect(staffReuseRes.rows[0].res.reused).toBe(true);
    expect(staffReuseRes.rows[0].res.session_id).toBe(first.session_id);
    expect(staffReuseRes.rows[0].res.started_at).toBe(first.started_at);
    expect(staffReuseRes.rows[0].res.started_by).toBe(OWNER_1_ID);

    // Still strictly 1 ACTIVE session and strictly 1 SESSION_STARTED event (zero duplicates)
    await setSession('postgres');
    const activeCount = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
      [TERMINAL_1_ID]
    );
    expect(Number(activeCount.rows[0].cnt)).toBe(1);

    const eventsAfterReuse = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_session_events WHERE session_id = $1`,
      [first.session_id]
    );
    expect(Number(eventsAfterReuse.rows[0].cnt)).toBe(1);
  });

  it('2. Blocks inactive users, cross-store activation, cross-store terminals, missing terminals, and Staff stop attempts', async () => {
    // Inactive owner rejected
    await setSession('authenticated', INACTIVE_OWNER_ID);
    await expect(
      db.query(`SELECT public.ensure_active_billing_session($1, NULL, NULL)`, [STORE_1_ID])
    ).rejects.toThrow(/Active owner or staff profile is required/i);

    // Owner 2 attempting Store 1 rejected
    await setSession('authenticated', OWNER_2_ID);
    await expect(
      db.query(`SELECT public.ensure_active_billing_session($1, NULL, NULL)`, [STORE_1_ID])
    ).rejects.toThrow(/another store/i);

    // Store 2 PIN staff attempting Store 1 terminal rejected
    await setSession('service_role');
    await expect(
      db.query(`SELECT public.ensure_active_billing_session_as_staff($1, $2)`, [
        pinStaffStore2TokenHash,
        TERMINAL_1_ID,
      ])
    ).rejects.toThrow(/does not belong to specified store/i);

    // Missing terminal returns clean validation error
    await setSession('authenticated', OWNER_NO_TERM_ID);
    await expect(
      db.query(`SELECT public.ensure_active_billing_session($1, NULL, NULL)`, [STORE_NO_TERM_ID])
    ).rejects.toThrow(/No terminal registered/i);

    // Fetch current active session ID on Terminal 1
    await setSession('postgres');
    const activeRow = await db.query<{ id: string }>(
      `SELECT id FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
      [TERMINAL_1_ID]
    );
    const activeId = activeRow.rows[0].id;

    // Supabase staff CANNOT stop billing
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    await expect(
      db.query(`SELECT public.stop_billing_session($1, 'Staff try')`, [activeId])
    ).rejects.toThrow(/Forbidden: Staff cannot stop billing sessions/i);

    // PIN staff CANNOT stop billing
    await setSession('service_role');
    await expect(
      db.query(`SELECT public.stop_billing_session_as_staff($1, $2, 'PIN staff try')`, [
        pinStaff1TokenHash,
        activeId,
      ])
    ).rejects.toThrow(/Forbidden: Staff cannot stop billing sessions/i);

    // Cross-store Owner CANNOT stop Store 1 billing
    await setSession('authenticated', OWNER_2_ID);
    await expect(
      db.query(`SELECT public.stop_billing_session($1, 'Cross store owner')`, [activeId])
    ).rejects.toThrow(/another store/i);
  });

  it('3. Staff PIN login creates a fresh active session when none exists, and Owner login reuses it preserving original PIN starter', async () => {
    // Owner stops the session from test 1 so we start clean
    await setSession('postgres');
    const prevActive = await db.query<{ id: string }>(
      `SELECT id FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
      [TERMINAL_1_ID]
    );
    await setSession('authenticated', OWNER_1_ID);
    await db.query(`SELECT public.stop_billing_session($1, 'Setup clean start')`, [
      prevActive.rows[0].id,
    ]);

    // Staff PIN 1 activates billing
    await setSession('service_role');
    const staffStartRes = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string; staff_member_id: string; started_at: string };
    }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [pinStaff1TokenHash]);

    const staffSess = staffStartRes.rows[0].res;
    expect(staffSess.created).toBe(true);
    expect(staffSess.reused).toBe(false);
    expect(staffSess.staff_member_id).toBe(pinStaff1Id);

    await setSession('postgres');
    const ev = await db.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM public.billing_session_events WHERE session_id = $1 AND event_type = 'SESSION_STARTED'`,
      [staffSess.session_id]
    );
    expect(ev.rows[0].metadata).toMatchObject({
      auth_type: 'staff_pin',
      activation_source: 'staff_pin_login',
    });

    // Staff PIN 2 reuses Staff PIN 1's active session without altering staff_member_id
    await setSession('service_role');
    const staff2Reuse = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string; staff_member_id: string };
    }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [pinStaff2TokenHash]);
    expect(staff2Reuse.rows[0].res.created).toBe(false);
    expect(staff2Reuse.rows[0].res.reused).toBe(true);
    expect(staff2Reuse.rows[0].res.session_id).toBe(staffSess.session_id);
    expect(staff2Reuse.rows[0].res.staff_member_id).toBe(pinStaff1Id);

    // Owner login also reuses Staff PIN 1's active session
    await setSession('authenticated', OWNER_1_ID);
    const ownerReuse = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string; staff_member_id: string };
    }>(`SELECT public.ensure_active_billing_session($1, NULL, NULL) AS res`, [STORE_1_ID]);
    expect(ownerReuse.rows[0].res.created).toBe(false);
    expect(ownerReuse.rows[0].res.reused).toBe(true);
    expect(ownerReuse.rows[0].res.session_id).toBe(staffSess.session_id);
    expect(ownerReuse.rows[0].res.staff_member_id).toBe(pinStaff1Id);
  });

  it('4. Midnight IST rollover leaves billing ACTIVE while assigning the new IST business date to orders', async () => {
    await setSession('postgres');
    const activeRow = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
      [TERMINAL_1_ID]
    );
    const sessionId = activeRow.rows[0].id;

    // Verify resolve_business_date across midnight IST
    const dateCheck = await db.query<{ before_mid: string; after_mid: string }>(
      `SELECT
         public.resolve_business_date($1, '2026-12-04T23:59:59+05:30'::timestamptz)::text AS before_mid,
         public.resolve_business_date($1, '2026-12-05T00:00:01+05:30'::timestamptz)::text AS after_mid`,
      [STORE_1_ID]
    );
    expect(dateCheck.rows[0].before_mid).toBe('2026-12-04');
    expect(dateCheck.rows[0].after_mid).toBe('2026-12-05');

    // Place a live checkout order as PIN Staff 1 on the active session
    const orderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa001';
    const items = JSON.stringify([{ menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice }]);
    const payments = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal }]);

    await setSession('service_role');
    const prep = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout_as_staff($1, $2, $3, $4::jsonb, 0, NULL, NULL, $5::jsonb, $6, $7, $8, $9, 120) AS res`,
      [pinStaff1TokenHash, orderId, TERMINAL_1_ID, items, payments, menuItemPrice, expectedTotal, pinStaff1Id, sessionId]
    );

    const checkout = await db.query<{ res: { status: string; billing_session_id: string; business_date: string } }>(
      `SELECT public.complete_pos_checkout_as_staff($1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, NOW(), NULL, $6, $7, $8, $9, $10, 'LIVE') AS res`,
      [
        pinStaff1TokenHash,
        orderId,
        TERMINAL_1_ID,
        items,
        payments,
        menuItemPrice,
        expectedTotal,
        pinStaff1Id,
        sessionId,
        prep.rows[0].res.live_checkout_token,
      ]
    );

    expect(checkout.rows[0].res.status).toBe('COMPLETED');
    expect(checkout.rows[0].res.billing_session_id).toBe(sessionId);

    // Session remains ACTIVE (no midnight stop)
    await setSession('postgres');
    const stillActive = await db.query<{ status: string }>(
      `SELECT status FROM public.billing_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(stillActive.rows[0].status).toBe('ACTIVE');
  });

  it('5. Authorized Owner Daily Closure rolls back billing stop on unresolved failure, then succeeds atomically and allows subsequent login activation without reopening closed day', async () => {
    await setSession('authenticated', OWNER_1_ID);

    // Open today's business day
    const openRes = await db.query<{ res: { business_day_id: string; business_date: string; status: string } }>(
      `SELECT public.open_business_day($1, NULL, 100000, 'Morning open') AS res`,
      [STORE_1_ID]
    );
    const dayId = openRes.rows[0].res.business_day_id;
    const dayDate = openRes.rows[0].res.business_date;

    await setSession('postgres');
    const beforeSess = await db.query<{ id: string }>(
      `SELECT id FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
      [TERMINAL_1_ID]
    );
    const activeSessionId = beforeSess.rows[0].id;

    // Attempting closure WITHOUT acknowledging CASH_NOT_RECONCILED must fail AND ROLL BACK the billing stop!
    await setSession('authenticated', OWNER_1_ID);
    await expect(
      db.query(
        `SELECT public.close_business_day_and_stop_billing($1, 'Attempt without ack', false, 'Night close')`,
        [dayId]
      )
    ).rejects.toThrow(/Acknowledgement required/i);

    // Verify transactional rollback: billing session is STILL ACTIVE and ZERO SESSION_STOPPED events exist for it!
    await setSession('postgres');
    const afterFailedClose = await db.query<{ status: string; stopped_at: string | null }>(
      `SELECT status, stopped_at FROM public.billing_sessions WHERE id = $1`,
      [activeSessionId]
    );
    expect(afterFailedClose.rows[0].status).toBe('ACTIVE');
    expect(afterFailedClose.rows[0].stopped_at).toBeNull();

    const strayStops = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_session_events WHERE session_id = $1 AND event_type = 'SESSION_STOPPED'`,
      [activeSessionId]
    );
    expect(Number(strayStops.rows[0].cnt)).toBe(0);

    // Staff attempting close_business_day_and_stop_billing is rejected
    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    await expect(
      db.query(`SELECT public.close_business_day_and_stop_billing($1, 'Staff try', true, 'Nope')`, [dayId])
    ).rejects.toThrow(/owner/i);

    // Now Owner executes valid Authorized Daily Closure (acknowledging unresolved cash count)
    await setSession('authenticated', OWNER_1_ID);
    const closeRes = await db.query<{
      res: {
        success: boolean;
        status: string;
        stopped_billing_session_count: number;
        z_report: { version: number; report_type: string };
      };
    }>(
      `SELECT public.close_business_day_and_stop_billing($1, 'Closing night shift', true, 'End of business day') AS res`,
      [dayId]
    );
    expect(closeRes.rows[0].res.success).toBe(true);
    expect(closeRes.rows[0].res.status).toBe('CLOSED');
    expect(closeRes.rows[0].res.stopped_billing_session_count).toBe(1);
    expect(closeRes.rows[0].res.z_report.version).toBe(1);
    expect(closeRes.rows[0].res.z_report.report_type).toBe('ORIGINAL');

    // Verify session is STOPPED, audit event has stop_source = 'authorized_business_close', and historical orders intact
    await setSession('postgres');
    const stoppedRow = await db.query<{ status: string; stop_reason: string; stopped_by: string }>(
      `SELECT status, stop_reason, stopped_by FROM public.billing_sessions WHERE id = $1`,
      [activeSessionId]
    );
    expect(stoppedRow.rows[0].status).toBe('STOPPED');
    expect(stoppedRow.rows[0].stop_reason).toBe('End of business day');
    expect(stoppedRow.rows[0].stopped_by).toBe(OWNER_1_ID);

    const stopEv = await db.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM public.billing_session_events WHERE session_id = $1 AND event_type = 'SESSION_STOPPED'`,
      [activeSessionId]
    );
    expect(stopEv.rows).toHaveLength(1);
    expect(stopEv.rows[0].metadata).toMatchObject({
      stop_source: 'authorized_business_close',
      business_day_id: dayId,
      business_date: dayDate,
    });

    // Approved Rule 2B: Subsequent valid Staff PIN login starts a NEW active billing session,
    // while keeping the closed business day strictly CLOSED (never silently reopened!)
    await setSession('service_role');
    const postCloseStart = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string };
    }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [pinStaff1TokenHash]);

    expect(postCloseStart.rows[0].res.created).toBe(true);
    expect(postCloseStart.rows[0].res.reused).toBe(false);
    expect(postCloseStart.rows[0].res.session_id).not.toBe(activeSessionId);

    await setSession('postgres');
    const dayAfterLogin = await db.query<{ status: string; closed_at: string | null }>(
      `SELECT status, closed_at FROM public.business_days WHERE id = $1`,
      [dayId]
    );
    expect(dayAfterLogin.rows[0].status).toBe('CLOSED');
    expect(dayAfterLogin.rows[0].closed_at).not.toBeNull();

    // Verify closed-day checkout protection: placing an order on the already-CLOSED date
    // leaves business_days strictly CLOSED and automatically issues an AMENDED v2 Z-report
    const lateOrderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa002';
    const items = JSON.stringify([{ menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice }]);
    const payments = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal }]);
    await setSession('service_role');
    const prep2 = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout_as_staff($1, $2, $3, $4::jsonb, 0, NULL, NULL, $5::jsonb, $6, $7, $8, $9, 120) AS res`,
      [
        pinStaff1TokenHash,
        lateOrderId,
        TERMINAL_1_ID,
        items,
        payments,
        menuItemPrice,
        expectedTotal,
        pinStaff1Id,
        postCloseStart.rows[0].res.session_id,
      ]
    );
    await db.query(
      `SELECT public.complete_pos_checkout_as_staff($1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, NOW(), NULL, $6, $7, $8, $9, $10, 'LIVE')`,
      [
        pinStaff1TokenHash,
        lateOrderId,
        TERMINAL_1_ID,
        items,
        payments,
        menuItemPrice,
        expectedTotal,
        pinStaff1Id,
        postCloseStart.rows[0].res.session_id,
        prep2.rows[0].res.live_checkout_token,
      ]
    );

    await setSession('postgres');
    const dayStillClosed = await db.query<{ status: string }>(
      `SELECT status FROM public.business_days WHERE id = $1`,
      [dayId]
    );
    expect(dayStillClosed.rows[0].status).toBe('CLOSED');

    const zReports = await db.query<{ version: number; report_type: string }>(
      `SELECT version, report_type FROM public.z_reports WHERE business_day_id = $1 ORDER BY version ASC`,
      [dayId]
    );
    expect(zReports.rows).toEqual([
      { version: 1, report_type: 'ORIGINAL' },
      { version: 2, report_type: 'AMENDED' },
    ]);
  });

  it('6. Migration 19 is idempotent, paired rollback executes cleanly without data loss, and re-apply succeeds', async () => {
    await setSession('postgres');
    const beforeCounts = await db.query<{ sessions: string; events: string; orders: string }>(
      `SELECT
         (SELECT COUNT(*)::TEXT FROM public.billing_sessions) AS sessions,
         (SELECT COUNT(*)::TEXT FROM public.billing_session_events) AS events,
         (SELECT COUNT(*)::TEXT FROM public.orders) AS orders`
    );

    // Re-apply Migration 19 idempotently
    await db.exec(loadMigration('20261204000019_auto_billing_activation.sql'));

    // Run Rollback 19 twice (idempotent rollback)
    await db.exec(loadRollback('20261204000019_auto_billing_activation_rollback.sql'));
    await db.exec(loadRollback('20261204000019_auto_billing_activation_rollback.sql'));

    // Verify new functions dropped after rollback
    const fnAfterRollback = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'ensure_active_billing_session',
           'ensure_active_billing_session_as_staff',
           'ensure_active_billing_session_internal',
           'close_business_day_and_stop_billing'
         )`
    );
    expect(Number(fnAfterRollback.rows[0].cnt)).toBe(0);

    // Re-apply Migration 19 cleanly
    await db.exec(loadMigration('20261204000019_auto_billing_activation.sql'));

    const afterCounts = await db.query<{ sessions: string; events: string; orders: string }>(
      `SELECT
         (SELECT COUNT(*)::TEXT FROM public.billing_sessions) AS sessions,
         (SELECT COUNT(*)::TEXT FROM public.billing_session_events) AS events,
         (SELECT COUNT(*)::TEXT FROM public.orders) AS orders`
    );
    expect(afterCounts.rows[0]).toEqual(beforeCounts.rows[0]);
  });
});
