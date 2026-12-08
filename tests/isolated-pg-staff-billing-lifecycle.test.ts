import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { hashSessionToken } from '@/lib/auth/staff-session';

describe('Migration 20 & 21 — Simplified Staff Login/Logout Billing Lifecycle & Audit (PGlite Migrations 00–21)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const STORE_2_ID = '00000000-0000-0000-0000-000000000099';
  const STORE_NO_TERM_ID = '00000000-0000-0000-0000-000000000088';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
  const TERMINAL_2_ID = '00000000-0000-0000-0000-000000000003';
  const STORE_2_TERMINAL_ID = '00000000-0000-0000-0000-000000000092';

  const OWNER_1_ID = '11111111-1111-1111-1111-111111111111';
  const OWNER_2_ID = '11111111-1111-1111-1111-111111111199';
  const INACTIVE_OWNER_ID = '11111111-1111-1111-1111-111111111177';
  const SUPABASE_STAFF_1_ID = '22222222-2222-2222-2222-222222222222';

  let pinStaff1Id: string;
  let pinStaff1bId: string;
  let pinStaffStore2Id: string;
  let pinStaffNoTermId: string;
  let menuItemId: string;
  let menuItemPrice: number;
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
      '20261204000020_staff_login_logout_billing_lifecycle.sql',
      '20261205000021_staff_billing_lifecycle_security_and_hardening.sql',
    ];
    for (const f of post) {
      await db.exec(loadMigration(f));
    }

    await setSession('postgres');
    await db.exec(`
      INSERT INTO public.stores (id, name) VALUES
        ('${STORE_2_ID}', 'Everytime Creamery - Second Store'),
        ('${STORE_NO_TERM_ID}', 'Everytime Creamery - No Terminal Store')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.terminals (id, store_id, terminal_number, device_name, created_at)
      VALUES
        ('${TERMINAL_2_ID}', '${STORE_1_ID}', '02', 'Counter Terminal #02', NOW() + INTERVAL '1 hour'),
        ('${STORE_2_TERMINAL_ID}', '${STORE_2_ID}', '01', 'Store 2 Terminal #01', NOW())
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO auth.users (id, email) VALUES
        ('${OWNER_1_ID}', 'owner1@everytimecreamery.com'),
        ('${OWNER_2_ID}', 'owner2@everytimecreamery.com'),
        ('${INACTIVE_OWNER_ID}', 'inactive-owner@everytimecreamery.com'),
        ('${SUPABASE_STAFF_1_ID}', 'staff1@everytimecreamery.com')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.profiles (id, store_id, role, full_name, cashier_code, is_active) VALUES
        ('${OWNER_1_ID}', '${STORE_1_ID}', 'owner', 'Store 1 Owner', 'OWN-01', true),
        ('${OWNER_2_ID}', '${STORE_2_ID}', 'owner', 'Store 2 Owner', 'OWN-02', true),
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
       VALUES ($1, 'Asha Cashier', 'C01', true) RETURNING id`,
      [STORE_1_ID]
    );
    pinStaff1Id = s1.rows[0].id;

    const s1b = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
       VALUES ($1, 'Vikram Cashier', 'C03', true) RETURNING id`,
      [STORE_1_ID]
    );
    pinStaff1bId = s1b.rows[0].id;

    const s2 = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
       VALUES ($1, 'Store2 Cashier', 'C02', true) RETURNING id`,
      [STORE_2_ID]
    );
    pinStaffStore2Id = s2.rows[0].id;

    const sNoTerm = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
       VALUES ($1, 'NoTerm Cashier', 'CNT1', true) RETURNING id`,
      [STORE_NO_TERM_ID]
    );
    pinStaffNoTermId = sNoTerm.rows[0].id;

    const itemRes = await db.query<{ id: string; base_price_paise: string }>(
      `SELECT id, base_price_paise FROM public.menu_items
       WHERE category_id = 'gelato' AND is_archived = false AND is_available = true
       LIMIT 1`
    );
    menuItemId = itemRes.rows[0].id;
    menuItemPrice = Number(itemRes.rows[0].base_price_paise);
    const expectedTax = Math.floor((menuItemPrice * 500 + 5000) / 10000);
    expectedTotal = menuItemPrice + expectedTax;
  }, 30000);

  afterAll(async () => {
    if (db) {
      await db.close();
    }
  });

  it('1. Staff PIN login creates auth session, starts billing, reuses active billing without duplicates, and records STAFF_LOGIN + BILLING_SESSION_STARTED without secrets', async () => {
    const rawToken1 = 'staff-login-raw-secret-token-1111111111111111';
    const tokenHash1 = await hashSessionToken(rawToken1);
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();

    await setSession('service_role');
    const created1 = await db.query<{ res: { id: string; expires_at: string } }>(
      `SELECT public.create_staff_auth_session($1, $2, $3, $4, '127.0.0.1', 'vitest') AS res`,
      [pinStaff1Id, STORE_1_ID, tokenHash1, expiresAt]
    );
    const authSess1Id = created1.rows[0].res.id;
    expect(authSess1Id).toBeTruthy();

    const act1 = await db.query<{
      res: { success: boolean; created: boolean; reused: boolean; session_id: string; terminal_id: string };
    }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [tokenHash1]);
    expect(act1.rows[0].res.success).toBe(true);
    expect(act1.rows[0].res.created).toBe(true);
    expect(act1.rows[0].res.reused).toBe(false);
    expect(act1.rows[0].res.terminal_id).toBe(TERMINAL_1_ID);
    const billingSess1Id = act1.rows[0].res.session_id;

    // Re-calling activation while active reuses the existing session without duplicates
    const act1Reuse = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string };
    }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [tokenHash1]);
    expect(act1Reuse.rows[0].res.created).toBe(false);
    expect(act1Reuse.rows[0].res.reused).toBe(true);
    expect(act1Reuse.rows[0].res.session_id).toBe(billingSess1Id);

    // Secondary terminal in Store 1 stays inactive (primary terminal consistency)
    await setSession('postgres');
    const term2Active = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
      [TERMINAL_2_ID]
    );
    expect(Number(term2Active.rows[0].cnt)).toBe(0);

    // Another Staff PIN login in Store 1 while billing is already active reuses billingSess1Id
    await setSession('service_role');
    const tokenHash1b = await hashSessionToken('staff-1b-reuse-secret-token-111111111111');
    await db.query(
      `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`,
      [pinStaff1bId, STORE_1_ID, tokenHash1b, expiresAt]
    );
    const act1b = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string; terminal_id: string };
    }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [tokenHash1b]);
    expect(act1b.rows[0].res.created).toBe(false);
    expect(act1b.rows[0].res.reused).toBe(true);
    expect(act1b.rows[0].res.session_id).toBe(billingSess1Id);
    expect(act1b.rows[0].res.terminal_id).toBe(TERMINAL_1_ID);

    // Place a live checkout order under the active session to verify checkout + totals on stop
    const orderId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb001';
    const items = JSON.stringify([{ menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice }]);
    const payments = JSON.stringify([{ method: 'cash', amount_paise: expectedTotal }]);

    const prep = await db.query<{ res: { live_checkout_token: string } }>(
      `SELECT public.prepare_live_checkout_as_staff($1, $2, $3, $4::jsonb, 0, NULL, NULL, $5::jsonb, $6, $7, $8, $9, 120) AS res`,
      [tokenHash1, orderId, TERMINAL_1_ID, items, payments, menuItemPrice, expectedTotal, pinStaff1Id, billingSess1Id]
    );
    const checkout = await db.query<{ res: { status: string; billing_session_id: string } }>(
      `SELECT public.complete_pos_checkout_as_staff($1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, NOW(), NULL, $6, $7, $8, $9, $10, 'LIVE') AS res`,
      [
        tokenHash1,
        orderId,
        TERMINAL_1_ID,
        items,
        payments,
        menuItemPrice,
        expectedTotal,
        pinStaff1Id,
        billingSess1Id,
        prep.rows[0].res.live_checkout_token,
      ]
    );
    expect(checkout.rows[0].res.status).toBe('COMPLETED');
    expect(checkout.rows[0].res.billing_session_id).toBe(billingSess1Id);

    // Verify audit events recorded and strictly secret-free
    await setSession('postgres');
    const events = await db.query<{
      event_type: string;
      staff_session_id: string;
      billing_session_id: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT event_type, staff_session_id, billing_session_id, metadata
       FROM public.staff_activity_events
       WHERE staff_session_id = $1
       ORDER BY created_at ASC`,
      [authSess1Id]
    );
    expect(events.rows.map((r) => r.event_type)).toEqual([
      'STAFF_LOGIN',
      'BILLING_SESSION_STARTED',
    ]);
    expect(events.rows[1].billing_session_id).toBe(billingSess1Id);

    const serialized = JSON.stringify(events.rows);
    expect(serialized).not.toContain(rawToken1);
    expect(serialized).not.toContain(tokenHash1);
  });

  it('2. Staff logout stops active billing, revokes auth session, records events once, and repeated logout is strictly idempotent', async () => {
    const rawToken1 = 'staff-login-raw-secret-token-1111111111111111';
    const tokenHash1 = await hashSessionToken(rawToken1);

    await setSession('service_role');
    const logout1 = await db.query<{
      res: {
        success: boolean;
        idempotent: boolean;
        logged_out: boolean;
        billing_stopped: boolean;
        staff_session_id: string;
        billing_session_id: string;
        terminal_id: string;
      };
    }>(`SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Staff logout', NULL) AS res`, [
      tokenHash1,
    ]);

    const firstRes = logout1.rows[0].res;
    expect(firstRes.success).toBe(true);
    expect(firstRes.idempotent).toBe(false);
    expect(firstRes.logged_out).toBe(true);
    expect(firstRes.billing_stopped).toBe(true);
    expect(firstRes.terminal_id).toBe(TERMINAL_1_ID);

    // Repeated logout with the same token MUST be idempotent and emit zero duplicates
    const logout2 = await db.query<{
      res: {
        success: boolean;
        idempotent: boolean;
        logged_out: boolean;
        already_revoked: boolean;
        billing_stopped: boolean;
      };
    }>(`SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Staff logout', NULL) AS res`, [
      tokenHash1,
    ]);
    expect(logout2.rows[0].res.success).toBe(true);
    expect(logout2.rows[0].res.idempotent).toBe(true);
    expect(logout2.rows[0].res.logged_out).toBe(false);
    expect(logout2.rows[0].res.already_revoked).toBe(true);
    expect(logout2.rows[0].res.billing_stopped).toBe(false);

    // Revoked token can no longer authenticate
    const verifyRevoked = await db.query<{ v: { valid: boolean } }>(
      `SELECT public.verify_staff_session_token($1) AS v`,
      [tokenHash1]
    );
    expect(verifyRevoked.rows[0].v.valid).toBe(false);

    await setSession('postgres');
    const billingRow = await db.query<{
      status: string;
      stopped_by: string | null;
      stopped_by_staff_member_id: string | null;
      stop_reason: string | null;
    }>(`SELECT status, stopped_by, stopped_by_staff_member_id, stop_reason FROM public.billing_sessions WHERE id = $1`, [
      firstRes.billing_session_id,
    ]);
    expect(billingRow.rows[0]).toEqual({
      status: 'STOPPED',
      stopped_by: null,
      stopped_by_staff_member_id: pinStaff1Id,
      stop_reason: 'Staff logout',
    });

    // Exactly 1 SESSION_STOPPED in billing_session_events with accurate order count
    const billingStopEvents = await db.query<{
      event_type: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT event_type, metadata FROM public.billing_session_events WHERE session_id = $1 AND event_type = 'SESSION_STOPPED'`,
      [firstRes.billing_session_id]
    );
    expect(billingStopEvents.rows).toHaveLength(1);
    expect(billingStopEvents.rows[0].metadata).toMatchObject({
      stop_source: 'staff_logout',
      order_count: 1,
      sales_total_paise: expectedTotal,
    });

    // Exactly 4 lifecycle events in staff_activity_events (no duplicates after repeated logout)
    const activityEvents = await db.query<{ event_type: string; metadata: Record<string, unknown> }>(
      `SELECT event_type, metadata FROM public.staff_activity_events WHERE staff_session_id = $1 ORDER BY created_at ASC`,
      [firstRes.staff_session_id]
    );
    expect(activityEvents.rows.map((r) => r.event_type)).toEqual([
      'STAFF_LOGIN',
      'BILLING_SESSION_STARTED',
      'BILLING_SESSION_STOPPED',
      'STAFF_LOGOUT',
    ]);
    expect(JSON.stringify(activityEvents.rows)).not.toContain(rawToken1);
    expect(JSON.stringify(activityEvents.rows)).not.toContain(tokenHash1);

    // Staff logout when billing is ALREADY inactive (1b logs out after Staff 1 already stopped billing)
    await setSession('service_role');
    const tokenHash1b = await hashSessionToken('staff-1b-reuse-secret-token-111111111111');
    const logout1b = await db.query<{
      res: {
        success: boolean;
        idempotent: boolean;
        logged_out: boolean;
        billing_stopped: boolean;
        staff_session_id: string;
        terminal_id: string;
      };
    }>(`SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Staff logout', NULL) AS res`, [
      tokenHash1b,
    ]);
    expect(logout1b.rows[0].res).toMatchObject({
      success: true,
      idempotent: false,
      logged_out: true,
      billing_stopped: false,
      terminal_id: TERMINAL_1_ID,
    });

    await setSession('postgres');
    const events1b = await db.query<{ event_type: string; metadata: Record<string, unknown> }>(
      `SELECT event_type, metadata FROM public.staff_activity_events WHERE staff_session_id = $1 ORDER BY created_at ASC`,
      [logout1b.rows[0].res.staff_session_id]
    );
    expect(events1b.rows.map((r) => r.event_type)).toEqual(['STAFF_LOGIN', 'STAFF_LOGOUT']);
    expect(events1b.rows[1].metadata).toMatchObject({ billing_session_stopped: false });
  });

  it('3. Staff can log in again after logout and start a brand-new billing session (midnight IST never stops it)', async () => {
    const rawToken2 = 'staff-relogin-raw-secret-token-2222222222222222';
    const tokenHash2 = await hashSessionToken(rawToken2);
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();

    await setSession('service_role');
    await db.query(
      `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`,
      [pinStaff1Id, STORE_1_ID, tokenHash2, expiresAt]
    );

    const act2 = await db.query<{
      res: { created: boolean; reused: boolean; session_id: string };
    }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [tokenHash2]);
    expect(act2.rows[0].res.created).toBe(true);
    expect(act2.rows[0].res.reused).toBe(false);

    // Midnight IST business-date rollover leaves billing ACTIVE
    await setSession('postgres');
    const dateCheck = await db.query<{ before_mid: string; after_mid: string }>(
      `SELECT
         public.resolve_business_date($1, '2026-12-04T23:59:59+05:30'::timestamptz)::text AS before_mid,
         public.resolve_business_date($1, '2026-12-05T00:00:01+05:30'::timestamptz)::text AS after_mid`,
      [STORE_1_ID]
    );
    expect(dateCheck.rows[0].before_mid).toBe('2026-12-04');
    expect(dateCheck.rows[0].after_mid).toBe('2026-12-05');

    const stillActive = await db.query<{ status: string }>(
      `SELECT status FROM public.billing_sessions WHERE id = $1`,
      [act2.rows[0].res.session_id]
    );
    expect(stillActive.rows[0].status).toBe('ACTIVE');

    // Cross-store staff logout cannot stop Store 1's active session
    const s2TokenHash = await hashSessionToken('store2-staff-secret-token-3333333333333333');
    await setSession('service_role');
    await db.query(
      `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`,
      [pinStaffStore2Id, STORE_2_ID, s2TokenHash, expiresAt]
    );
    const s2Logout = await db.query<{ res: { billing_stopped: boolean } }>(
      `SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Cross-store attempt', $2) AS res`,
      [s2TokenHash, TERMINAL_1_ID]
    );
    expect(s2Logout.rows[0].res.billing_stopped).toBe(false);

    // Store with no terminals & invalid terminal IDs: activation fails safely and checkout remains blocked
    const noTermTokenHash = await hashSessionToken('no-terminal-store-secret-token-4444444444');
    await setSession('service_role');
    await db.query(
      `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`,
      [pinStaffNoTermId, STORE_NO_TERM_ID, noTermTokenHash, expiresAt]
    );
    await expect(
      db.query(`SELECT public.ensure_active_billing_session_as_staff($1, NULL)`, [noTermTokenHash])
    ).rejects.toThrow(/no terminal registered/i);

    await expect(
      db.query(
        `SELECT public.prepare_live_checkout_as_staff($1, $2, NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, NULL, 120)`,
        [
          noTermTokenHash,
          'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb002',
          JSON.stringify([{ menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice }]),
          JSON.stringify([{ method: 'cash', amount_paise: expectedTotal }]),
          menuItemPrice,
          expectedTotal,
          pinStaffNoTermId,
        ]
      )
    ).rejects.toThrow(/no terminal registered|billing session inactive/i);

    // Logout on store with no terminal revokes session cleanly with billing_stopped = false
    const noTermLogout = await db.query<{
      res: { success: boolean; logged_out: boolean; billing_stopped: boolean; terminal_id: string | null };
    }>(`SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Staff logout', NULL) AS res`, [
      noTermTokenHash,
    ]);
    expect(noTermLogout.rows[0].res).toMatchObject({
      success: true,
      logged_out: true,
      billing_stopped: false,
      terminal_id: null,
    });

    // Invalid (non-existent) terminal UUID on activation rejects; on logout does not stop Store 1 billing
    await setSession('service_role');
    await expect(
      db.query(
        `SELECT public.ensure_active_billing_session_as_staff($1, '99999999-9999-4999-8999-999999999999')`,
        [tokenHash2]
      )
    ).rejects.toThrow(/does not exist/i);

    const s2TokenHash2 = await hashSessionToken('store2-staff-secret-token-invalid-term-55555');
    await db.query(
      `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`,
      [pinStaffStore2Id, STORE_2_ID, s2TokenHash2, expiresAt]
    );
    const invalidTermLogout = await db.query<{
      res: { logged_out: boolean; billing_stopped: boolean; terminal_id: string | null };
    }>(
      `SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Invalid terminal test', '99999999-9999-4999-8999-999999999999') AS res`,
      [s2TokenHash2]
    );
    expect(invalidTermLogout.rows[0].res).toMatchObject({
      logged_out: true,
      billing_stopped: false,
      terminal_id: null,
    });

    await setSession('postgres');
    const store1StillActive = await db.query<{ status: string }>(
      `SELECT status FROM public.billing_sessions WHERE id = $1`,
      [act2.rows[0].res.session_id]
    );
    expect(store1StillActive.rows[0].status).toBe('ACTIVE');
  });

  it('4. Owner Daily Closure still works atomically, and Owner login/RBAC/audit immutability remain intact', async () => {
    // Owner 1 opens and closes the business day (atomically stops Store 1 active billing session)
    await setSession('authenticated', OWNER_1_ID);
    const openDay = await db.query<{ res: { business_day_id: string } }>(
      `SELECT public.open_business_day($1, NULL, 50000, 'Daily open') AS res`,
      [STORE_1_ID]
    );
    const dayId = openDay.rows[0].res.business_day_id;

    const closeDay = await db.query<{
      res: { success: boolean; status: string; stopped_billing_session_count: number };
    }>(
      `SELECT public.close_business_day_and_stop_billing($1, 'End of day', true, 'Authorized business closing') AS res`,
      [dayId]
    );
    expect(closeDay.rows[0].res.success).toBe(true);
    expect(closeDay.rows[0].res.status).toBe('CLOSED');
    expect(closeDay.rows[0].res.stopped_billing_session_count).toBe(1);

    // Owner login starts a fresh active session as before
    const ownerAct = await db.query<{ res: { created: boolean; session_id: string } }>(
      `SELECT public.ensure_active_billing_session($1, NULL, NULL) AS res`,
      [STORE_1_ID]
    );
    expect(ownerAct.rows[0].res.created).toBe(true);

    // RLS on staff_activity_events: Owner 1 reads Store 1 rows; Owner 2 reads 0 Store 1 rows; Staff reads 0; no direct writes
    const owner1Reads = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.staff_activity_events WHERE store_id = $1`,
      [STORE_1_ID]
    );
    expect(Number(owner1Reads.rows[0].cnt)).toBeGreaterThanOrEqual(4);

    await setSession('authenticated', OWNER_2_ID);
    const owner2ReadsStore1 = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.staff_activity_events WHERE store_id = $1`,
      [STORE_1_ID]
    );
    expect(Number(owner2ReadsStore1.rows[0].cnt)).toBe(0);

    await setSession('authenticated', INACTIVE_OWNER_ID);
    const inactiveOwnerReads = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.staff_activity_events`
    );
    expect(Number(inactiveOwnerReads.rows[0].cnt)).toBe(0);

    await setSession('authenticated', SUPABASE_STAFF_1_ID);
    const staffReads = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.staff_activity_events`
    );
    expect(Number(staffReads.rows[0].cnt)).toBe(0);

    await expect(
      db.query(`SELECT public.logout_staff_session('abc', 'USER_LOGOUT', 'Nope', NULL)`)
    ).rejects.toThrow(/permission denied/i);

    await expect(
      db.query(`SELECT public.create_staff_auth_session($1, $2, 'hash', NOW(), NULL, NULL)`, [
        pinStaff1Id,
        STORE_1_ID,
      ])
    ).rejects.toThrow(/permission denied/i);

    // Immutability triggers block UPDATE, DELETE, and TRUNCATE on staff_activity_events
    await setSession('postgres');
    const anyEvent = await db.query<{ id: string }>(
      `SELECT id FROM public.staff_activity_events LIMIT 1`
    );
    await expect(
      db.query(`UPDATE public.staff_activity_events SET reason = 'tampered' WHERE id = $1`, [
        anyEvent.rows[0].id,
      ])
    ).rejects.toThrow(/strictly immutable/i);

    await expect(
      db.query(`DELETE FROM public.staff_activity_events WHERE id = $1`, [anyEvent.rows[0].id])
    ).rejects.toThrow(/strictly immutable/i);

    await expect(
      db.query(`TRUNCATE public.staff_activity_events`)
    ).rejects.toThrow(/strictly immutable/i);
  });

  it('5. Migrations 20 & 21 are idempotent, reverse Rollbacks 21 -> 20 run cleanly without data loss, and re-apply succeeds', async () => {
    await setSession('postgres');
    const beforeCounts = await db.query<{
      sessions: string;
      billing_events: string;
      activity_events: string;
      orders: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::TEXT FROM public.billing_sessions) AS sessions,
         (SELECT COUNT(*)::TEXT FROM public.billing_session_events) AS billing_events,
         (SELECT COUNT(*)::TEXT FROM public.staff_activity_events) AS activity_events,
         (SELECT COUNT(*)::TEXT FROM public.orders) AS orders`
    );

    // Idempotent re-apply of M20 and M21
    await db.exec(loadMigration('20261204000020_staff_login_logout_billing_lifecycle.sql'));
    await db.exec(loadMigration('20261205000021_staff_billing_lifecycle_security_and_hardening.sql'));

    // Reverse rollback: 21 -> 20 (each idempotent)
    await db.exec(loadRollback('20261205000021_staff_billing_lifecycle_security_and_hardening_rollback.sql'));
    await db.exec(loadRollback('20261205000021_staff_billing_lifecycle_security_and_hardening_rollback.sql'));
    await db.exec(loadRollback('20261204000020_staff_login_logout_billing_lifecycle_rollback.sql'));
    await db.exec(loadRollback('20261204000020_staff_login_logout_billing_lifecycle_rollback.sql'));

    const droppedFns = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('logout_staff_session', 'create_staff_auth_session')`
    );
    expect(Number(droppedFns.rows[0].cnt)).toBe(0);

    // Re-apply M20 -> M21 cleanly
    await db.exec(loadMigration('20261204000020_staff_login_logout_billing_lifecycle.sql'));
    await db.exec(loadMigration('20261205000021_staff_billing_lifecycle_security_and_hardening.sql'));

    const afterCounts = await db.query<{
      sessions: string;
      billing_events: string;
      activity_events: string;
      orders: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::TEXT FROM public.billing_sessions) AS sessions,
         (SELECT COUNT(*)::TEXT FROM public.billing_session_events) AS billing_events,
         (SELECT COUNT(*)::TEXT FROM public.staff_activity_events) AS activity_events,
         (SELECT COUNT(*)::TEXT FROM public.orders) AS orders`
    );
    expect(afterCounts.rows[0]).toEqual(beforeCounts.rows[0]);
  });
});
