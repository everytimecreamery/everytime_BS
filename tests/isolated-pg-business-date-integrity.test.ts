import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { hashSessionToken } from '@/lib/auth/staff-session';

describe('Task 1 — Authoritative Checkout Business Date Integrity (Isolated PostgreSQL, Migrations 00–13)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
  const OWNER_USER_ID = '11111111-1111-1111-1111-111111111111';
  const SUPABASE_STAFF_ID = '22222222-2222-2222-2222-222222222222';

  let staffMemberId: string;
  let staffTokenHash: string;

  const cleanSql = (sql: string) =>
    sql
      .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
      .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
      .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');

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
      await db.exec(
        cleanSql(fs.readFileSync(path.join(process.cwd(), 'supabase/migrations', f), 'utf-8'))
      );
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
    ];
    for (const f of post) {
      await db.exec(
        cleanSql(fs.readFileSync(path.join(process.cwd(), 'supabase/migrations', f), 'utf-8'))
      );
    }

    await setSession('postgres');
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at)
      VALUES ('${OWNER_USER_ID}', 'owner@everytimecreamery.com', now());

      SELECT public.bootstrap_initial_owner('owner@everytimecreamery.com');
    `);

    await setSession('authenticated', OWNER_USER_ID);
    await db.exec(`
      INSERT INTO public.staff_invitations (email, store_id, full_name, cashier_code, invited_by)
      VALUES ('staff1@everytimecreamery.com', '${STORE_1_ID}', 'Counter Staff', 'ST01', '${OWNER_USER_ID}');
    `);

    await setSession('postgres');
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at)
      VALUES ('${SUPABASE_STAFF_ID}', 'staff1@everytimecreamery.com', now());
    `);

    await setSession('authenticated', OWNER_USER_ID);
    const staffRow = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (full_name, store_id, cashier_code)
       VALUES ('Ananya Verma', '${STORE_1_ID}', 'EMP01')
       RETURNING id;`
    );
    staffMemberId = staffRow.rows[0].id;

    staffTokenHash = await hashSessionToken('pin-staff-business-date-test-token-123456');
    await setSession('service_role');
    await db.query(
      `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '12 hours');`,
      [staffMemberId, STORE_1_ID, staffTokenHash]
    );
  }, 45000);

  afterAll(async () => {
    await db.close();
  });

  it('1. resolve_business_date() enforces Asia/Kolkata 4 AM cutoff at 1:30 AM IST and 4:30 AM IST', async () => {
    await setSession('authenticated', SUPABASE_STAFF_ID);

    const at0130 = await db.query<{ bd: string }>(
      `SELECT public.resolve_business_date($1::uuid, '2026-11-30T01:30:00+05:30'::timestamptz)::text AS bd;`,
      [STORE_1_ID]
    );
    expect(at0130.rows[0].bd).toBe('2026-11-29');

    const at0359 = await db.query<{ bd: string }>(
      `SELECT public.resolve_business_date($1::uuid, '2026-11-30T03:59:59+05:30'::timestamptz)::text AS bd;`,
      [STORE_1_ID]
    );
    expect(at0359.rows[0].bd).toBe('2026-11-29');

    const at0400 = await db.query<{ bd: string }>(
      `SELECT public.resolve_business_date($1::uuid, '2026-11-30T04:00:00+05:30'::timestamptz)::text AS bd;`,
      [STORE_1_ID]
    );
    expect(at0400.rows[0].bd).toBe('2026-11-30');

    const at0430 = await db.query<{ bd: string }>(
      `SELECT public.resolve_business_date($1::uuid, '2026-11-30T04:30:00+05:30'::timestamptz)::text AS bd;`,
      [STORE_1_ID]
    );
    expect(at0430.rows[0].bd).toBe('2026-11-30');
  });

  it('2. complete_pos_checkout ignores stale p_business_date and resolves 1:30 AM IST & 4:30 AM IST authoritatively', async () => {
    await setSession('authenticated', SUPABASE_STAFF_ID);
    const startRes = await db.query<{ res: any }>(
      `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid) AS res;`,
      [STORE_1_ID, TERMINAL_1_ID, staffMemberId]
    );
    const sessionId = startRes.rows[0].res.session_id;

    // 1:30 AM IST on Nov 30 (stale client sends wrong p_business_date = 2026-11-30 or 2026-11-25)
    // Authoritative result MUST be 2026-11-29
    const order0130 = crypto.randomUUID();
    const res0130 = await db.query<{ res: any }>(
      `SELECT public.complete_pos_checkout(
         $1::uuid, $2::uuid, 'T1', 1,
         '[{"menu_item_id":"gelato-madagascar-vanilla","quantity":1,"expected_unit_price_paise":9900}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"cash","amount_paise":10395}]'::jsonb,
         '2026-11-30T01:30:00+05:30'::timestamptz,
         '2026-11-30'::date,
         $3::uuid, 9900, 10395, $4::uuid, $5::uuid
       ) AS res;`,
      [order0130, TERMINAL_1_ID, SUPABASE_STAFF_ID, staffMemberId, sessionId]
    );

    expect(res0130.rows[0].res.status).toBe('COMPLETED');
    expect(res0130.rows[0].res.business_date).toBe('2026-11-29');

    const row0130 = await db.query<{ business_date: string }>(
      `SELECT business_date::text AS business_date FROM public.orders WHERE id = $1::uuid;`,
      [order0130]
    );
    expect(formatDateValue(row0130.rows[0].business_date)).toBe('2026-11-29');

    // 4:30 AM IST on Nov 30 (overnight draft client sends stale p_business_date = 2026-11-29)
    // Authoritative result MUST be 2026-11-30
    const order0430 = crypto.randomUUID();
    const res0430 = await db.query<{ res: any }>(
      `SELECT public.complete_pos_checkout(
         $1::uuid, $2::uuid, 'T1', 1,
         '[{"menu_item_id":"sundae-hot-choc-fudge","quantity":1,"expected_unit_price_paise":14900}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"upi","amount_paise":15645}]'::jsonb,
         '2026-11-30T04:30:00+05:30'::timestamptz,
         '2026-11-29'::date,
         $3::uuid, 14900, 15645, $4::uuid, $5::uuid
       ) AS res;`,
      [order0430, TERMINAL_1_ID, SUPABASE_STAFF_ID, staffMemberId, sessionId]
    );

    expect(res0430.rows[0].res.status).toBe('COMPLETED');
    expect(res0430.rows[0].res.business_date).toBe('2026-11-30');

    const row0430 = await db.query<{ business_date: string }>(
      `SELECT business_date::text AS business_date FROM public.orders WHERE id = $1::uuid;`,
      [order0430]
    );
    expect(formatDateValue(row0430.rows[0].business_date)).toBe('2026-11-30');

    // Idempotent retry also returns authoritative business_date
    const retry0430 = await db.query<{ res: any }>(
      `SELECT public.complete_pos_checkout(
         $1::uuid, $2::uuid, 'T1', 1,
         '[{"menu_item_id":"sundae-hot-choc-fudge","quantity":1,"expected_unit_price_paise":14900}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"upi","amount_paise":15645}]'::jsonb,
         '2026-11-30T04:30:00+05:30'::timestamptz,
         '2026-11-25'::date,
         $3::uuid, 14900, 15645, $4::uuid, $5::uuid
       ) AS res;`,
      [order0430, TERMINAL_1_ID, SUPABASE_STAFF_ID, staffMemberId, sessionId]
    );
    expect(retry0430.rows[0].res.idempotent).toBe(true);
    expect(retry0430.rows[0].res.business_date).toBe('2026-11-30');

    // Stop session to test delayed offline order path
    await db.query(`SELECT public.stop_billing_session($1::uuid, 'Shift end');`, [sessionId]);

    const delayedOrderId = crypto.randomUUID();
    const delayedRes = await db.query<{ res: any }>(
      `SELECT public.complete_pos_checkout(
         $1::uuid, $2::uuid, 'T1', 5,
         '[{"menu_item_id":"gelato-madagascar-vanilla","quantity":1,"expected_unit_price_paise":9900}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"card","amount_paise":10395}]'::jsonb,
         '2026-11-30T01:30:00+05:30'::timestamptz,
         '2026-11-30'::date,
         $3::uuid, 9900, 10395, $4::uuid, $5::uuid
       ) AS res;`,
      [delayedOrderId, TERMINAL_1_ID, SUPABASE_STAFF_ID, staffMemberId, sessionId]
    );
    expect(delayedRes.rows[0].res.status).toBe('PENDING_OWNER_REVIEW');
    expect(delayedRes.rows[0].res.business_date).toBe('2026-11-29');

    const delayedRow = await db.query<{ business_date: string }>(
      `SELECT business_date::text AS business_date FROM public.delayed_offline_orders WHERE id = $1::uuid;`,
      [delayedOrderId]
    );
    expect(formatDateValue(delayedRow.rows[0].business_date)).toBe('2026-11-29');
  });

  it('3. complete_pos_checkout_as_staff ignores stale p_business_date and resolves 1:30 AM IST & 4:30 AM IST authoritatively', async () => {
    await setSession('service_role');

    const startRes = await db.query<{ res: any }>(
      `SELECT public.start_billing_session_as_staff($1, $2::uuid) AS res;`,
      [staffTokenHash, TERMINAL_1_ID]
    );
    const sessionId = startRes.rows[0].res.session_id;

    // 1:30 AM IST on Nov 30 with tampered/stale p_business_date = 2026-11-30 -> MUST save 2026-11-29
    const staffOrder0130 = crypto.randomUUID();
    const res0130 = await db.query<{ res: any }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2::uuid, $3::uuid, 'T1', 10,
         '[{"menu_item_id":"gelato-madagascar-vanilla","quantity":1,"expected_unit_price_paise":9900}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"cash","amount_paise":10395}]'::jsonb,
         '2026-11-30T01:30:00+05:30'::timestamptz,
         '2026-11-30'::date,
         9900, 10395, $4::uuid, $5::uuid
       ) AS res;`,
      [staffTokenHash, staffOrder0130, TERMINAL_1_ID, staffMemberId, sessionId]
    );
    expect(res0130.rows[0].res.status).toBe('COMPLETED');
    expect(res0130.rows[0].res.business_date).toBe('2026-11-29');

    const dbRow0130 = await db.query<{ business_date: string }>(
      `SELECT business_date::text AS business_date FROM public.orders WHERE id = $1::uuid;`,
      [staffOrder0130]
    );
    expect(formatDateValue(dbRow0130.rows[0].business_date)).toBe('2026-11-29');

    // 4:30 AM IST on Nov 30 with stale overnight p_business_date = 2026-11-29 -> MUST save 2026-11-30
    const staffOrder0430 = crypto.randomUUID();
    const res0430 = await db.query<{ res: any }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2::uuid, $3::uuid, 'T1', 11,
         '[{"menu_item_id":"sundae-hot-choc-fudge","quantity":1,"expected_unit_price_paise":14900}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"cash","amount_paise":15645}]'::jsonb,
         '2026-11-30T04:30:00+05:30'::timestamptz,
         '2026-11-29'::date,
         14900, 15645, $4::uuid, $5::uuid
       ) AS res;`,
      [staffTokenHash, staffOrder0430, TERMINAL_1_ID, staffMemberId, sessionId]
    );
    expect(res0430.rows[0].res.status).toBe('COMPLETED');
    expect(res0430.rows[0].res.business_date).toBe('2026-11-30');

    const dbRow0430 = await db.query<{ business_date: string }>(
      `SELECT business_date::text AS business_date FROM public.orders WHERE id = $1::uuid;`,
      [staffOrder0430]
    );
    expect(formatDateValue(dbRow0430.rows[0].business_date)).toBe('2026-11-30');

    // Idempotent retry returns authoritative business_date
    const retryStaff = await db.query<{ res: any }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2::uuid, $3::uuid, 'T1', 11,
         '[{"menu_item_id":"sundae-hot-choc-fudge","quantity":1,"expected_unit_price_paise":14900}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"cash","amount_paise":15645}]'::jsonb,
         '2026-11-30T04:30:00+05:30'::timestamptz,
         '2026-11-20'::date,
         14900, 15645, $4::uuid, $5::uuid
       ) AS res;`,
      [staffTokenHash, staffOrder0430, TERMINAL_1_ID, staffMemberId, sessionId]
    );
    expect(retryStaff.rows[0].res.idempotent).toBe(true);
    expect(retryStaff.rows[0].res.business_date).toBe('2026-11-30');

    // Stop session and test delayed offline order via staff PIN path
    await db.query(
      `SELECT public.stop_billing_session_as_staff($1, $2::uuid, 'Close shift');`,
      [staffTokenHash, sessionId]
    );

    const staffDelayedId = crypto.randomUUID();
    const staffDelayedRes = await db.query<{ res: any }>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2::uuid, $3::uuid, 'T1', 12,
         '[{"menu_item_id":"gelato-madagascar-vanilla","quantity":1,"expected_unit_price_paise":9900}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"upi","amount_paise":10395}]'::jsonb,
         '2026-11-30T04:30:00+05:30'::timestamptz,
         '2026-11-29'::date,
         9900, 10395, $4::uuid, $5::uuid
       ) AS res;`,
      [staffTokenHash, staffDelayedId, TERMINAL_1_ID, staffMemberId, sessionId]
    );
    expect(staffDelayedRes.rows[0].res.status).toBe('PENDING_OWNER_REVIEW');
    expect(staffDelayedRes.rows[0].res.business_date).toBe('2026-11-30');

    const staffDelayedRow = await db.query<{ business_date: string }>(
      `SELECT business_date::text AS business_date FROM public.delayed_offline_orders WHERE id = $1::uuid;`,
      [staffDelayedId]
    );
    expect(formatDateValue(staffDelayedRow.rows[0].business_date)).toBe('2026-11-30');
  });

  it('4. Migration 13 is idempotent and paired rollback executes cleanly', async () => {
    await setSession('postgres');
    const m13 = fs.readFileSync(
      path.join(
        process.cwd(),
        'supabase/migrations/20261130000013_checkout_authoritative_business_date.sql'
      ),
      'utf-8'
    );
    const m13Rollback = fs.readFileSync(
      path.join(
        process.cwd(),
        'supabase/rollbacks/20261130000013_checkout_authoritative_business_date_rollback.sql'
      ),
      'utf-8'
    );

    await expect(db.exec(cleanSql(m13))).resolves.not.toThrow();
    await expect(db.exec(cleanSql(m13Rollback))).resolves.not.toThrow();
  });
});
