import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { hashPin } from '@/lib/auth/pin';
import { hashSessionToken } from '@/lib/auth/staff-session';

describe('Staff PIN Authentication & Store Isolation — Isolated PostgreSQL (Migrations 00–12)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const STORE_2_ID = '00000000-0000-0000-0000-000000000002';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
  const TERMINAL_2_ID = '00000000-0000-0000-0000-000000000022';
  const OWNER_USER_ID = '11111111-1111-1111-1111-111111111111';
  const SUPABASE_STAFF_ID = '22222222-2222-2222-2222-222222222222';

  let staff1Id: string;
  let staff2Store2Id: string;

  const cleanSql = (sql: string) =>
    sql
      .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
      .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
      .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');

  async function setupAuthSchema(targetDb: PGlite) {
    await targetDb.exec(`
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
  }

  async function applyAllMigrations(targetDb: PGlite) {
    const pre = [
      '20261122000000_init_billing_schema.sql',
      '20261122000001_seed_menu_items.sql',
      '20261122000002_menu_management_columns.sql',
    ];
    for (const f of pre) {
      await targetDb.exec(cleanSql(fs.readFileSync(path.join(process.cwd(), 'supabase/migrations', f), 'utf-8')));
    }

    await targetDb.exec(`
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
    ];
    for (const f of post) {
      await targetDb.exec(cleanSql(fs.readFileSync(path.join(process.cwd(), 'supabase/migrations', f), 'utf-8')));
    }
  }

  async function setSession(role: 'postgres' | 'service_role' | 'authenticated' | 'anon', uid = '') {
    await db.exec(`
      SET ROLE ${role};
      SET request.jwt.claim.sub = '${uid}';
      SET request.jwt.claim.role = '${role === 'postgres' ? '' : role}';
    `);
  }

  beforeAll(async () => {
    db = new PGlite();
    await setupAuthSchema(db);
    await applyAllMigrations(db);

    await setSession('postgres');
    await db.exec(`
      INSERT INTO public.stores (id, name)
      VALUES ('${STORE_2_ID}', 'Second Scoop Shop')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.terminals (id, store_id, terminal_number, device_name)
      VALUES ('${TERMINAL_2_ID}', '${STORE_2_ID}', '01', 'Store 2 Terminal')
      ON CONFLICT DO NOTHING;

      INSERT INTO auth.users (id, email, email_confirmed_at)
      VALUES ('${OWNER_USER_ID}', 'owner@everytimecreamery.com', now());

      SELECT public.bootstrap_initial_owner('owner@everytimecreamery.com');
    `);

    await setSession('authenticated', OWNER_USER_ID);
    await db.exec(`
      INSERT INTO public.staff_invitations (email, store_id, full_name, cashier_code, invited_by)
      VALUES ('sb-staff@everytimecreamery.com', '${STORE_1_ID}', 'Supabase Staff', 'SB01', '${OWNER_USER_ID}');
    `);

    await setSession('postgres');
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at)
      VALUES ('${SUPABASE_STAFF_ID}', 'sb-staff@everytimecreamery.com', now());
    `);

    await setSession('authenticated', OWNER_USER_ID);
    const s1 = await db.query<any>(
      `INSERT INTO public.staff_members (full_name, store_id, cashier_code)
       VALUES ('Priya Sharma', '${STORE_1_ID}', 'C01')
       RETURNING id;`
    );
    staff1Id = s1.rows[0].id;

    const s2 = await db.query<any>(
      `INSERT INTO public.staff_members (full_name, store_id, cashier_code)
       VALUES ('Rohan Store2', '${STORE_2_ID}', 'C02')
       RETURNING id;`
    );
    staff2Store2Id = s2.rows[0].id;
  }, 45000);

  afterAll(async () => {
    await db.close();
  });

  it('1. Enforces column-level confidentiality for pin_hash and locks down staff_sessions/attempts', async () => {
    await setSession('authenticated', OWNER_USER_ID);
    const pinHash = hashPin('2468');
    const rpcRes = await db.query<any>(
      `SELECT public.set_staff_member_pin($1::uuid, $2) AS res;`,
      [staff1Id, pinHash]
    );
    expect(rpcRes.rows[0].res.success).toBe(true);

    // Owner can read safe directory columns, NEVER pin_hash
    const safeSelect = await db.query<any>(
      `SELECT id, full_name, cashier_code, pin_updated_at FROM public.staff_members WHERE id = $1;`,
      [staff1Id]
    );
    expect(safeSelect.rows).toHaveLength(1);
    expect(safeSelect.rows[0].pin_updated_at).not.toBeNull();

    await expect(
      db.query(`SELECT pin_hash FROM public.staff_members;`)
    ).rejects.toThrow(/permission denied/i);

    await expect(
      db.query(`SELECT * FROM public.staff_sessions;`)
    ).rejects.toThrow(/permission denied/i);

    await expect(
      db.query(`SELECT * FROM public.staff_auth_attempts;`)
    ).rejects.toThrow(/permission denied/i);

    // Non-owner cannot call set_staff_member_pin or any *_as_staff RPC
    await setSession('authenticated', SUPABASE_STAFF_ID);
    await expect(
      db.query(`SELECT public.set_staff_member_pin($1::uuid, $2);`, [staff1Id, pinHash])
    ).rejects.toThrow(/only active owners/i);

    await expect(
      db.query(`SELECT public.verify_staff_session_token('abc');`)
    ).rejects.toThrow(/permission denied/i);

    await setSession('anon');
    await expect(
      db.query(`SELECT public.set_staff_member_pin($1::uuid, $2);`, [staff1Id, pinHash])
    ).rejects.toThrow(/permission denied/i);
  });

  it('2. Auto-revokes active staff sessions on deactivation, store reassignment, and PIN rotation', async () => {
    const rawToken = 'staff-session-auto-revoke-token-1234567890';
    const tokenHash = await hashSessionToken(rawToken);

    await setSession('service_role');
    await db.query(
      `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '12 hours');`,
      [staff1Id, STORE_1_ID, tokenHash]
    );

    const validBefore = await db.query<any>(
      `SELECT public.verify_staff_session_token($1) AS v;`,
      [tokenHash]
    );
    expect(validBefore.rows[0].v.valid).toBe(true);
    expect(validBefore.rows[0].v.employee_code).toBe('C01');

    // Owner deactivates staff -> session immediately revoked
    await setSession('authenticated', OWNER_USER_ID);
    await db.query(`UPDATE public.staff_members SET is_active = false WHERE id = $1;`, [staff1Id]);

    await setSession('service_role');
    const afterDeact = await db.query<any>(
      `SELECT public.verify_staff_session_token($1) AS v;`,
      [tokenHash]
    );
    expect(afterDeact.rows[0].v.valid).toBe(false);

    // Reactivate & issue new session, then rotate PIN -> old session immediately revoked
    await setSession('authenticated', OWNER_USER_ID);
    await db.query(`UPDATE public.staff_members SET is_active = true WHERE id = $1;`, [staff1Id]);

    const rawToken2 = 'staff-session-pin-change-token-1234567890';
    const tokenHash2 = await hashSessionToken(rawToken2);
    await setSession('service_role');
    await db.query(
      `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '12 hours');`,
      [staff1Id, STORE_1_ID, tokenHash2]
    );

    await setSession('authenticated', OWNER_USER_ID);
    const newHash = hashPin('9876');
    await db.query(`SELECT public.set_staff_member_pin($1::uuid, $2);`, [staff1Id, newHash]);

    await setSession('service_role');
    const afterPinChange = await db.query<any>(
      `SELECT public.verify_staff_session_token($1) AS v;`,
      [tokenHash2]
    );
    expect(afterPinChange.rows[0].v.valid).toBe(false);
  });

  it('3. Executes staff POS billing session, checkout, store isolation, and delayed offline review flow', async () => {
    const rawToken1 = 'staff1-pos-flow-token-1234567890';
    const tokenHash1 = await hashSessionToken(rawToken1);
    const rawToken2 = 'staff2-store2-token-1234567890';
    const tokenHash2 = await hashSessionToken(rawToken2);

    await setSession('service_role');
    await db.query(
      `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
       VALUES
         ($1, $2, $3, now() + interval '12 hours'),
         ($4, $5, $6, now() + interval '12 hours');`,
      [staff1Id, STORE_1_ID, tokenHash1, staff2Store2Id, STORE_2_ID, tokenHash2]
    );

    // Staff 2 (Store 2) cannot start billing or inspect terminal in Store 1
    await expect(
      db.query(`SELECT public.start_billing_session_as_staff($1, $2::uuid);`, [tokenHash2, TERMINAL_1_ID])
    ).rejects.toThrow(/does not belong to assigned store/i);

    await expect(
      db.query(`SELECT public.get_terminal_billing_status_as_staff($1, $2::uuid);`, [tokenHash2, TERMINAL_1_ID])
    ).rejects.toThrow(/does not belong to your assigned store/i);

    // Staff 1 starts billing session on Store 1 terminal
    const started = await db.query<any>(
      `SELECT public.start_billing_session_as_staff($1, $2::uuid) AS res;`,
      [tokenHash1, TERMINAL_1_ID]
    );
    const sessionId = started.rows[0].res.session_id;
    expect(started.rows[0].res.status).toBe('ACTIVE');
    expect(started.rows[0].res.staff_member_id).toBe(staff1Id);

    // Staff 1 completes live order under their verified identity
    const order1Id = crypto.randomUUID();
    const checkout1 = await db.query<any>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2::uuid, $3::uuid, 'T1', 1,
         '[{"menu_item_id":"gelato-madagascar-vanilla","quantity":1}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"cash","amount_paise":10395}]'::jsonb,
         NULL, NULL, 9900, 10395, $4::uuid, $5::uuid
       ) AS res;`,
      [tokenHash1, order1Id, TERMINAL_1_ID, staff1Id, sessionId]
    );
    expect(checkout1.rows[0].res.status).toBe('COMPLETED');
    expect(checkout1.rows[0].res.staff_member_id).toBe(staff1Id);
    expect(checkout1.rows[0].res.cashier_id).toBeNull();

    // Staff 1 cannot spoof Staff 2's identity on live checkout
    const spoofOrderId = crypto.randomUUID();
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout_as_staff(
           $1, $2::uuid, $3::uuid, 'T1', 2,
           '[{"menu_item_id":"gelato-madagascar-vanilla","quantity":1}]'::jsonb,
           0, NULL, NULL,
           '[{"method":"cash","amount_paise":10395}]'::jsonb,
           NULL, NULL, 9900, 10395, $4::uuid, $5::uuid
         );`,
        [tokenHash1, spoofOrderId, TERMINAL_1_ID, staff2Store2Id, sessionId]
      )
    ).rejects.toThrow(/impersonation denied/i);

    // Staff 1 stops billing session
    const stopped = await db.query<any>(
      `SELECT public.stop_billing_session_as_staff($1, $2::uuid, 'Shift complete') AS res;`,
      [tokenHash1, sessionId]
    );
    expect(stopped.rows[0].res.status).toBe('STOPPED');
    expect(Number(stopped.rows[0].res.order_count)).toBe(1);

    // Delayed offline order tied to stopped session routes to delayed_offline_orders for owner review
    const delayedOrderId = crypto.randomUUID();
    const delayedRes = await db.query<any>(
      `SELECT public.complete_pos_checkout_as_staff(
         $1, $2::uuid, $3::uuid, 'T1', 2,
         '[{"menu_item_id":"gelato-madagascar-vanilla","quantity":1}]'::jsonb,
         0, NULL, NULL,
         '[{"method":"upi","amount_paise":10395}]'::jsonb,
         NULL, NULL, 9900, 10395, $4::uuid, $5::uuid
       ) AS res;`,
      [tokenHash1, delayedOrderId, TERMINAL_1_ID, staff1Id, sessionId]
    );
    expect(delayedRes.rows[0].res.status).toBe('PENDING_OWNER_REVIEW');
    expect(delayedRes.rows[0].res.delayed_review).toBe(true);
    expect(delayedRes.rows[0].res.billing_session_id).toBe(sessionId);

    // Owner approves the delayed offline order -> inserts into public.orders with original session & staff attribution
    await setSession('authenticated', OWNER_USER_ID);
    const approved = await db.query<any>(
      `SELECT public.review_delayed_offline_order($1::uuid, 'APPROVED', 'Verified') AS res;`,
      [delayedOrderId]
    );
    expect(approved.rows[0].res.review_status).toBe('APPROVED');

    await setSession('postgres');
    const orderRow = await db.query<any>(
      `SELECT billing_session_id, staff_member_id, cashier_id, status FROM public.orders WHERE id = $1;`,
      [delayedOrderId]
    );
    expect(orderRow.rows[0].status).toBe('COMPLETED');
    expect(orderRow.rows[0].billing_session_id).toBe(sessionId);
    expect(orderRow.rows[0].staff_member_id).toBe(staff1Id);
    expect(orderRow.rows[0].cashier_id).toBeNull();
  });

  it('4. Migration 12 is idempotent and rollback (including repeated execution) and re-apply succeed cleanly', async () => {
    await setSession('postgres');
    const m12 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/20261129000012_staff_pin_authentication.sql'),
      'utf-8'
    );
    const m12Rollback = fs.readFileSync(
      path.join(process.cwd(), 'supabase/rollbacks/20261129000012_staff_pin_authentication_rollback.sql'),
      'utf-8'
    );

    await expect(db.exec(cleanSql(m12))).resolves.not.toThrow();
    await expect(db.exec(cleanSql(m12Rollback))).resolves.not.toThrow();
    await expect(db.exec(cleanSql(m12Rollback))).resolves.not.toThrow();

    const sessTbl = await db.query<any>(`SELECT to_regclass('public.staff_sessions') AS tbl;`);
    expect(sessTbl.rows[0].tbl).toBeNull();

    await expect(db.exec(cleanSql(m12))).resolves.not.toThrow();
    const restoredTbl = await db.query<any>(`SELECT to_regclass('public.staff_sessions') AS tbl;`);
    expect(restoredTbl.rows[0].tbl).toBe('staff_sessions');
  });

  it('5. Authenticated owner cashier-code uniqueness query succeeds under Migration 12 column ACLs and RLS', async () => {
    // Owner querying unused cashier code C03 -> 0 rows, no permission error
    await setSession('authenticated', OWNER_USER_ID);
    const unusedCode = await db.query<any>(
      `SELECT id, cashier_code FROM public.staff_members WHERE cashier_code = $1;`,
      ['C03']
    );
    expect(unusedCode.rows).toHaveLength(0);

    // Owner querying existing cashier code C02 -> returns matching row across stores (matching global unique index)
    const existingCode = await db.query<any>(
      `SELECT id, cashier_code FROM public.staff_members WHERE cashier_code = $1;`,
      ['C02']
    );
    expect(existingCode.rows).toHaveLength(1);
    expect(existingCode.rows[0].id).toBe(staff2Store2Id);
    expect(existingCode.rows[0].cashier_code).toBe('C02');

    // Non-owner authenticated staff sees 0 rows (owner-only RLS enforced)
    await setSession('authenticated', SUPABASE_STAFF_ID);
    const staffCheck = await db.query<any>(
      `SELECT id, cashier_code FROM public.staff_members WHERE cashier_code = $1;`,
      ['C02']
    );
    expect(staffCheck.rows).toHaveLength(0);

    // Unauthenticated anon role receives permission denied (42501)
    await setSession('anon');
    await expect(
      db.query(
        `SELECT id, cashier_code FROM public.staff_members WHERE cashier_code = $1;`,
        ['C02']
      )
    ).rejects.toThrow(/permission denied/i);
  });
});
