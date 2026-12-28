import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { hashSessionToken } from '@/lib/auth/staff-session';

interface OwnerSalesReportRpc {
  store_id: string;
  start_date: string;
  end_date: string;
  current_business_date: string;
  finalized_sales: {
    order_count: number;
    gross_sales_paise: number;
    discount_paise: number;
    taxable_sales_paise: number;
    tax_paise: number;
    cgst_paise: number;
    sgst_paise: number;
    net_sales_paise: number;
    average_order_value_paise: number;
  };
  finalized_payments: {
    cash_paise: number;
    upi_paise: number;
    card_paise: number;
    total_collected_paise: number;
    payment_count: number;
  };
  pending_offline_review: {
    pending_count: number;
    pending_total_paise: number;
    rejected_count: number;
    rejected_total_paise: number;
    excluded_from_finalized_sales: boolean;
  };
  daily_breakdown: Array<{
    business_date: string;
    order_count: number;
    gross_sales_paise: number;
    discount_paise: number;
    taxable_sales_paise: number;
    tax_paise: number;
    net_sales_paise: number;
    cash_paise: number;
    upi_paise: number;
    card_paise: number;
  }>;
  gst_summary: {
    taxable_sales_paise: number;
    cgst_paise: number;
    sgst_paise: number;
    total_gst_paise: number;
    net_sales_paise: number;
    tax_split_mismatch_count: number;
    order_total_mismatch_count: number;
  };
  payment_summary: {
    cash_paise: number;
    upi_paise: number;
    card_paise: number;
    total_collected_paise: number;
    payment_count: number;
    cash_payment_count: number;
    upi_payment_count: number;
    card_payment_count: number;
    paid_order_count: number;
    split_payment_order_count: number;
    split_payment_total_paise: number;
    collected_minus_net_paise: number;
  };
  product_performance: Array<{
    menu_item_id: string | null;
    product_name: string;
    quantity_sold: number;
    gross_sales_paise: number;
    allocated_discount_paise: number;
    discounted_sales_paise: number;
    order_count: number;
  }>;
  product_performance_totals: {
    quantity_sold: number;
    gross_sales_paise: number;
    allocated_discount_paise: number;
    discounted_sales_paise: number;
  };
  category_performance: { supported: boolean; reason: string };
}

describe('Migration 22 — Owner Sales & Business Reporting (PGlite Migrations 00–22)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const STORE_2_ID = '00000000-0000-0000-0000-000000000099';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';

  const OWNER_1_ID = '11111111-1111-1111-1111-111111111111';
  const OWNER_2_ID = '11111111-1111-1111-1111-111111111199';
  const INACTIVE_OWNER_ID = '11111111-1111-1111-1111-111111111177';
  const STAFF_1_ID = '22222222-2222-2222-2222-222222222222';

  let billingSessionId: string;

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

  async function callReport(
    role: 'authenticated' | 'service_role' | 'anon',
    uid: string,
    storeId: string | null,
    startDate: string | null,
    endDate: string | null
  ): Promise<OwnerSalesReportRpc> {
    await setSession(role, uid);
    const res = await db.query<{ res: OwnerSalesReportRpc }>(
      `SELECT public.get_owner_sales_report($1::uuid, $2::date, $3::date) AS res`,
      [storeId, startDate, endDate]
    );
    return res.rows[0].res;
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

    for (const f of [
      '20261122000000_init_billing_schema.sql',
      '20261122000001_seed_menu_items.sql',
      '20261122000002_menu_management_columns.sql',
    ]) {
      await db.exec(loadMigration(f));
    }

    await db.exec(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
    `);

    for (const f of [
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
      '20261222000022_owner_sales_reporting.sql',
    ]) {
      await db.exec(loadMigration(f));
    }

    await setSession('postgres');
    await db.exec(`
      INSERT INTO public.stores (id, name) VALUES
        ('${STORE_2_ID}', 'Everytime Creamery - Second Store')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO auth.users (id, email) VALUES
        ('${OWNER_1_ID}', 'owner1@everytimecreamery.com'),
        ('${OWNER_2_ID}', 'owner2@everytimecreamery.com'),
        ('${INACTIVE_OWNER_ID}', 'inactive-owner@everytimecreamery.com'),
        ('${STAFF_1_ID}', 'staff1@everytimecreamery.com')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.profiles (id, store_id, role, full_name, cashier_code, is_active) VALUES
        ('${OWNER_1_ID}', '${STORE_1_ID}', 'owner', 'Store 1 Owner', 'OWN-01', true),
        ('${OWNER_2_ID}', '${STORE_2_ID}', 'owner', 'Store 2 Owner', 'OWN-02', true),
        ('${INACTIVE_OWNER_ID}', '${STORE_1_ID}', 'owner', 'Inactive Owner', 'OWN-OFF', false),
        ('${STAFF_1_ID}', '${STORE_1_ID}', 'staff', 'Supabase Staff 1', 'SUP-01', true)
      ON CONFLICT (id) DO UPDATE SET
        store_id = EXCLUDED.store_id,
        role = EXCLUDED.role,
        full_name = EXCLUDED.full_name,
        is_active = EXCLUDED.is_active;
    `);

    // Create an active billing session via the existing staff activation lifecycle
    const staffMemberRes = await db.query<{ id: string }>(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
       VALUES ($1, 'Reporting Cashier', 'RPT-01', true) RETURNING id`,
      [STORE_1_ID]
    );
    const staffMemberId = staffMemberRes.rows[0].id;
    const tokenHash = await hashSessionToken('reporting-test-staff-session-token');
    const expiresAt = new Date(Date.now() + 8 * 3600_000).toISOString();

    await setSession('service_role');
    await db.query(
      `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`,
      [staffMemberId, STORE_1_ID, tokenHash, expiresAt]
    );
    const activation = await db.query<{ res: { session_id: string } }>(
      `SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`,
      [tokenHash]
    );
    billingSessionId = activation.rows[0].res.session_id;
    expect(billingSessionId).toBeTruthy();

    // Seed finalized orders and payment records directly as postgres (test fixture).
    // Day 1 (2026-12-01): Order A (discount + split CASH/UPI), Order B (CARD)
    // Day 2 (2026-12-02): Order C (discount + UPI with UTR)
    // Plus a PROCESSING order that must be excluded from all finalized reporting.
    await setSession('postgres');
    await db.exec(`
      BEGIN;
      SELECT pg_catalog.set_config('app.checkout_rpc', 'true', true);

      INSERT INTO public.orders (
        id, store_id, terminal_id, cashier_id, billing_session_id, staff_member_id,
        token_terminal, token_seq, status, subtotal_paise, discount_paise,
        tax_paise, cgst_paise, sgst_paise, total_paise,
        client_completed_at, server_received_at, business_date
      ) VALUES
      (
        'd0000000-0000-4000-8000-000000000001', '${STORE_1_ID}', '${TERMINAL_1_ID}',
        '${STAFF_1_ID}', '${billingSessionId}', NULL,
        'T1', 1, 'COMPLETED', 20000, 1000, 950, 475, 475, 19950,
        '2026-12-01T12:00:00+05:30'::timestamptz, '2026-12-01T12:00:01+05:30'::timestamptz,
        '2026-12-01'
      ),
      (
        'd0000000-0000-4000-8000-000000000002', '${STORE_1_ID}', '${TERMINAL_1_ID}',
        '${STAFF_1_ID}', '${billingSessionId}', NULL,
        'T1', 2, 'COMPLETED', 5000, 0, 250, 125, 125, 5250,
        '2026-12-01T15:00:00+05:30'::timestamptz, '2026-12-01T15:00:01+05:30'::timestamptz,
        '2026-12-01'
      ),
      (
        'd0000000-0000-4000-8000-000000000003', '${STORE_1_ID}', '${TERMINAL_1_ID}',
        '${STAFF_1_ID}', '${billingSessionId}', NULL,
        'T1', 3, 'COMPLETED', 3000, 300, 135, 68, 67, 2835,
        '2026-12-02T11:00:00+05:30'::timestamptz, '2026-12-02T11:00:01+05:30'::timestamptz,
        '2026-12-02'
      ),
      (
        'd0000000-0000-4000-8000-000000000004', '${STORE_1_ID}', '${TERMINAL_1_ID}',
        '${STAFF_1_ID}', '${billingSessionId}', NULL,
        'T1', 4, 'PROCESSING', 9999, 0, 500, 250, 250, 10499,
        '2026-12-01T16:00:00+05:30'::timestamptz, '2026-12-01T16:00:01+05:30'::timestamptz,
        '2026-12-01'
      );

      INSERT INTO public.order_items (
        id, order_id, menu_item_id, product_name, variant_label, addon_label,
        quantity, unit_price_paise, addon_price_paise, total_price_paise
      ) VALUES
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000001', 'prod-x', 'Historic Product X', NULL, NULL, 1, 6000, 0, 6000),
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000001', 'prod-y', 'Historic Product Y', '500ml', 'Waffle Cone', 2, 6500, 500, 14000),
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000002', 'prod-x', 'Historic Product X', NULL, NULL, 1, 5000, 0, 5000),
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000003', 'prod-y', 'Historic Product Y', '500ml', 'Waffle Cone', 1, 2500, 500, 3000),
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000004', 'prod-x', 'Historic Product X', NULL, NULL, 5, 1999, 0, 9995);

      INSERT INTO public.payments (id, order_id, method, amount_paise, upi_utr, created_at) VALUES
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000001', 'cash', 10000, NULL, '2026-12-01T12:00:01+05:30'::timestamptz),
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000001', 'upi', 9950, '412345678901', '2026-12-01T12:00:01+05:30'::timestamptz),
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000002', 'card', 5250, NULL, '2026-12-01T15:00:01+05:30'::timestamptz),
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000003', 'upi', 2835, '498765432109', '2026-12-02T11:00:01+05:30'::timestamptz);

      SELECT pg_catalog.set_config('app.checkout_rpc', 'false', true);
      COMMIT;
    `);

    // Insert one PENDING_REVIEW and one REJECTED delayed offline order received on
    // 2026-12-01. These must NEVER be included in finalized sales or payments.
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
         'e0000000-0000-4000-8000-000000000001', $1, $2, $3, $4, NULL,
         'T1', NULL, 5000, 0, 0,
         250, 125, 125, 5250, $5::jsonb, $6::jsonb,
         '2026-12-01T18:00:00+05:30'::timestamptz, true,
         '2026-12-01', '2026-12-01', '2026-12-01', true,
         'OFFLINE_NO_LIVE_AUTH', '2026-12-01T18:05:00+05:30'::timestamptz, 'PENDING_REVIEW',
         '2026-12-01T18:05:00+05:30'::timestamptz, '2026-12-01T18:05:00+05:30'::timestamptz
       ),
       (
         'e0000000-0000-4000-8000-000000000002', $1, $2, $3, $4, NULL,
         'T1', NULL, 3000, 0, 0,
         150, 75, 75, 3150, $8::jsonb, $7::jsonb,
         '2026-12-01T19:00:00+05:30'::timestamptz, true,
         '2026-12-01', '2026-12-01', '2026-12-01', true,
         'OFFLINE_NO_LIVE_AUTH', '2026-12-01T19:05:00+05:30'::timestamptz, 'PENDING_REVIEW',
         '2026-12-01T19:05:00+05:30'::timestamptz, '2026-12-01T19:05:00+05:30'::timestamptz
       )`,
      [
        STORE_1_ID,
        TERMINAL_1_ID,
        billingSessionId,
        STAFF_1_ID,
        JSON.stringify([
          {
            menu_item_id: 'prod-x',
            product_name: 'Historic Product X',
            variant_label: null,
            addon_label: null,
            quantity: 1,
            unit_price_paise: 5000,
            addon_price_paise: 0,
            total_price_paise: 5000,
          },
        ]),
        JSON.stringify([{ method: 'cash', amount_paise: 5250, upi_utr: null }]),
        JSON.stringify([{ method: 'cash', amount_paise: 3150, upi_utr: null }]),
        JSON.stringify([
          {
            menu_item_id: 'prod-x',
            product_name: 'Historic Product X',
            variant_label: null,
            addon_label: null,
            quantity: 1,
            unit_price_paise: 3000,
            addon_price_paise: 0,
            total_price_paise: 3000,
          },
        ]),
      ]
    );
    await db.query(`SELECT pg_catalog.set_config('app.delayed_order_rpc', 'false', true)`);
    await db.query('COMMIT');

    // Owner rejects the second delayed row through the existing review RPC.
    await setSession('authenticated', OWNER_1_ID);
    const rejectRes = await db.query<{ res: { review_status: string } }>(
      `SELECT public.review_delayed_offline_order($1, 'REJECTED', 'Unverified offline receipt') AS res`,
      ['e0000000-0000-4000-8000-000000000002']
    );
    expect(rejectRes.rows[0].res.review_status).toBe('REJECTED');
    await setSession('postgres');
  }, 60000);

  afterAll(async () => {
    if (db) {
      await db.close();
    }
  });

  it('1. Aggregates finalized sales, GST, payments and product performance without double counting', async () => {
    const report = await callReport(
      'authenticated',
      OWNER_1_ID,
      STORE_1_ID,
      '2026-12-01',
      '2026-12-02'
    );

    // Finalized sales: 3 COMPLETED orders only (PROCESSING and delayed orders excluded)
    expect(report.store_id).toBe(STORE_1_ID);
    expect(report.start_date).toBe('2026-12-01');
    expect(report.end_date).toBe('2026-12-02');
    expect(report.finalized_sales).toEqual({
      order_count: 3,
      gross_sales_paise: 28000,
      discount_paise: 1300,
      taxable_sales_paise: 26700,
      tax_paise: 1335,
      cgst_paise: 668,
      sgst_paise: 667,
      net_sales_paise: 28035,
      average_order_value_paise: 9345,
    });

    // Payments: split order counted once per payment row; totals reconcile with net sales
    expect(report.payment_summary).toEqual({
      cash_paise: 10000,
      upi_paise: 12785,
      card_paise: 5250,
      total_collected_paise: 28035,
      payment_count: 4,
      cash_payment_count: 1,
      upi_payment_count: 2,
      card_payment_count: 1,
      paid_order_count: 3,
      split_payment_order_count: 1,
      split_payment_total_paise: 19950,
      collected_minus_net_paise: 0,
    });
    expect(report.finalized_payments.total_collected_paise).toBe(
      report.finalized_sales.net_sales_paise
    );

    // GST summary reconciles exactly with persisted order tax fields
    expect(report.gst_summary).toEqual({
      taxable_sales_paise: 26700,
      cgst_paise: 668,
      sgst_paise: 667,
      total_gst_paise: 1335,
      net_sales_paise: 28035,
      tax_split_mismatch_count: 0,
      order_total_mismatch_count: 0,
    });
    expect(report.gst_summary.cgst_paise + report.gst_summary.sgst_paise).toBe(
      report.gst_summary.total_gst_paise
    );
    expect(
      report.gst_summary.taxable_sales_paise + report.gst_summary.total_gst_paise
    ).toBe(report.gst_summary.net_sales_paise);

    // Product performance: historical names, variants/add-ons rolled into line totals,
    // order-level discounts allocated proportionally (integer paise).
    expect(report.product_performance).toEqual([
      {
        menu_item_id: 'prod-y',
        product_name: 'Historic Product Y',
        quantity_sold: 3,
        gross_sales_paise: 17000,
        allocated_discount_paise: 1000,
        discounted_sales_paise: 16000,
        order_count: 2,
      },
      {
        menu_item_id: 'prod-x',
        product_name: 'Historic Product X',
        quantity_sold: 2,
        gross_sales_paise: 11000,
        allocated_discount_paise: 300,
        discounted_sales_paise: 10700,
        order_count: 2,
      },
    ]);
    expect(report.product_performance_totals).toEqual({
      quantity_sold: 5,
      gross_sales_paise: 28000,
      allocated_discount_paise: 1300,
      discounted_sales_paise: 26700,
    });
    // Product totals reconcile with finalized order gross, discount and taxable totals
    expect(report.product_performance_totals.gross_sales_paise).toBe(
      report.finalized_sales.gross_sales_paise
    );
    expect(report.product_performance_totals.allocated_discount_paise).toBe(
      report.finalized_sales.discount_paise
    );
    expect(report.product_performance_totals.discounted_sales_paise).toBe(
      report.finalized_sales.taxable_sales_paise
    );

    // Pending / rejected delayed offline orders are reported separately and excluded
    expect(report.pending_offline_review).toEqual({
      pending_count: 1,
      pending_total_paise: 5250,
      rejected_count: 1,
      rejected_total_paise: 3150,
      excluded_from_finalized_sales: true,
    });

    // Daily breakdown reconciles with period totals
    expect(report.daily_breakdown).toHaveLength(2);
    const dayOne = report.daily_breakdown.find((d) => d.business_date === '2026-12-01');
    const dayTwo = report.daily_breakdown.find((d) => d.business_date === '2026-12-02');
    expect(dayOne).toMatchObject({
      order_count: 2,
      gross_sales_paise: 25000,
      discount_paise: 1000,
      taxable_sales_paise: 24000,
      tax_paise: 1200,
      net_sales_paise: 25200,
      cash_paise: 10000,
      card_paise: 5250,
    });
    expect(dayTwo).toMatchObject({
      order_count: 1,
      gross_sales_paise: 3000,
      discount_paise: 300,
      taxable_sales_paise: 2700,
      tax_paise: 135,
      net_sales_paise: 2835,
      upi_paise: 2835,
    });
    const sumNet = report.daily_breakdown.reduce((sum, d) => sum + d.net_sales_paise, 0);
    const sumOrders = report.daily_breakdown.reduce((sum, d) => sum + d.order_count, 0);
    expect(sumNet).toBe(report.finalized_sales.net_sales_paise);
    expect(sumOrders).toBe(report.finalized_sales.order_count);

    // Category attribution is honestly reported as unavailable
    expect(report.category_performance.supported).toBe(false);
    expect(report.category_performance.reason).toMatch(/category/i);
  });

  it('2. Daily report for a single business date excludes other dates while reconciling', async () => {
    const report = await callReport(
      'authenticated',
      OWNER_1_ID,
      STORE_1_ID,
      '2026-12-01',
      '2026-12-01'
    );
    expect(report.finalized_sales.order_count).toBe(2);
    expect(report.finalized_sales.net_sales_paise).toBe(25200);
    expect(report.finalized_sales.average_order_value_paise).toBe(12600);
    expect(report.product_performance).toHaveLength(2);
    expect(report.product_performance_totals.discounted_sales_paise).toBe(24000);
    expect(report.payment_summary.split_payment_order_count).toBe(1);
    expect(report.payment_summary.payment_count).toBe(3);
  });

  it('3. Empty reporting periods return zero totals and empty arrays without errors', async () => {
    const report = await callReport(
      'authenticated',
      OWNER_1_ID,
      STORE_1_ID,
      '2026-11-01',
      '2026-11-30'
    );
    expect(report.finalized_sales.order_count).toBe(0);
    expect(report.finalized_sales.net_sales_paise).toBe(0);
    expect(report.finalized_sales.average_order_value_paise).toBe(0);
    expect(report.finalized_payments.total_collected_paise).toBe(0);
    expect(report.payment_summary.split_payment_order_count).toBe(0);
    expect(report.daily_breakdown).toEqual([]);
    expect(report.product_performance).toEqual([]);
    expect(report.product_performance_totals).toEqual({
      quantity_sold: 0,
      gross_sales_paise: 0,
      allocated_discount_paise: 0,
      discounted_sales_paise: 0,
    });
    expect(report.gst_summary.total_gst_paise).toBe(0);
  });

  it('4. Enforces active-owner authorization, store isolation, and date-range validation', async () => {
    // Staff cannot view Owner sales reports
    await setSession('authenticated', STAFF_1_ID);
    await expect(
      db.query(`SELECT public.get_owner_sales_report($1::uuid, '2026-12-01'::date, '2026-12-02'::date)`, [
        STORE_1_ID,
      ])
    ).rejects.toThrow(/Only an active owner/i);

    // Unauthenticated anon cannot execute the reporting RPC
    await setSession('anon');
    await expect(
      db.query(`SELECT public.get_owner_sales_report($1::uuid, '2026-12-01'::date, '2026-12-02'::date)`, [
        STORE_1_ID,
      ])
    ).rejects.toThrow(/permission denied|Authentication required/i);

    // Service role without an authenticated owner JWT cannot read reports
    await expect(
      callReport('service_role', '', STORE_1_ID, '2026-12-01', '2026-12-02')
    ).rejects.toThrow(/Authentication required/i);

    // Inactive owner cannot view reports
    await setSession('authenticated', INACTIVE_OWNER_ID);
    await expect(
      db.query(`SELECT public.get_owner_sales_report($1::uuid, '2026-12-01'::date, '2026-12-02'::date)`, [
        STORE_1_ID,
      ])
    ).rejects.toThrow(/Only an active owner/i);

    // Cross-store access is rejected
    await setSession('authenticated', OWNER_1_ID);
    await expect(
      db.query(`SELECT public.get_owner_sales_report($1::uuid, '2026-12-01'::date, '2026-12-02'::date)`, [
        STORE_2_ID,
      ])
    ).rejects.toThrow(/another store/i);

    // Store 2 owner sees zero Store 1 data (default NULL store resolves to own store)
    const store2Report = await callReport('authenticated', OWNER_2_ID, null, '2026-12-01', '2026-12-02');
    expect(store2Report.store_id).toBe(STORE_2_ID);
    expect(store2Report.finalized_sales.order_count).toBe(0);
    expect(store2Report.product_performance).toEqual([]);

    // Invalid date range and oversized range are rejected
    await setSession('authenticated', OWNER_1_ID);
    await expect(
      db.query(`SELECT public.get_owner_sales_report($1::uuid, '2026-12-02'::date, '2026-12-01'::date)`, [
        STORE_1_ID,
      ])
    ).rejects.toThrow(/cannot be earlier/i);
    await expect(
      db.query(`SELECT public.get_owner_sales_report($1::uuid, '2025-01-01'::date, '2026-12-31'::date)`, [
        STORE_1_ID,
      ])
    ).rejects.toThrow(/cannot exceed 366 days/i);
  });

  it('5. Allocates discount remainder across lines without exceeding tiny line totals', async () => {
    // Order with three 100-paise lines and a 299-paise discount (subtotal 300).
    // Proportional base is 99.66 paise per line (base 99, remainder 200). The
    // two largest-remainder lines (deterministic order_item_id tie-break) get +1,
    // so allocations are 100, 100 and 99 and sum exactly to the order discount.
    await setSession('postgres');
    await db.exec(`
      BEGIN;
      SELECT pg_catalog.set_config('app.checkout_rpc', 'true', true);

      INSERT INTO public.orders (
        id, store_id, terminal_id, cashier_id, billing_session_id, staff_member_id,
        token_terminal, token_seq, status, subtotal_paise, discount_paise,
        tax_paise, cgst_paise, sgst_paise, total_paise,
        client_completed_at, server_received_at, business_date
      ) VALUES (
        'd0000000-0000-4000-8000-000000000005', '${STORE_1_ID}', '${TERMINAL_1_ID}',
        '${STAFF_1_ID}', '${billingSessionId}', NULL,
        'T1', 5, 'COMPLETED', 300, 299, 0, 0, 0, 1,
        '2026-12-03T12:00:00+05:30'::timestamptz, '2026-12-03T12:00:01+05:30'::timestamptz,
        '2026-12-03'
      );

      INSERT INTO public.order_items (
        id, order_id, menu_item_id, product_name, variant_label, addon_label,
        quantity, unit_price_paise, addon_price_paise, total_price_paise
      ) VALUES
      ('f0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000005', 'prod-x', 'Penny A', NULL, NULL, 1, 100, 0, 100),
      ('f0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000005', 'prod-x', 'Penny B', NULL, NULL, 1, 100, 0, 100),
      ('f0000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000005', 'prod-x', 'Penny C', NULL, NULL, 1, 100, 0, 100);

      INSERT INTO public.payments (id, order_id, method, amount_paise, upi_utr, created_at) VALUES
      (gen_random_uuid(), 'd0000000-0000-4000-8000-000000000005', 'cash', 1, NULL, '2026-12-03T12:00:01+05:30'::timestamptz);

      SELECT pg_catalog.set_config('app.checkout_rpc', 'false', true);
      COMMIT;
    `);

    const report = await callReport(
      'authenticated',
      OWNER_1_ID,
      STORE_1_ID,
      '2026-12-03',
      '2026-12-03'
    );
    expect(report.finalized_sales.order_count).toBe(1);
    expect(report.finalized_sales.discount_paise).toBe(299);
    expect(report.product_performance_totals).toEqual({
      quantity_sold: 3,
      gross_sales_paise: 300,
      allocated_discount_paise: 299,
      discounted_sales_paise: 1,
    });
    const byName = Object.fromEntries(
      report.product_performance.map((row) => [row.product_name, row])
    );
    expect(byName['Penny A'].allocated_discount_paise).toBe(100);
    expect(byName['Penny B'].allocated_discount_paise).toBe(100);
    expect(byName['Penny C'].allocated_discount_paise).toBe(99);
  });

  it('5b. Handles zero discount, equal fractional remainders, max discount, and multi-row payments', async () => {
    await setSession('postgres');
    await db.exec(`
      BEGIN;
      SELECT pg_catalog.set_config('app.checkout_rpc', 'true', true);

      INSERT INTO public.orders (
        id, store_id, terminal_id, cashier_id, billing_session_id, staff_member_id,
        token_terminal, token_seq, status, subtotal_paise, discount_paise,
        tax_paise, cgst_paise, sgst_paise, total_paise,
        client_completed_at, server_received_at, business_date
      ) VALUES
      (
        'd1000000-0000-4000-8000-000000000020', '${STORE_1_ID}', '${TERMINAL_1_ID}',
        '${STAFF_1_ID}', '${billingSessionId}', NULL,
        'T1', 20, 'COMPLETED', 600, 200, 20, 10, 10, 420,
        '2026-12-04T12:00:00+05:30'::timestamptz, '2026-12-04T12:00:01+05:30'::timestamptz,
        '2026-12-04'
      ),
      (
        'd1000000-0000-4000-8000-000000000021', '${STORE_1_ID}', '${TERMINAL_1_ID}',
        '${STAFF_1_ID}', '${billingSessionId}', NULL,
        'T1', 21, 'COMPLETED', 5000, 0, 250, 125, 125, 5250,
        '2026-12-04T14:00:00+05:30'::timestamptz, '2026-12-04T14:00:01+05:30'::timestamptz,
        '2026-12-04'
      ),
      (
        'd1000000-0000-4000-8000-000000000022', '${STORE_1_ID}', '${TERMINAL_1_ID}',
        '${STAFF_1_ID}', '${billingSessionId}', NULL,
        'T1', 22, 'COMPLETED', 700, 700, 0, 0, 0, 0,
        '2026-12-05T12:00:00+05:30'::timestamptz, '2026-12-05T12:00:01+05:30'::timestamptz,
        '2026-12-05'
      );

      INSERT INTO public.order_items (
        id, order_id, menu_item_id, product_name, variant_label, addon_label,
        quantity, unit_price_paise, addon_price_paise, total_price_paise
      ) VALUES
      ('f1000000-0000-4000-8000-000000000201', 'd1000000-0000-4000-8000-000000000020', 'eq-a', 'Equal R A', NULL, NULL, 1, 200, 0, 200),
      ('f1000000-0000-4000-8000-000000000202', 'd1000000-0000-4000-8000-000000000020', 'eq-b', 'Equal R B', NULL, NULL, 1, 200, 0, 200),
      ('f1000000-0000-4000-8000-000000000203', 'd1000000-0000-4000-8000-000000000020', 'eq-c', 'Equal R C', NULL, NULL, 1, 200, 0, 200),
      ('f1000000-0000-4000-8000-000000000204', 'd1000000-0000-4000-8000-000000000021', 'zero-a', 'Single Zero', NULL, NULL, 1, 5000, 0, 5000),
      ('f1000000-0000-4000-8000-000000000205', 'd1000000-0000-4000-8000-000000000022', 'max-a', 'Max Disc A', NULL, NULL, 1, 400, 0, 400),
      ('f1000000-0000-4000-8000-000000000206', 'd1000000-0000-4000-8000-000000000022', 'max-b', 'Max Disc B', NULL, NULL, 1, 300, 0, 300);

      INSERT INTO public.payments (id, order_id, method, amount_paise, upi_utr, created_at) VALUES
      (gen_random_uuid(), 'd1000000-0000-4000-8000-000000000020', 'upi', 420, '411111111111', '2026-12-04T12:00:01+05:30'::timestamptz),
      (gen_random_uuid(), 'd1000000-0000-4000-8000-000000000021', 'cash', 5250, NULL, '2026-12-04T14:00:01+05:30'::timestamptz);

      SELECT pg_catalog.set_config('app.checkout_rpc', 'false', true);
      COMMIT;
    `);

    const report = await callReport(
      'authenticated',
      OWNER_1_ID,
      STORE_1_ID,
      '2026-12-04',
      '2026-12-05'
    );
    expect(report.finalized_sales).toEqual({
      order_count: 3,
      gross_sales_paise: 6300,
      discount_paise: 900,
      taxable_sales_paise: 5400,
      tax_paise: 270,
      cgst_paise: 135,
      sgst_paise: 135,
      net_sales_paise: 5670,
      average_order_value_paise: 1890,
    });
    expect(report.payment_summary.payment_count).toBe(2);
    expect(report.payment_summary.paid_order_count).toBe(2);
    expect(report.payment_summary.cash_paise).toBe(5250);
    expect(report.payment_summary.upi_paise).toBe(420);
    expect(report.payment_summary.total_collected_paise).toBe(5670);
    expect(report.payment_summary.collected_minus_net_paise).toBe(0);
    expect(report.payment_summary.split_payment_order_count).toBe(0);

    const byName = Object.fromEntries(
      report.product_performance.map((row) => [row.product_name, row])
    );
    expect(byName['Equal R A']).toMatchObject({
      allocated_discount_paise: 67,
      discounted_sales_paise: 133,
    });
    expect(byName['Equal R B']).toMatchObject({
      allocated_discount_paise: 67,
      discounted_sales_paise: 133,
    });
    expect(byName['Equal R C']).toMatchObject({
      allocated_discount_paise: 66,
      discounted_sales_paise: 134,
    });
    expect(byName['Single Zero']).toMatchObject({
      quantity_sold: 1,
      gross_sales_paise: 5000,
      allocated_discount_paise: 0,
      discounted_sales_paise: 5000,
    });
    expect(byName['Max Disc A']).toMatchObject({
      allocated_discount_paise: 400,
      discounted_sales_paise: 0,
    });
    expect(byName['Max Disc B']).toMatchObject({
      allocated_discount_paise: 300,
      discounted_sales_paise: 0,
    });
    expect(report.product_performance_totals).toEqual({
      quantity_sold: 6,
      gross_sales_paise: 6300,
      allocated_discount_paise: 900,
      discounted_sales_paise: 5400,
    });
    expect(report.gst_summary.tax_split_mismatch_count).toBe(0);
    expect(report.gst_summary.order_total_mismatch_count).toBe(0);
  });

  it('6. Includes an approved offline order exactly once while pending/rejected stay excluded', async () => {
    const APPROVED_OFFLINE_ID = 'e0000000-0000-4000-8000-000000000003';
    await setSession('postgres');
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
       ) VALUES (
         $1, $2, $3, $4, $5, NULL,
         'T1', NULL, 10000, 0, 0,
         500, 250, 250, 10500, $6::jsonb, $7::jsonb,
         '2026-12-02T10:00:00+05:30'::timestamptz, true,
         '2026-12-02', '2026-12-02', '2026-12-02', true,
         'OFFLINE_NO_LIVE_AUTH', '2026-12-02T10:05:00+05:30'::timestamptz, 'PENDING_REVIEW',
         '2026-12-02T10:05:00+05:30'::timestamptz, '2026-12-02T10:05:00+05:30'::timestamptz
       )`,
      [
        APPROVED_OFFLINE_ID,
        STORE_1_ID,
        TERMINAL_1_ID,
        billingSessionId,
        STAFF_1_ID,
        JSON.stringify([
          {
            menu_item_id: 'prod-x',
            product_name: 'Approved Offline Product',
            variant_label: null,
            addon_label: null,
            quantity: 1,
            unit_price_paise: 10000,
            addon_price_paise: 0,
            total_price_paise: 10000,
          },
        ]),
        JSON.stringify([{ method: 'cash', amount_paise: 10500, upi_utr: null }]),
      ]
    );
    await db.query(`SELECT pg_catalog.set_config('app.delayed_order_rpc', 'false', true)`);
    await db.query('COMMIT');

    // Before approval it is excluded from finalized sales.
    const before = await callReport(
      'authenticated',
      OWNER_1_ID,
      STORE_1_ID,
      '2026-12-01',
      '2026-12-02'
    );
    expect(before.finalized_sales.order_count).toBe(3);
    expect(before.pending_offline_review.pending_count).toBe(2);

    await setSession('authenticated', OWNER_1_ID);
    const approve = await db.query<{ res: { review_status: string; order_id: string } }>(
      `SELECT public.review_delayed_offline_order($1, 'APPROVED', NULL, 'SERVER_RECEIVED_DATE', NULL) AS res`,
      [APPROVED_OFFLINE_ID]
    );
    expect(approve.rows[0].res.review_status).toBe('APPROVED');
    expect(approve.rows[0].res.order_id).toBe(APPROVED_OFFLINE_ID);

    // Repeated approval is idempotent and must not create a duplicate order.
    const approveAgain = await db.query<{ res: { review_status: string; order_id: string } }>(
      `SELECT public.review_delayed_offline_order($1, 'APPROVED', NULL, 'SERVER_RECEIVED_DATE', NULL) AS res`,
      [APPROVED_OFFLINE_ID]
    );
    expect(approveAgain.rows[0].res.review_status).toBe('APPROVED');
    expect(approveAgain.rows[0].res.order_id).toBe(APPROVED_OFFLINE_ID);

    const report = await callReport(
      'authenticated',
      OWNER_1_ID,
      STORE_1_ID,
      '2026-12-01',
      '2026-12-02'
    );
    expect(report.finalized_sales).toEqual({
      order_count: 4,
      gross_sales_paise: 38000,
      discount_paise: 1300,
      taxable_sales_paise: 36700,
      tax_paise: 1835,
      cgst_paise: 918,
      sgst_paise: 917,
      net_sales_paise: 38535,
      average_order_value_paise: 9634,
    });
    expect(report.payment_summary.payment_count).toBe(5);
    expect(report.payment_summary.cash_paise).toBe(20500);
    expect(report.payment_summary.total_collected_paise).toBe(38535);
    expect(report.pending_offline_review).toEqual({
      pending_count: 1,
      pending_total_paise: 5250,
      rejected_count: 1,
      rejected_total_paise: 3150,
      excluded_from_finalized_sales: true,
    });
    const approvedProduct = report.product_performance.find(
      (row) => row.product_name === 'Approved Offline Product'
    );
    expect(approvedProduct).toEqual({
      menu_item_id: 'prod-x',
      product_name: 'Approved Offline Product',
      quantity_sold: 1,
      gross_sales_paise: 10000,
      allocated_discount_paise: 0,
      discounted_sales_paise: 10000,
      order_count: 1,
    });
    expect(report.product_performance_totals).toEqual({
      quantity_sold: 6,
      gross_sales_paise: 38000,
      allocated_discount_paise: 1300,
      discounted_sales_paise: 36700,
    });
  });

  it('7. Reporting leaves existing daily closure / Z-report functions intact and rollback drops only Migration 22 functions', async () => {
    await setSession('postgres');
    const before = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'get_owner_sales_report',
           'compute_product_performance_for_range_internal',
           'get_finalized_sales_summary',
           'compute_business_day_financials',
           'get_business_day_overview',
           'close_business_day',
           'generate_business_day_z_report_internal'
         )`
    );
    expect(Number(before.rows[0].cnt)).toBe(7);

    await db.exec(loadRollback('20261222000022_owner_sales_reporting_rollback.sql'));

    const after = await db.query<{ proname: string }>(
      `SELECT p.proname
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'get_owner_sales_report',
           'compute_product_performance_for_range_internal',
           'get_finalized_sales_summary',
           'compute_business_day_financials',
           'get_business_day_overview',
           'close_business_day',
           'generate_business_day_z_report_internal'
         )
       ORDER BY p.proname`
    );
    const names = after.rows.map((r) => r.proname);
    expect(names).not.toContain('get_owner_sales_report');
    expect(names).not.toContain('compute_product_performance_for_range_internal');
    expect(names).toContain('get_finalized_sales_summary');
    expect(names).toContain('compute_business_day_financials');
    expect(names).toContain('get_business_day_overview');
    expect(names).toContain('close_business_day');
    expect(names).toContain('generate_business_day_z_report_internal');
  });
});
