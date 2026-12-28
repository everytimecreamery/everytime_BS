import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import {
  calculateDiscountPaise,
  calculateTaxPreviewPaise,
  calculateTaxSplitPaise,
  calculateFinalPayablePaise,
} from '@/lib/pos/calculations';

describe('Manual Billing Sessions & Checkout Integrity Hardening — Isolated PostgreSQL (Migrations 00–10)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const STORE_2_ID = '00000000-0000-0000-0000-000000000002';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
  const TERMINAL_2_ID = '00000000-0000-0000-0000-000000000022';

  const OWNER_USER_ID = '11111111-1111-1111-1111-111111111111';
  const STAFF_1_ID = '22222222-2222-2222-2222-222222222222';
  const STAFF_2_ID = '33333333-3333-3333-3333-333333333333';

  let staffMember1Id: string;
  let staffMember2Store1Id: string;
  let staffMemberStore2Id: string;
  let staffMemberInactiveId: string;

  const cleanSql = (sql: string) =>
    sql
      .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
      .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
      .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');

  async function asAnon() {
    await db.exec(`
      SET ROLE anon;
      SET request.jwt.claim.sub = '';
      SET request.jwt.claim.role = 'anon';
    `);
  }

  async function asStaff1() {
    await db.exec(`
      SET ROLE authenticated;
      SET request.jwt.claim.sub = '${STAFF_1_ID}';
      SET request.jwt.claim.role = 'authenticated';
    `);
  }

  async function asStaff2() {
    await db.exec(`
      SET ROLE authenticated;
      SET request.jwt.claim.sub = '${STAFF_2_ID}';
      SET request.jwt.claim.role = 'authenticated';
    `);
  }

  async function asOwner() {
    await db.exec(`
      SET ROLE authenticated;
      SET request.jwt.claim.sub = '${OWNER_USER_ID}';
      SET request.jwt.claim.role = 'authenticated';
    `);
  }

  async function asAdmin() {
    await db.exec(`
      SET ROLE postgres;
      SET request.jwt.claim.sub = '';
      SET request.jwt.claim.role = '';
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
        END IF;
      END $$;

      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (
        id UUID PRIMARY KEY,
        email TEXT UNIQUE,
        raw_user_meta_data JSONB DEFAULT '{}'::jsonb
      );

      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$ LANGUAGE sql STABLE;

      CREATE OR REPLACE FUNCTION auth.role() RETURNS text AS $$
        SELECT nullif(current_setting('request.jwt.claim.role', true), '')::text;
      $$ LANGUAGE sql STABLE;

      GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
      GRANT ALL ON auth.users TO anon, authenticated, service_role;
    `);

    for (const mig of [
      '20261122000000_init_billing_schema.sql',
      '20261122000001_seed_menu_items.sql',
      '20261122000002_menu_management_columns.sql',
    ]) {
      const file = path.join(process.cwd(), 'supabase', 'migrations', mig);
      const sql = fs.readFileSync(file, 'utf8');
      await db.exec(cleanSql(sql));
    }

    await db.exec(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
    `);

    for (const mig of [
      '20261122000003_rbac_security_policies.sql',
      '20261122000004_financial_audit_security.sql',
      '20261122000005_secure_pos_checkout.sql',
      '20261122000006_final_security_hardening.sql',
      '20261122000007_staff_onboarding_and_discount_bounds.sql',
      '20261128000008_staff_members_employee_records.sql',
      '20261128000009_manual_billing_sessions.sql',
      '20261128000010_checkout_integrity_hardening.sql',
    ]) {
      const file = path.join(process.cwd(), 'supabase', 'migrations', mig);
      const sql = fs.readFileSync(file, 'utf8');
      await db.exec(cleanSql(sql));
    }

    await asAdmin();
    await db.exec(`
      INSERT INTO auth.users (id, email)
      VALUES 
        ('${OWNER_USER_ID}', 'owner@everytimecreamery.com'),
        ('${STAFF_1_ID}', 'staff1@everytimecreamery.com'),
        ('${STAFF_2_ID}', 'staff2@everytimecreamery.com')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.stores (id, name, address, phone, currency)
      VALUES 
        ('${STORE_1_ID}', 'Everytime Creamery - Flagship', 'Bandra West, Mumbai', '+91 98200 12345', 'INR'),
        ('${STORE_2_ID}', 'Everytime Creamery - Juhu', 'Juhu, Mumbai', '+91 98200 67890', 'INR')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.terminals (id, store_id, terminal_number, device_name)
      VALUES 
        ('${TERMINAL_1_ID}', '${STORE_1_ID}', '01', 'Counter Terminal #01'),
        ('${TERMINAL_2_ID}', '${STORE_2_ID}', '01', 'Counter Terminal #01')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.profiles (id, store_id, role, full_name, cashier_code, is_active)
      VALUES 
        ('${OWNER_USER_ID}', '${STORE_1_ID}', 'owner', 'Owner Boss', 'OWNER-01', true),
        ('${STAFF_1_ID}', '${STORE_1_ID}', 'staff', 'Staff Alex', 'ALEX-01', true),
        ('${STAFF_2_ID}', '${STORE_2_ID}', 'staff', 'Staff Jordan', 'JORDAN-02', true)
      ON CONFLICT (id) DO UPDATE SET store_id = EXCLUDED.store_id, role = EXCLUDED.role, is_active = EXCLUDED.is_active;

      INSERT INTO public.staff_members (id, store_id, full_name, cashier_code, is_active)
      VALUES 
        ('44444444-4444-4444-4444-444444444441', '${STORE_1_ID}', 'Rohan Sharma', 'ROHAN-01', true),
        ('44444444-4444-4444-4444-444444444442', '${STORE_1_ID}', 'Pooja Verma', 'POOJA-02', false),
        ('44444444-4444-4444-4444-444444444443', '${STORE_1_ID}', 'Karan Mehta', 'KARAN-03', true),
        ('44444444-4444-4444-4444-444444444444', '${STORE_2_ID}', 'Sneha Joshi', 'SNEHA-04', true)
      ON CONFLICT DO NOTHING;
    `);

    staffMember1Id = '44444444-4444-4444-4444-444444444441';
    staffMemberInactiveId = '44444444-4444-4444-4444-444444444442';
    staffMember2Store1Id = '44444444-4444-4444-4444-444444444443';
    staffMemberStore2Id = '44444444-4444-4444-4444-444444444444';
  }, 35000);

  afterAll(async () => {
    if (db) {
      await db.close();
    }
  });

  it('1. Checkout is rejected when billing is STOPPED / no active session exists', async () => {
    await asStaff1();

    const orderId = 'a0000000-0000-0000-0000-000000000001';
    const payload = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        quantity: 1,
        expected_unit_price_paise: 9900,
      },
    ]);
    const payments = JSON.stringify([
      {
        method: 'cash',
        amount_paise: 10395,
      },
    ]);

    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', 1, $3::jsonb, 0, NULL, NULL, $4::jsonb, NULL, '2026-11-28'::date, $5::uuid, 9900, 10395
        )`,
        [orderId, TERMINAL_1_ID, payload, payments, STAFF_1_ID]
      )
    ).rejects.toThrow(/Billing session inactive.*Billing is currently STOPPED/i);
  });

  it('2. Staff can fetch terminal billing status and store active cashiers without PII exposure', async () => {
    await asStaff1();

    const statusRes = await db.query<{ get_terminal_billing_status: any }>(
      `SELECT public.get_terminal_billing_status($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const snap = statusRes.rows[0].get_terminal_billing_status;
    expect(snap.active).toBe(false);
    expect(snap.active_session).toBeNull();
    expect(snap.terminal.id).toBe(TERMINAL_1_ID);
    expect(snap.store.id).toBe(STORE_1_ID);
    expect(Array.isArray(snap.active_cashiers)).toBe(true);
    expect(snap.active_cashiers.length).toBe(2); // Rohan and Karan (Pooja is inactive, Sneha is Store 2)
    expect(snap.active_cashiers.map((c: any) => c.cashier_code).sort()).toEqual(['KARAN-03', 'ROHAN-01']);

    // Direct SELECT on staff_members table remains blocked for staff by RLS
    const directRead = await db.query(`SELECT * FROM public.staff_members`);
    expect(directRead.rows).toHaveLength(0);
  });

  it('3. Staff successfully starts a manual billing session with server timestamp and audit log', async () => {
    await asStaff1();

    const res = await db.query<{ start_billing_session: any }>(
      `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
      [STORE_1_ID, TERMINAL_1_ID, staffMember1Id]
    );

    const data = res.rows[0].start_billing_session;
    expect(data.success).toBe(true);
    expect(data.status).toBe('ACTIVE');
    expect(data.terminal_id).toBe(TERMINAL_1_ID);
    expect(data.staff_member_id).toBe(staffMember1Id);
    expect(data.staff_member_name).toBe('Rohan Sharma');
    expect(data.cashier_code).toBe('ROHAN-01');
    expect(data.started_at).toBeTruthy();

    // Verify audit log has SESSION_STARTED
    const events = await db.query<any>(
      `SELECT * FROM public.billing_session_events WHERE session_id = $1::uuid`,
      [data.session_id]
    );
    expect(events.rows.length).toBe(1);
    expect(events.rows[0].event_type).toBe('SESSION_STARTED');
    expect(events.rows[0].actor_id).toBe(STAFF_1_ID);
    expect(events.rows[0].staff_member_id).toBe(staffMember1Id);
  });

  it('4. Duplicate and concurrent start requests are rejected', async () => {
    await asStaff1();

    await expect(
      db.query(
        `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
        [STORE_1_ID, TERMINAL_1_ID, staffMember1Id]
      )
    ).rejects.toThrow(/Conflict.*Terminal already has an active billing session/i);

    // Two concurrent start requests on Store 2 Terminal 2: exactly one succeeds, the other rejects with Conflict
    await asStaff2();
    const results = await Promise.allSettled([
      db.query(`SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`, [
        STORE_2_ID,
        TERMINAL_2_ID,
        staffMemberStore2Id,
      ]),
      db.query(`SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`, [
        STORE_2_ID,
        TERMINAL_2_ID,
        staffMemberStore2Id,
      ]),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason?.message).toMatch(/Conflict.*already has an active billing session/i);

    // Stop Store 2 session so we can test other Store 2 start cases cleanly
    const s2SessionId = (fulfilled[0] as PromiseFulfilledResult<any>).value.rows[0].start_billing_session.session_id;
    await db.query(`SELECT public.stop_billing_session($1::uuid, 'cleanup test 4')`, [s2SessionId]);
  });

  it('5. Inactive staff member attribution and cross-store employee attribution are rejected on start', async () => {
    await asStaff2();

    // Inactive employee rejected
    await expect(
      db.query(
        `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
        [STORE_2_ID, TERMINAL_2_ID, staffMemberInactiveId]
      )
    ).rejects.toThrow(/Selected staff member is inactive/i);

    // Active employee belonging to Store 1 rejected on Store 2
    await expect(
      db.query(
        `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
        [STORE_2_ID, TERMINAL_2_ID, staffMember1Id]
      )
    ).rejects.toThrow(/Selected staff member does not belong to this store/i);
  });

  it('6. Cross-store and cross-terminal operations are rejected', async () => {
    await asStaff1();

    // Staff 1 (Store 1) attempts to start billing for Store 2
    await expect(
      db.query(
        `SELECT public.start_billing_session($1::uuid, $2::uuid, NULL)`,
        [STORE_2_ID, TERMINAL_2_ID]
      )
    ).rejects.toThrow(/Staff member cannot start billing for another store/i);

    // Staff 1 passes Store 1 ID with Terminal 2 ID
    await expect(
      db.query(
        `SELECT public.start_billing_session($1::uuid, $2::uuid, NULL)`,
        [STORE_1_ID, TERMINAL_2_ID]
      )
    ).rejects.toThrow(/Terminal does not belong to specified store/i);

    // Staff 1 attempts to read status of Terminal 2
    await expect(
      db.query(`SELECT public.get_terminal_billing_status($1::uuid)`, [TERMINAL_2_ID])
    ).rejects.toThrow(/Terminal does not belong to your assigned store/i);

    // Staff 1 attempts to list active cashiers for Store 2
    await expect(
      db.query(`SELECT public.list_store_active_cashiers($1::uuid)`, [STORE_2_ID])
    ).rejects.toThrow(/Cannot list employees for another store/i);
  });

  it('7. Checkout succeeds when billing is ACTIVE and links billing_session_id and operational staff_member_id', async () => {
    await asStaff1();

    const activeRes = await db.query<{ get_active_billing_session: any }>(
      `SELECT public.get_active_billing_session($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const active = activeRes.rows[0].get_active_billing_session;
    expect(active.active).toBe(true);
    const sessionId = active.session_id;

    const orderId = 'a0000000-0000-0000-0000-000000000002';
    const payload = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        quantity: 1,
        expected_unit_price_paise: 9900,
      },
    ]);
    const payments = JSON.stringify([
      {
        method: 'cash',
        amount_paise: 10395,
      },
    ]);

    const checkoutRes = await db.query<{ complete_pos_checkout: any }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', 1, $3::jsonb, 0, NULL, NULL, $4::jsonb, NULL, '2026-11-28'::date, $5::uuid, 9900, 10395, $6::uuid, $7::uuid
      )`,
      [orderId, TERMINAL_1_ID, payload, payments, STAFF_1_ID, staffMember2Store1Id, sessionId]
    );

    const checkout = checkoutRes.rows[0].complete_pos_checkout;
    expect(checkout.order_id).toBe(orderId);
    expect(checkout.billing_session_id).toBe(sessionId);
    expect(checkout.staff_member_id).toBe(staffMember2Store1Id);

    const orderInDb = await db.query<any>(
      `SELECT id, billing_session_id, staff_member_id, total_paise FROM public.orders WHERE id = $1::uuid`,
      [orderId]
    );
    expect(orderInDb.rows[0].billing_session_id).toBe(sessionId);
    expect(orderInDb.rows[0].staff_member_id).toBe(staffMember2Store1Id);
    expect(Number(orderInDb.rows[0].total_paise)).toBe(10395);
  });

  it('8. Checkout rejects inactive or cross-store employee attribution even when billing is ON', async () => {
    await asStaff1();

    const payload = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        quantity: 1,
        expected_unit_price_paise: 9900,
      },
    ]);
    const payments = JSON.stringify([
      {
        method: 'cash',
        amount_paise: 10395,
      },
    ]);

    const activeRes = await db.query<{ get_active_billing_session: any }>(
      `SELECT public.get_active_billing_session($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const sessionId = activeRes.rows[0].get_active_billing_session.session_id;

    // Inactive employee rejected during checkout
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', 2, $3::jsonb, 0, NULL, NULL, $4::jsonb, NULL, '2026-11-28'::date, $5::uuid, 9900, 10395, $6::uuid, $7::uuid
        )`,
        ['a0000000-0000-0000-0000-000000000021', TERMINAL_1_ID, payload, payments, STAFF_1_ID, staffMemberInactiveId, sessionId]
      )
    ).rejects.toThrow(/Selected staff member is inactive/i);

    // Cross-store employee rejected during checkout
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', 2, $3::jsonb, 0, NULL, NULL, $4::jsonb, NULL, '2026-11-28'::date, $5::uuid, 9900, 10395, $6::uuid, $7::uuid
        )`,
        ['a0000000-0000-0000-0000-000000000022', TERMINAL_1_ID, payload, payments, STAFF_1_ID, staffMemberStore2Id, sessionId]
      )
    ).rejects.toThrow(/Selected staff member does not belong to this store/i);
  });

  it('9. No automatic 2:00 AM cutoff: checkout after 2:00 AM succeeds while session remains manually ACTIVE', async () => {
    await asStaff1();

    const orderAfter2AmId = 'a0000000-0000-0000-0000-000000000025';
    const payload = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        quantity: 2,
        expected_unit_price_paise: 9900,
      },
    ]);
    const payments = JSON.stringify([
      {
        method: 'upi',
        amount_paise: 20790,
        upi_utr: 'UTR205AM9988',
      },
    ]);

    const activeRes = await db.query<{ get_active_billing_session: any }>(
      `SELECT public.get_active_billing_session($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const sessionId = activeRes.rows[0].get_active_billing_session.session_id;

    const res = await db.query<{ complete_pos_checkout: any }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', 2, $3::jsonb, 0, NULL, NULL, $4::jsonb,
        '2026-11-28T02:15:00+05:30'::timestamptz, '2026-11-27'::date, $5::uuid, 19800, 20790, NULL, $6::uuid
      )`,
      [orderAfter2AmId, TERMINAL_1_ID, payload, payments, STAFF_1_ID, sessionId]
    );

    expect(res.rows[0].complete_pos_checkout.status).toBe('COMPLETED');
    expect(Number(res.rows[0].complete_pos_checkout.total_paise)).toBe(20790);
    // Defaulted operational attribution to session's staff_member_id (Rohan)
    expect(res.rows[0].complete_pos_checkout.staff_member_id).toBe(staffMember1Id);
  });

  it('10. Completed order billing_session_id and staff_member_id are strictly immutable', async () => {
    const orderId = 'a0000000-0000-0000-0000-000000000002';

    // Staff RLS blocks update completely (0 affected rows)
    await asStaff1();
    const staffUpdate = await db.query(
      `UPDATE public.orders SET billing_session_id = NULL WHERE id = $1::uuid`,
      [orderId]
    );
    expect(staffUpdate.affectedRows).toBe(0);

    // Owner update is blocked by immutability trigger before any FK check
    await asOwner();
    await expect(
      db.query(
        `UPDATE public.orders SET billing_session_id = NULL WHERE id = $1::uuid`,
        [orderId]
      )
    ).rejects.toThrow(/Financial audit violation.*immutable/i);

    await expect(
      db.query(
        `UPDATE public.orders SET staff_member_id = $1::uuid WHERE id = $2::uuid`,
        [staffMember1Id, orderId]
      )
    ).rejects.toThrow(/Financial audit violation.*immutable/i);
  });

  it('11. Staff stops the billing session; concurrent/duplicate stop requests are rejected', async () => {
    await asStaff1();

    const activeRes = await db.query<{ get_active_billing_session: any }>(
      `SELECT public.get_active_billing_session($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const sessionId = activeRes.rows[0].get_active_billing_session.session_id;

    // Two concurrent stop requests: one succeeds, one fails with already stopped conflict
    const stopResults = await Promise.allSettled([
      db.query<{ stop_billing_session: any }>(
        `SELECT public.stop_billing_session($1::uuid, $2::text)`,
        [sessionId, 'Shift handoff / afternoon break']
      ),
      db.query<{ stop_billing_session: any }>(
        `SELECT public.stop_billing_session($1::uuid, $2::text)`,
        [sessionId, 'Duplicate concurrent stop']
      ),
    ]);

    const fulfilled = stopResults.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = stopResults.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason?.message).toMatch(/Conflict.*already stopped/i);

    const stopData = fulfilled[0].value.rows[0].stop_billing_session;
    expect(stopData.success).toBe(true);
    expect(stopData.status).toBe('STOPPED');
    expect(Number(stopData.order_count)).toBe(2);
    expect(Number(stopData.sales_total_paise)).toBe(10395 + 20790);

    // Audit log contains SESSION_STARTED and SESSION_STOPPED
    const events = await db.query<any>(
      `SELECT * FROM public.billing_session_events WHERE session_id = $1::uuid ORDER BY created_at ASC`,
      [sessionId]
    );
    expect(events.rows.length).toBe(2);
    expect(events.rows[0].event_type).toBe('SESSION_STARTED');
    expect(events.rows[1].event_type).toBe('SESSION_STOPPED');
    expect(events.rows[1].reason).toBe('Shift handoff / afternoon break');
  });

  it('12. After stop, new checkouts are immediately rejected, while existing orders and payments remain intact', async () => {
    await asStaff1();

    const orderId = 'a0000000-0000-0000-0000-000000000003';
    const payload = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        quantity: 1,
        expected_unit_price_paise: 9900,
      },
    ]);
    const payments = JSON.stringify([
      {
        method: 'cash',
        amount_paise: 10395,
      },
    ]);

    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', 3, $3::jsonb, 0, NULL, NULL, $4::jsonb, NULL, '2026-11-28'::date, $5::uuid, 9900, 10395
        )`,
        [orderId, TERMINAL_1_ID, payload, payments, STAFF_1_ID]
      )
    ).rejects.toThrow(/Billing session inactive.*Billing is currently STOPPED/i);

    // Existing orders and payments from the stopped session remain untouched
    const existingOrders = await db.query<any>(`SELECT COUNT(*)::int AS cnt FROM public.orders`);
    expect(existingOrders.rows[0].cnt).toBe(2);
  });

  it('13. Staff restarts billing: creates a new session and does NOT modify old session (nor close business day)', async () => {
    await asStaff1();

    const prevSessions = await db.query<any>(
      `SELECT id, status, started_at, stopped_at FROM public.billing_sessions WHERE terminal_id = $1::uuid`,
      [TERMINAL_1_ID]
    );
    expect(prevSessions.rows.length).toBe(1);
    const oldSessionId = prevSessions.rows[0].id;

    // Attempt to reopen stopped session directly (even as admin) is blocked by trigger
    await asAdmin();
    await expect(
      db.query(
        `UPDATE public.billing_sessions SET status = 'ACTIVE', stopped_at = NULL, stopped_by = NULL WHERE id = $1::uuid`,
        [oldSessionId]
      )
    ).rejects.toThrow(/Audit violation.*stopped billing session cannot be restarted or modified/i);

    // Start new session as staff
    await asStaff1();
    const restartRes = await db.query<{ start_billing_session: any }>(
      `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
      [STORE_1_ID, TERMINAL_1_ID, staffMember1Id]
    );
    const newSession = restartRes.rows[0].start_billing_session;
    expect(newSession.session_id).not.toBe(oldSessionId);
    expect(newSession.status).toBe('ACTIVE');

    // Complete an order in the restarted session on the same business date (token_seq continues)
    const orderInNewSession = 'a0000000-0000-0000-0000-000000000004';
    const payload = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        quantity: 1,
        expected_unit_price_paise: 9900,
      },
    ]);
    const payments = JSON.stringify([
      {
        method: 'cash',
        amount_paise: 10395,
      },
    ]);

    const checkoutRes = await db.query<{ complete_pos_checkout: any }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, NULL, '2026-11-28'::date, $5::uuid, 9900, 10395, NULL, $6::uuid
      )`,
      [orderInNewSession, TERMINAL_1_ID, payload, payments, STAFF_1_ID, newSession.session_id]
    );
    expect(checkoutRes.rows[0].complete_pos_checkout.billing_session_id).toBe(newSession.session_id);
    expect(checkoutRes.rows[0].complete_pos_checkout.token_seq).toBe(2); // Continues sequence for 2026-11-28!

    // Verify there are now two session records in total
    const allSessions = await db.query<any>(
      `SELECT id, status FROM public.billing_sessions WHERE terminal_id = $1::uuid ORDER BY started_at ASC`,
      [TERMINAL_1_ID]
    );
    expect(allSessions.rows.length).toBe(2);
    expect(allSessions.rows[0].id).toBe(oldSessionId);
    expect(allSessions.rows[0].status).toBe('STOPPED');
    expect(allSessions.rows[1].id).toBe(newSession.session_id);
    expect(allSessions.rows[1].status).toBe('ACTIVE');
  });

  it('14. Staff historical-record restrictions: direct INSERT/UPDATE/DELETE on billing_sessions and events is denied', async () => {
    await asStaff1();

    await expect(
      db.query(`DELETE FROM public.billing_sessions`)
    ).rejects.toThrow(/permission denied|Audit violation/i);

    await expect(
      db.query(`UPDATE public.billing_sessions SET stop_reason = 'tampered'`)
    ).rejects.toThrow(/permission denied|Audit violation/i);

    await expect(
      db.query(`DELETE FROM public.billing_session_events`)
    ).rejects.toThrow(/permission denied|Audit violation/i);

    // Even admin cannot delete or mutate billing_session_events or delete billing_sessions
    await asAdmin();
    await expect(
      db.query(`DELETE FROM public.billing_session_events`)
    ).rejects.toThrow(/Audit violation.*immutable/i);

    await expect(
      db.query(`DELETE FROM public.billing_sessions`)
    ).rejects.toThrow(/Audit violation.*cannot be deleted/i);
  });

  it('15. RLS policy enforcement: staff cannot view sessions from another store; owner sees all stores', async () => {
    await asStaff2();
    await db.query(
      `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
      [STORE_2_ID, TERMINAL_2_ID, staffMemberStore2Id]
    );

    await asStaff1();
    const staff1View = await db.query(
      `SELECT id, store_id FROM public.billing_sessions`
    );
    expect(staff1View.rows.length).toBeGreaterThan(0);
    expect(staff1View.rows.every((r: any) => r.store_id === STORE_1_ID)).toBe(true);

    await asOwner();
    const ownerView = await db.query(
      `SELECT id, store_id FROM public.billing_sessions`
    );
    const storesSeen = new Set(ownerView.rows.map((r: any) => r.store_id));
    expect(storesSeen.has(STORE_1_ID)).toBe(true);
    expect(storesSeen.has(STORE_2_ID)).toBe(true);
  });

  it('15b. Checkout racing with a stop request serializes cleanly without orphan orders', async () => {
    await asStaff1();
    const activeRes = await db.query<{ get_active_billing_session: any }>(
      `SELECT public.get_active_billing_session($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const sessionId = activeRes.rows[0].get_active_billing_session.session_id;
    expect(sessionId).toBeTruthy();

    const raceOrderId = 'a0000000-0000-0000-0000-000000000099';
    const payload = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        quantity: 1,
        expected_unit_price_paise: 9900,
      },
    ]);
    const payments = JSON.stringify([
      {
        method: 'cash',
        amount_paise: 10395,
      },
    ]);

    // Issue stop and checkout concurrently
    const [stopOutcome, checkoutOutcome] = await Promise.allSettled([
      db.query<{ stop_billing_session: any }>(
        `SELECT public.stop_billing_session($1::uuid, 'Race test stop')`,
        [sessionId]
      ),
      db.query<{ complete_pos_checkout: any }>(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, NULL, '2026-11-28'::date, $5::uuid, 9900, 10395, NULL, $6::uuid
        )`,
        [raceOrderId, TERMINAL_1_ID, payload, payments, STAFF_1_ID, sessionId]
      ),
    ]);

    expect(stopOutcome.status).toBe('fulfilled');
    if (checkoutOutcome.status === 'rejected') {
      // Stop executed first -> checkout rejected cleanly
      expect(checkoutOutcome.reason?.message).toMatch(/Billing session inactive.*STOPPED/i);
    } else {
      const checkoutData = checkoutOutcome.value.rows[0].complete_pos_checkout;
      expect(checkoutData.billing_session_id).toBe(sessionId);
      const stopData = (stopOutcome as PromiseFulfilledResult<any>).value.rows[0].stop_billing_session;
      if (checkoutData.delayed_review) {
        // Stop executed first -> order routed to delayed review and not counted in finalized stop summary
        expect(checkoutData.review_status).toBe('PENDING_REVIEW');
        expect(Number(stopData.order_count)).toBe(1);
      } else {
        // Checkout executed first -> order is linked to sessionId and included in stop summary
        expect(Number(stopData.order_count)).toBe(2);
      }
    }
  });

  it('16. Phase A Migration 10: Waffle add-on lookups (scoop-vanilla, scoop-chocolate, scoop-none) use label column and JSONB resolved items array', async () => {
    await asStaff1();

    // Ensure Store 1 Terminal 1 has an active billing session
    const statusSnap = await db.query<{ get_terminal_billing_status: any }>(
      `SELECT public.get_terminal_billing_status($1::uuid)`,
      [TERMINAL_1_ID]
    );
    let activeWaffleSessionId =
      statusSnap.rows[0].get_terminal_billing_status.active_session?.session_id;
    if (!statusSnap.rows[0].get_terminal_billing_status.active) {
      const started = await db.query<{ start_billing_session: any }>(
        `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
        [STORE_1_ID, TERMINAL_1_ID, staffMember1Id]
      );
      activeWaffleSessionId = started.rows[0].start_billing_session.session_id;
    }

    const waffleOrderId = 'a0000000-0000-0000-0000-000000000101';
    // Line 1: Nutella Bliss Waffle (18900) + scoop-vanilla (6000) = 24900 x 1
    // Line 2: Belgian Waffle Plain (12900) + scoop-chocolate (6000) = 18900 x 2 = 37800
    // Line 3: Nutella Bliss Waffle (18900) + scoop-none (0) = 18900 x 1
    // Subtotal = 24900 + 37800 + 18900 = 81600
    // 5% GST = 4080 (CGST 2040, SGST 2040), Total = 85680
    const itemsPayload = JSON.stringify([
      {
        menu_item_id: 'waffle-nutella-bliss',
        addon_id: 'scoop-vanilla',
        quantity: 1,
        expected_unit_price_paise: 24900,
      },
      {
        menu_item_id: 'waffle-plain-butter',
        addon_id: 'scoop-chocolate',
        quantity: 2,
        expected_unit_price_paise: 18900,
      },
      {
        menu_item_id: 'waffle-nutella-bliss',
        addon_id: 'scoop-none',
        quantity: 1,
        expected_unit_price_paise: 18900,
      },
    ]);
    const paymentsPayload = JSON.stringify([
      { method: 'card', amount_paise: 85680 },
    ]);

    const res = await db.query<{ complete_pos_checkout: any }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, NULL, '2026-11-28'::date, $5::uuid, 81600, 85680, $6::uuid, $7::uuid
      )`,
      [waffleOrderId, TERMINAL_1_ID, itemsPayload, paymentsPayload, STAFF_1_ID, staffMember1Id, activeWaffleSessionId]
    );

    const out = res.rows[0].complete_pos_checkout;
    expect(Number(out.subtotal_paise)).toBe(81600);
    expect(Number(out.tax_paise)).toBe(4080);
    expect(Number(out.cgst_paise)).toBe(2040);
    expect(Number(out.sgst_paise)).toBe(2040);
    expect(Number(out.total_paise)).toBe(85680);

    const dbItems = await db.query<any>(
      `SELECT menu_item_id, product_name, addon_label, quantity, unit_price_paise, addon_price_paise, total_price_paise
       FROM public.order_items
       WHERE order_id = $1::uuid
       ORDER BY addon_price_paise DESC, product_name DESC`,
      [waffleOrderId]
    );
    expect(dbItems.rows).toHaveLength(3);

    // Vanilla Scoop
    const vanillaRow = dbItems.rows.find((r: any) => r.addon_label === 'Vanilla Scoop');
    expect(vanillaRow).toBeDefined();
    expect(Number(vanillaRow.unit_price_paise)).toBe(18900);
    expect(Number(vanillaRow.addon_price_paise)).toBe(6000);
    expect(Number(vanillaRow.total_price_paise)).toBe(24900);

    // Chocolate Scoop
    const chocRow = dbItems.rows.find((r: any) => r.addon_label === 'Chocolate Scoop');
    expect(chocRow).toBeDefined();
    expect(Number(chocRow.unit_price_paise)).toBe(12900);
    expect(Number(chocRow.addon_price_paise)).toBe(6000);
    expect(Number(chocRow.quantity)).toBe(2);
    expect(Number(chocRow.total_price_paise)).toBe(37800);

    // No Scoop (scoop-none -> 0 charge, NULL addon_label)
    const noScoopRow = dbItems.rows.find((r: any) => r.addon_label === null);
    expect(noScoopRow).toBeDefined();
    expect(Number(noScoopRow.unit_price_paise)).toBe(18900);
    expect(Number(noScoopRow.addon_price_paise)).toBe(0);
    expect(Number(noScoopRow.total_price_paise)).toBe(18900);

    // Invalid category add-on ownership (e.g., waffle scoop on a sundae) is rejected
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', NULL,
          '[{"menu_item_id":"sundae-hot-choc-fudge","addon_id":"scoop-vanilla","quantity":1}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":21945}]'::jsonb,
          NULL, NULL, NULL, NULL, NULL, NULL, $3::uuid
        )`,
        [crypto.randomUUID(), TERMINAL_1_ID, activeWaffleSessionId]
      )
    ).rejects.toThrow(/not valid for item category/i);
  });

  it('17. Phase A Migration 10: Exact financial calculation parity with lib/pos/calculations.ts across odd-paise totals, fractional discounts, and tax splits', async () => {
    // Seed a custom test item so we can test arbitrary exact paise subtotals
    await asOwner();
    await db.exec(`
      INSERT INTO public.menu_items (id, category_id, name, base_price_paise, interaction_type, is_available, is_archived)
      VALUES ('extra-parity-probe', 'extra', 'Parity Probe Item', 100, 'direct', true, false)
      ON CONFLICT (id) DO UPDATE SET base_price_paise = EXCLUDED.base_price_paise;
    `);

    const testCases = [
      { subtotalPaise: 14900, discountPercent: 0 },     // 5% tax = 745 (odd) -> CGST 373, SGST 372
      { subtotalPaise: 57800, discountPercent: 10 },    // disc 5780, sub 52020, tax 2601 (odd) -> CGST 1301, SGST 1300
      { subtotalPaise: 150, discountPercent: 5 },       // 150 * 5% = 7.5 -> half-up discount = 8, sub = 142, tax = 7 -> CGST 4, SGST 3
      { subtotalPaise: 150, discountPercent: 0 },       // 150 * 5% GST = 7.5 -> half-up tax = 8 -> CGST 4, SGST 4
      { subtotalPaise: 101, discountPercent: 10 },      // disc 10, sub 91, tax = 4.55 -> 5 (odd) -> CGST 3, SGST 2
      { subtotalPaise: 19900, discountPercent: 7.5 },   // 19900 * 7.5% = 1492.5 -> half-up disc = 1493, sub = 18407, tax = 920.35 -> 920
      { subtotalPaise: 16900, discountPercent: 12.5 },  // 16900 * 12.5% = 2112.5 -> half-up disc = 2113, sub = 14787, tax = 739.35 -> 739 (CGST 370, SGST 369)
      { subtotalPaise: 9900, discountPercent: 33.33 },  // 9900 * 33.33% = 3299.67 -> half-up disc = 3300, sub = 6600, tax = 330
    ];

    for (const tc of testCases) {
      await asOwner();
      await db.query(
        `UPDATE public.menu_items SET base_price_paise = $1::bigint WHERE id = 'extra-parity-probe'`,
        [tc.subtotalPaise]
      );

      const expectedDiscount = calculateDiscountPaise(tc.subtotalPaise, {
        type: tc.discountPercent > 0 ? 'custom' : 'none',
        percent: tc.discountPercent,
      });
      const expectedDiscountedSubtotal = tc.subtotalPaise - expectedDiscount;
      const expectedTax = calculateTaxPreviewPaise(expectedDiscountedSubtotal);
      const { cgstPaise: expectedCgst, sgstPaise: expectedSgst } =
        calculateTaxSplitPaise(expectedTax);
      const expectedTotal = calculateFinalPayablePaise(
        tc.subtotalPaise,
        expectedDiscount,
        expectedTax
      );

      await asStaff1();
      const activeParityRes = await db.query<{ get_active_billing_session: any }>(
        `SELECT public.get_active_billing_session($1::uuid)`,
        [TERMINAL_1_ID]
      );
      const paritySessionId =
        activeParityRes.rows[0].get_active_billing_session.session_id;

      const orderId = crypto.randomUUID();
      const res = await db.query<{ complete_pos_checkout: any }>(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', NULL,
          $3::jsonb,
          $4::numeric,
          CASE WHEN $4::numeric > 0 THEN 'PERCENTAGE' ELSE NULL END,
          NULL,
          $5::jsonb,
          NULL, '2026-11-28'::date, $6::uuid,
          $7::bigint, $8::bigint, NULL, $9::uuid
        )`,
        [
          orderId,
          TERMINAL_1_ID,
          JSON.stringify([
            {
              menu_item_id: 'extra-parity-probe',
              quantity: 1,
              expected_unit_price_paise: tc.subtotalPaise,
            },
          ]),
          tc.discountPercent,
          JSON.stringify([{ method: 'cash', amount_paise: expectedTotal }]),
          STAFF_1_ID,
          tc.subtotalPaise,
          expectedTotal,
          paritySessionId,
        ]
      );

      const out = res.rows[0].complete_pos_checkout;
      expect(Number(out.subtotal_paise)).toBe(tc.subtotalPaise);
      expect(Number(out.discount_paise)).toBe(expectedDiscount);
      expect(Number(out.tax_paise)).toBe(expectedTax);
      expect(Number(out.cgst_paise)).toBe(expectedCgst);
      expect(Number(out.sgst_paise)).toBe(expectedSgst);
      expect(Number(out.cgst_paise) + Number(out.sgst_paise)).toBe(expectedTax);
      expect(Number(out.total_paise)).toBe(expectedTotal);
    }
  });

  it('18. Phase A Migration 10: Enforces strict NO REFUNDS write restrictions on public.refunds for all roles', async () => {
    const existingOrderRes = await db.query<any>(
      `SELECT id FROM public.orders LIMIT 1`
    );
    const existingOrderId = existingOrderRes.rows[0].id;

    // 1. Anon cannot insert into public.refunds
    await asAnon();
    await expect(
      db.query(
        `INSERT INTO public.refunds (order_id, reason, refund_paise, method)
         VALUES ($1::uuid, 'Anon refund attempt', 1000, 'cash')`,
        [existingOrderId]
      )
    ).rejects.toThrow(/permission denied|prohibited/i);

    // 2. Staff cannot insert into public.refunds
    await asStaff1();
    await expect(
      db.query(
        `INSERT INTO public.refunds (order_id, reason, refund_paise, method)
         VALUES ($1::uuid, 'Staff refund attempt', 1000, 'cash')`,
        [existingOrderId]
      )
    ).rejects.toThrow(/permission denied|prohibited/i);

    // 3. Owner cannot insert into public.refunds
    await asOwner();
    await expect(
      db.query(
        `INSERT INTO public.refunds (order_id, reason, refund_paise, method)
         VALUES ($1::uuid, 'Owner refund attempt', 1000, 'cash')`,
        [existingOrderId]
      )
    ).rejects.toThrow(/permission denied|prohibited/i);

    // 4. Even admin / service_role is blocked by trg_prohibit_refunds_mutations
    await asAdmin();
    await expect(
      db.query(
        `INSERT INTO public.refunds (order_id, reason, refund_paise, method)
         VALUES ($1::uuid, 'Admin refund attempt', 1000, 'cash')`,
        [existingOrderId]
      )
    ).rejects.toThrow(/Business rule violation: Refunds are strictly prohibited/i);
  });

  it('19. Phase A Migration 10: Terminal sync telemetry (last_synced_at) updates with server timestamp on status check, checkout, stop, and start, and never on failed/unauthorized calls', async () => {
    await asAdmin();
    await db.query(
      `UPDATE public.terminals SET last_synced_at = NULL WHERE id = $1::uuid`,
      [TERMINAL_1_ID]
    );

    // Unauthorized cross-store status check by Staff 2 must NOT update Terminal 1 last_synced_at
    await asStaff2();
    await expect(
      db.query(`SELECT public.get_terminal_billing_status($1::uuid)`, [
        TERMINAL_1_ID,
      ])
    ).rejects.toThrow(/Unauthorized/i);

    await asAdmin();
    const afterFailedStatus = await db.query<any>(
      `SELECT last_synced_at FROM public.terminals WHERE id = $1::uuid`,
      [TERMINAL_1_ID]
    );
    expect(afterFailedStatus.rows[0].last_synced_at).toBeNull();

    // Authorized status check by Staff 1 updates Terminal 1 last_synced_at with server timestamp
    await asStaff1();
    const statusRes = await db.query<{ get_terminal_billing_status: any }>(
      `SELECT public.get_terminal_billing_status($1::uuid)`,
      [TERMINAL_1_ID]
    );
    expect(
      statusRes.rows[0].get_terminal_billing_status.terminal.last_synced_at
    ).toBeTruthy();

    const afterOkStatus = await db.query<any>(
      `SELECT last_synced_at FROM public.terminals WHERE id = $1::uuid`,
      [TERMINAL_1_ID]
    );
    expect(afterOkStatus.rows[0].last_synced_at).toBeTruthy();

    // Reset last_synced_at to test checkout telemetry update (and verify client_completed_at in the past is ignored for last_synced_at)
    await asAdmin();
    await db.query(
      `UPDATE public.terminals SET last_synced_at = NULL WHERE id = $1::uuid`,
      [TERMINAL_1_ID]
    );

    await asStaff1();
    const activeTelemetryRes = await db.query<{ get_active_billing_session: any }>(
      `SELECT public.get_active_billing_session($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const telemetrySessionId =
      activeTelemetryRes.rows[0].get_active_billing_session.session_id;

    const telemetryOrderId = crypto.randomUUID();
    const checkoutRes = await db.query<{ complete_pos_checkout: any }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', NULL,
        '[{"menu_item_id":"gelato-madagascar-vanilla","variant_id":"85ml","quantity":1,"expected_unit_price_paise":9900}]'::jsonb,
        0, NULL, NULL,
        '[{"method":"cash","amount_paise":10395}]'::jsonb,
        '2020-01-01T00:00:00Z'::timestamptz,
        '2026-11-28'::date,
        $3::uuid, 9900, 10395, NULL, $4::uuid
      )`,
      [telemetryOrderId, TERMINAL_1_ID, STAFF_1_ID, telemetrySessionId]
    );
    expect(checkoutRes.rows[0].complete_pos_checkout.last_synced_at).toBeTruthy();

    const afterCheckout = await db.query<any>(
      `SELECT last_synced_at, (last_synced_at > '2025-01-01T00:00:00Z'::timestamptz) AS is_server_now
       FROM public.terminals WHERE id = $1::uuid`,
      [TERMINAL_1_ID]
    );
    expect(afterCheckout.rows[0].last_synced_at).toBeTruthy();
    expect(afterCheckout.rows[0].is_server_now).toBe(true);
  });

  it('20. Rollback and re-apply: rollback 10 and rollback 09 are clean and re-applying migrations 09 and 10 works', async () => {
    await asAdmin();

    const rollback10File = path.join(
      process.cwd(),
      'supabase',
      'rollbacks',
      '20261128000010_checkout_integrity_hardening_rollback.sql'
    );
    const mig10File = path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '20261128000010_checkout_integrity_hardening.sql'
    );
    const rollback09File = path.join(
      process.cwd(),
      'supabase',
      'rollbacks',
      '20261128000009_manual_billing_sessions_rollback.sql'
    );
    const mig09File = path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '20261128000009_manual_billing_sessions.sql'
    );

    // Rollback 10 -> Rollback 09
    await db.exec(cleanSql(fs.readFileSync(rollback10File, 'utf8')));
    await db.exec(cleanSql(fs.readFileSync(rollback09File, 'utf8')));

    const checkGone = await db.query<any>(
      `SELECT to_regclass('public.billing_sessions') as tbl`
    );
    expect(checkGone.rows[0].tbl).toBeNull();

    // Re-apply Migration 09 -> Migration 10
    await db.exec(cleanSql(fs.readFileSync(mig09File, 'utf8')));
    await db.exec(cleanSql(fs.readFileSync(mig10File, 'utf8')));

    const checkRecreated = await db.query<any>(
      `SELECT to_regclass('public.billing_sessions') as tbl`
    );
    expect(checkRecreated.rows[0].tbl).not.toBeNull();
  });

  it('21. H-2 Remediation: Authenticated staff and owner clients cannot directly update terminals.last_synced_at (nor set future timestamps or manipulate other terminals), while authorized RPCs still update it', async () => {
    await asAdmin();
    await db.query(
      `UPDATE public.terminals SET last_synced_at = '2026-11-28T10:00:00Z'::timestamptz WHERE id = $1::uuid`,
      [TERMINAL_1_ID]
    );

    // 1. Authenticated staff cannot directly set last_synced_at to now()
    await asStaff1();
    await expect(
      db.query(
        `UPDATE public.terminals SET last_synced_at = now() WHERE id = $1::uuid`,
        [TERMINAL_1_ID]
      )
    ).rejects.toThrow(/permission denied|Unauthorized/i);

    // 2. Authenticated staff cannot set last_synced_at to a future timestamp (e.g. 2099)
    await expect(
      db.query(
        `UPDATE public.terminals SET last_synced_at = '2099-01-01T00:00:00Z'::timestamptz WHERE id = $1::uuid`,
        [TERMINAL_1_ID]
      )
    ).rejects.toThrow(/permission denied|Unauthorized/i);

    // 3. Authenticated staff cannot manipulate another terminal
    await expect(
      db.query(
        `UPDATE public.terminals SET last_synced_at = now() WHERE id = $1::uuid`,
        [TERMINAL_2_ID]
      )
    ).rejects.toThrow(/permission denied|Unauthorized/i);

    // 4. Even an authenticated owner client cannot directly spoof last_synced_at via client UPDATE
    await asOwner();
    await expect(
      db.query(
        `UPDATE public.terminals SET last_synced_at = '2099-01-01T00:00:00Z'::timestamptz WHERE id = $1::uuid`,
        [TERMINAL_1_ID]
      )
    ).rejects.toThrow(/permission denied|Unauthorized/i);

    //Owner can still update legitimate administrative terminal metadata (device_name)
    const ownerMetaUpd = await db.query<{ device_name: string; last_synced_at: string }>(
      `UPDATE public.terminals SET device_name = 'Counter Terminal #01 Verified' WHERE id = $1::uuid RETURNING device_name, last_synced_at`,
      [TERMINAL_1_ID]
    );
    expect(ownerMetaUpd.rows[0].device_name).toBe('Counter Terminal #01 Verified');
    expect(new Date(ownerMetaUpd.rows[0].last_synced_at).toISOString()).toBe(
      '2026-11-28T10:00:00.000Z'
    );

    // 5. Authorized billing-session RPC updates last_synced_at with server now()
    await asStaff1();
    const startRes = await db.query<{
      start_billing_session: { session_id: string; last_synced_at: string };
    }>(
      `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
      [STORE_1_ID, TERMINAL_1_ID, staffMember1Id]
    );
    expect(startRes.rows[0].start_billing_session.session_id).toBeTruthy();
    expect(
      new Date(startRes.rows[0].start_billing_session.last_synced_at).getTime()
    ).toBeGreaterThan(new Date('2026-11-28T10:00:00Z').getTime());
  });

  it('22. H-1 Attribution: Validates original billingSessionId, blocks missing-session fallback, rejects cross-terminal and cross-store session IDs, and prevents old orders from entering newer Session B', async () => {
    await asStaff1();

    // Session A is currently active on Terminal 1 from test 21
    const activeARes = await db.query<{ get_active_billing_session: Record<string, string> }>(
      `SELECT public.get_active_billing_session($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const sessionAId = activeARes.rows[0].get_active_billing_session.session_id;
    expect(sessionAId).toBeTruthy();

    const itemsJson = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        variant_id: '85ml',
        quantity: 1,
        expected_unit_price_paise: 9900,
      },
    ]);
    const paymentsJson = JSON.stringify([{ method: 'cash', amount_paise: 10395 }]);

    // 1. Missing billing_session_id when a session IS active is rejected (no automatic fallback to active session)
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb,
          NULL, '2026-11-28'::date, $5::uuid, 9900, 10395, $6::uuid, NULL
        )`,
        [crypto.randomUUID(), TERMINAL_1_ID, itemsJson, paymentsJson, STAFF_1_ID, staffMember1Id]
      )
    ).rejects.toThrow(/Billing session attribution required.*p_billing_session_id is missing/i);

    // 2. Start a session on Store 2 Terminal 2 and test cross-store and cross-terminal session IDs
    await asStaff2();
    const s2Start = await db.query<{ start_billing_session: Record<string, string> }>(
      `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
      [STORE_2_ID, TERMINAL_2_ID, staffMemberStore2Id]
    );
    const store2SessionId = s2Start.rows[0].start_billing_session.session_id;

    // Cross-store session ID passed by Staff 1 on Store 1 is rejected
    await asStaff1();
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb,
          NULL, '2026-11-28'::date, $5::uuid, 9900, 10395, $6::uuid, $7::uuid
        )`,
        [
          crypto.randomUUID(),
          TERMINAL_1_ID,
          itemsJson,
          paymentsJson,
          STAFF_1_ID,
          staffMember1Id,
          store2SessionId,
        ]
      )
    ).rejects.toThrow(/Unauthorized: Billing session .* does not belong to store/i);

    // Create a second terminal in Store 1 to test cross-terminal session ID within the same store
    const TERMINAL_1B_ID = '00000000-0000-0000-0000-000000000012';
    await asAdmin();
    await db.query(
      `INSERT INTO public.terminals (id, store_id, terminal_number, device_name)
       VALUES ($1::uuid, $2::uuid, '02', 'Store 1 Terminal #02')
       ON CONFLICT (id) DO NOTHING`,
      [TERMINAL_1B_ID, STORE_1_ID]
    );

    await asStaff1();
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T2', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb,
          NULL, '2026-11-28'::date, $5::uuid, 9900, 10395, $6::uuid, $7::uuid
        )`,
        [
          crypto.randomUUID(),
          TERMINAL_1B_ID,
          itemsJson,
          paymentsJson,
          STAFF_1_ID,
          staffMember1Id,
          sessionAId,
        ]
      )
    ).rejects.toThrow(/Validation error: Billing session .* does not belong to terminal/i);

    // 3. Online order during Session A uses Session A
    const onlineOrderAId = 'b0000000-0000-0000-0000-000000000001';
    const onlineRes = await db.query<{ complete_pos_checkout: Record<string, unknown> }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb,
        '2026-11-28T11:15:00Z'::timestamptz, '2026-11-28'::date, $5::uuid, 9900, 10395, $6::uuid, $7::uuid
      )`,
      [
        onlineOrderAId,
        TERMINAL_1_ID,
        itemsJson,
        paymentsJson,
        STAFF_1_ID,
        staffMember1Id,
        sessionAId,
      ]
    );
    expect(onlineRes.rows[0].complete_pos_checkout.status).toBe('COMPLETED');
    expect(onlineRes.rows[0].complete_pos_checkout.billing_session_id).toBe(sessionAId);
  });

  it('23. Delayed Offline Order Owner-Review Workflow: Stopped Session A + Active Session B routes old offline order to PENDING_REVIEW, enforces RBAC, prevents modification/duplicates, and supports atomic Owner approval and rejection', async () => {
    await asStaff1();

    // 1. Get currently active Session A on Terminal 1
    const activeARes = await db.query<{ get_active_billing_session: Record<string, string> }>(
      `SELECT public.get_active_billing_session($1::uuid)`,
      [TERMINAL_1_ID]
    );
    const sessionAId = activeARes.rows[0].get_active_billing_session.session_id;

    // 2. Stop Session A
    await db.query(
      `SELECT public.stop_billing_session($1::uuid, 'End of morning shift A')`,
      [sessionAId]
    );

    // 3. Start Session B on Terminal 1 with a different cashier (Karan Mehta)
    const startBRes = await db.query<{ start_billing_session: Record<string, string> }>(
      `SELECT public.start_billing_session($1::uuid, $2::uuid, $3::uuid)`,
      [STORE_1_ID, TERMINAL_1_ID, staffMember2Store1Id]
    );
    const sessionBId = startBRes.rows[0].start_billing_session.session_id;
    expect(sessionBId).not.toBe(sessionAId);

    // 4. Terminal reconnects and synchronizes an offline order completed during Session A (cashier Rohan)
    // Even though client_completed_at is inside Session A's window, client timestamps are untrusted
    // and CANNOT auto-authorize the order into public.orders or reattribute it to Session B!
    const delayedOrder1Id = 'b0000000-0000-0000-0000-000000000010';
    const itemsJson = JSON.stringify([
      {
        menu_item_id: 'gelato-madagascar-vanilla',
        variant_id: '85ml',
        quantity: 2,
        expected_unit_price_paise: 9900,
      },
    ]);
    const paymentsJson = JSON.stringify([
      { method: 'upi', amount_paise: 20790, upi_utr: 'UTR-OFFLINE-A1' },
    ]);

    const syncRes = await db.query<{ complete_pos_checkout: Record<string, unknown> }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', 55, $3::jsonb, 0, NULL, NULL, $4::jsonb,
        '2026-11-28T11:20:00Z'::timestamptz, '2026-11-28'::date, $5::uuid, 19800, 20790, $6::uuid, $7::uuid
      )`,
      [
        delayedOrder1Id,
        TERMINAL_1_ID,
        itemsJson,
        paymentsJson,
        STAFF_1_ID,
        staffMember1Id,
        sessionAId,
      ]
    );

    const syncData = syncRes.rows[0].complete_pos_checkout;
    expect(syncData.delayed_review).toBe(true);
    expect(syncData.status).toBe('PENDING_OWNER_REVIEW');
    expect(syncData.review_status).toBe('PENDING_REVIEW');
    expect(syncData.billing_session_id).toBe(sessionAId);
    expect(syncData.staff_member_id).toBe(staffMember1Id);
    expect(syncData.client_timestamp_untrusted).toBe(true);
    expect(syncData.idempotent).toBe(false);

    // 5. Verify pending order is NOT in finalized public.orders and NOT attributed to Session B
    const inFinalOrdersBefore = await db.query<{ id: string }>(
      `SELECT id FROM public.orders WHERE id = $1::uuid`,
      [delayedOrder1Id]
    );
    expect(inFinalOrdersBefore.rows).toHaveLength(0);

    const sessionBOrders = await db.query<{ id: string }>(
      `SELECT id FROM public.orders WHERE billing_session_id = $1::uuid`,
      [sessionBId]
    );
    expect(sessionBOrders.rows).toHaveLength(0);

    // 6. Repeated retry of the same delayed order is idempotent (does not create duplicate pending records)
    const retrySyncRes = await db.query<{ complete_pos_checkout: Record<string, unknown> }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', 55, $3::jsonb, 0, NULL, NULL, $4::jsonb,
        '2026-11-28T11:20:00Z'::timestamptz, '2026-11-28'::date, $5::uuid, 19800, 20790, $6::uuid, $7::uuid
      )`,
      [
        delayedOrder1Id,
        TERMINAL_1_ID,
        itemsJson,
        paymentsJson,
        STAFF_1_ID,
        staffMember1Id,
        sessionAId,
      ]
    );
    expect(retrySyncRes.rows[0].complete_pos_checkout.idempotent).toBe(true);
    expect(retrySyncRes.rows[0].complete_pos_checkout.review_status).toBe('PENDING_REVIEW');

    // Trying to re-submit the same order ID with Session B is rejected as attribution mismatch
    await expect(
      db.query(
        `SELECT public.complete_pos_checkout(
          $1::uuid, $2::uuid, 'T1', 55, $3::jsonb, 0, NULL, NULL, $4::jsonb,
          '2026-11-28T11:20:00Z'::timestamptz, '2026-11-28'::date, $5::uuid, 19800, 20790, $6::uuid, $7::uuid
        )`,
        [
          delayedOrder1Id,
          TERMINAL_1_ID,
          itemsJson,
          paymentsJson,
          STAFF_1_ID,
          staffMember1Id,
          sessionBId,
        ]
      )
    ).rejects.toThrow(/Billing session attribution mismatch/i);

    // 7. Pending order cannot be modified to alter financial totals (even by admin/owner)
    await asOwner();
    await expect(
      db.query(
        `UPDATE public.delayed_offline_orders SET total_paise = 100 WHERE id = $1::uuid`,
        [delayedOrder1Id]
      )
    ).rejects.toThrow(/permission denied|Financial audit violation/i);

    await asAdmin();
    await expect(
      db.query(
        `UPDATE public.delayed_offline_orders SET total_paise = 100 WHERE id = $1::uuid`,
        [delayedOrder1Id]
      )
    ).rejects.toThrow(/Financial audit violation/i);

    // 8. Staff cannot approve or reject their own delayed orders
    await asStaff1();
    await expect(
      db.query(
        `SELECT public.review_delayed_offline_order($1::uuid, 'APPROVED', 'Self approval attempt')`,
        [delayedOrder1Id]
      )
    ).rejects.toThrow(/Unauthorized: Only an active owner may approve or reject/i);

    // 9. Unauthorized owner of another store (Store 2) cannot approve Store 1's delayed order
    const OWNER_STORE2_ID = '11111111-1111-1111-1111-111111111122';
    await asAdmin();
    await db.exec(`
      INSERT INTO auth.users (id, email)
      VALUES ('${OWNER_STORE2_ID}', 'owner2@everytimecreamery.com')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.profiles (id, store_id, role, full_name, cashier_code, is_active)
      VALUES ('${OWNER_STORE2_ID}', '${STORE_2_ID}', 'owner', 'Store 2 Owner', 'OWNER-02', true)
      ON CONFLICT (id) DO UPDATE SET store_id = EXCLUDED.store_id, role = EXCLUDED.role, is_active = EXCLUDED.is_active;
    `);

    await db.exec(`
      SET ROLE authenticated;
      SET request.jwt.claim.sub = '${OWNER_STORE2_ID}';
      SET request.jwt.claim.role = 'authenticated';
    `);

    await expect(
      db.query(
        `SELECT public.review_delayed_offline_order($1::uuid, 'APPROVED', 'Cross-store owner attempt')`,
        [delayedOrder1Id]
      )
    ).rejects.toThrow(/Unauthorized: Owner cannot approve or reject a delayed offline order for another store/i);

    // 10. Authorized Store 1 Owner approves the delayed order; concurrent/repeated approval is idempotent and inserts order exactly once
    await asOwner();
    const [approve1, approve2] = await Promise.all([
      db.query<{ review_delayed_offline_order: Record<string, unknown> }>(
        `SELECT public.review_delayed_offline_order($1::uuid, 'APPROVED', 'Verified UPI UTR on bank statement')`,
        [delayedOrder1Id]
      ),
      db.query<{ review_delayed_offline_order: Record<string, unknown> }>(
        `SELECT public.review_delayed_offline_order($1::uuid, 'APPROVED', 'Concurrent click')`,
        [delayedOrder1Id]
      ),
    ]);

    const resA1 = approve1.rows[0].review_delayed_offline_order;
    const resA2 = approve2.rows[0].review_delayed_offline_order;
    expect(resA1.success).toBe(true);
    expect(resA1.review_status).toBe('APPROVED');
    expect(resA1.billing_session_id).toBe(sessionAId);
    expect(resA2.success).toBe(true);
    expect(resA2.review_status).toBe('APPROVED');
    expect([resA1.idempotent, resA2.idempotent].sort()).toEqual([false, true]);

    // Verify order exists in public.orders EXACTLY ONCE, attributed to original Session A and original cashier Rohan
    const finalOrderCheck = await db.query<Record<string, unknown>>(
      `SELECT id, billing_session_id, staff_member_id, total_paise, status
       FROM public.orders WHERE id = $1::uuid`,
      [delayedOrder1Id]
    );
    expect(finalOrderCheck.rows).toHaveLength(1);
    expect(finalOrderCheck.rows[0].billing_session_id).toBe(sessionAId);
    expect(finalOrderCheck.rows[0].staff_member_id).toBe(staffMember1Id);
    expect(Number(finalOrderCheck.rows[0].total_paise)).toBe(20790);
    expect(finalOrderCheck.rows[0].status).toBe('COMPLETED');

    // Verify append-only audit trail has QUEUED_FOR_REVIEW and APPROVED
    const auditEvents1 = await db.query<Record<string, unknown>>(
      `SELECT event_type, actor_role, reason FROM public.delayed_offline_order_events
       WHERE delayed_order_id = $1::uuid ORDER BY created_at ASC`,
      [delayedOrder1Id]
    );
    expect(auditEvents1.rows).toHaveLength(2);
    expect(auditEvents1.rows[0].event_type).toBe('QUEUED_FOR_REVIEW');
    expect(auditEvents1.rows[1].event_type).toBe('APPROVED');
    expect(auditEvents1.rows[1].actor_role).toBe('owner');

    // 11. Test Rejection Flow on a second delayed offline order from Session A
    await asStaff1();
    const delayedOrder2Id = 'b0000000-0000-0000-0000-000000000011';
    const sync2Res = await db.query<{ complete_pos_checkout: Record<string, unknown> }>(
      `SELECT public.complete_pos_checkout(
        $1::uuid, $2::uuid, 'T1', 56, $3::jsonb, 0, NULL, NULL, $4::jsonb,
        '2026-11-28T11:25:00Z'::timestamptz, '2026-11-28'::date, $5::uuid, 19800, 20790, $6::uuid, $7::uuid
      )`,
      [
        delayedOrder2Id,
        TERMINAL_1_ID,
        itemsJson,
        paymentsJson,
        STAFF_1_ID,
        staffMember1Id,
        sessionAId,
      ]
    );
    expect(sync2Res.rows[0].complete_pos_checkout.review_status).toBe('PENDING_REVIEW');

    // Rejection without reason is rejected
    await asOwner();
    await expect(
      db.query(
        `SELECT public.review_delayed_offline_order($1::uuid, 'REJECTED', '   ')`,
        [delayedOrder2Id]
      )
    ).rejects.toThrow(/rejection reason is mandatory/i);

    // Owner rejects with mandatory reason
    const rejectRes = await db.query<{ review_delayed_offline_order: Record<string, unknown> }>(
      `SELECT public.review_delayed_offline_order($1::uuid, 'REJECTED', 'No matching cash or UPI receipt found for stopped shift')`,
      [delayedOrder2Id]
    );
    expect(rejectRes.rows[0].review_delayed_offline_order.review_status).toBe('REJECTED');
    expect(rejectRes.rows[0].review_delayed_offline_order.idempotent).toBe(false);

    // Repeated rejection is idempotent
    const rejectRetry = await db.query<{ review_delayed_offline_order: Record<string, unknown> }>(
      `SELECT public.review_delayed_offline_order($1::uuid, 'REJECTED', 'Repeated rejection')`,
      [delayedOrder2Id]
    );
    expect(rejectRetry.rows[0].review_delayed_offline_order.idempotent).toBe(true);

    // Rejected order is excluded from finalized sales (public.orders)
    const rejectedInFinal = await db.query<{ id: string }>(
      `SELECT id FROM public.orders WHERE id = $1::uuid`,
      [delayedOrder2Id]
    );
    expect(rejectedInFinal.rows).toHaveLength(0);

    // Rejected order remains preserved and auditable in delayed_offline_orders and delayed_offline_order_events
    const rejectedRecord = await db.query<Record<string, string>>(
      `SELECT review_status, rejection_reason FROM public.delayed_offline_orders WHERE id = $1::uuid`,
      [delayedOrder2Id]
    );
    expect(rejectedRecord.rows).toHaveLength(1);
    expect(rejectedRecord.rows[0].review_status).toBe('REJECTED');
    expect(rejectedRecord.rows[0].rejection_reason).toBe(
      'No matching cash or UPI receipt found for stopped shift'
    );

    // Rollback 10 safety check: when delayed_offline_orders contains records, rollback 10 preserves the table and audit history!
    await asAdmin();
    const rollback10File = path.join(
      process.cwd(),
      'supabase',
      'rollbacks',
      '20261128000010_checkout_integrity_hardening_rollback.sql'
    );
    const mig10File = path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '20261128000010_checkout_integrity_hardening.sql'
    );
    await db.exec(cleanSql(fs.readFileSync(rollback10File, 'utf8')));
    const preservedTable = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.delayed_offline_orders`
    );
    expect(preservedTable.rows[0].cnt).toBeGreaterThanOrEqual(2);
    await db.exec(cleanSql(fs.readFileSync(mig10File, 'utf8')));
  });
});
