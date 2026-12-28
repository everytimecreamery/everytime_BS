import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { hashSessionToken } from '@/lib/auth/staff-session';

describe('Phase 2 Tasks 1 & 2 — Server-Side Universal & Hot Chocolate Variant Validation (Isolated PostgreSQL, Migrations 00–14)', () => {
  let db: PGlite;

  const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
  const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
  const OWNER_USER_ID = '11111111-1111-1111-1111-111111111111';
  const SUPABASE_STAFF_ID = '22222222-2222-2222-2222-222222222222';

  let staffMemberId: string;
  let staffTokenHash: string;
  let activeSessionId: string;

  const cleanSql = (sql: string) =>
    sql
      .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
      .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
      .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');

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
      '20261201000014_hot_chocolate_variants.sql',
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

    // Create active employee + PIN session + active billing session
    await setSession('service_role');
    const smRes = await db.query<{ id: string }>(`
      INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active, pin_hash)
      VALUES ('${STORE_1_ID}', 'Asha Counter', 'EMP-01', true, 'test-hash')
      RETURNING id;
    `);
    staffMemberId = smRes.rows[0].id;

    const rawToken = 'variant-test-staff-session-token';
    staffTokenHash = await hashSessionToken(rawToken);
    await db.exec(`
      INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
      VALUES ('${staffMemberId}', '${STORE_1_ID}', '${staffTokenHash}', now() + INTERVAL '8 hours');
    `);

    // Configure multi-category variants (thickshakes, sundaes, waffle, custom category)
    await setSession('authenticated', OWNER_USER_ID);
    await db.exec(`
      INSERT INTO public.categories (id, label, icon_name, sort_order, is_active, is_archived)
      VALUES ('specialty_drinks', 'Specialty Drinks', 'Sparkles', 9, true, false)
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.menu_items (id, category_id, name, base_price_paise, interaction_type, is_available, is_archived)
      VALUES ('drink-matcha-latte', 'specialty_drinks', 'Iced Matcha Latte', 15900, 'gelato_sizes', true, false)
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.menu_variants (id, menu_item_id, label, price_paise, volume_ml, is_archived) VALUES
        ('shake-belgian-small', 'shake-belgian-choc', 'Small', 14900, 250, false),
        ('shake-belgian-large', 'shake-belgian-choc', 'Large', 24900, 500, false),
        ('shake-belgian-archived', 'shake-belgian-choc', 'Jumbo Old', 34900, 750, true),
        ('sundae-brownie-reg', 'sundae-brownie-blast', 'Regular', 17900, NULL, false),
        ('sundae-brownie-grande', 'sundae-brownie-blast', 'Grande', 25900, NULL, false),
        ('waffle-nutella-half', 'waffle-nutella-bliss', 'Half', 12900, NULL, false),
        ('waffle-nutella-full', 'waffle-nutella-bliss', 'Full', 18900, NULL, false),
        ('matcha-oat', 'drink-matcha-latte', 'Oat Milk', 18900, 300, false),
        ('matcha-regular', 'drink-matcha-latte', 'Regular Milk', 15900, 300, false)
      ON CONFLICT (id) DO NOTHING;
    `);

    // Start manual billing session
    const sessRes = await db.query<{ sess: { session_id: string } }>(`
      SELECT public.start_billing_session('${STORE_1_ID}', '${TERMINAL_1_ID}', '${staffMemberId}') AS sess;
    `);
    activeSessionId = sessRes.rows[0].sess.session_id;
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('1. Validates and persists variants across thickshakes, sundaes, waffles (+add-on), custom categories, and variantless items via complete_pos_checkout', async () => {
    await setSession('authenticated', SUPABASE_STAFF_ID);
    const orderId = crypto.randomUUID();

    // Line 1: Thickshake Large (24900)
    // Line 2: Sundae Grande (25900)
    // Line 3: Waffle Full (18900) + Vanilla Scoop (6000) = 24900
    // Line 4: Specialty Drink Oat Milk (18900)
    // Line 5: Variantless Extra Wafer Cone (1500)
    // Subtotal = 24900 + 25900 + 24900 + 18900 + 1500 = 96100
    // 5% GST = (96100 * 500 + 5000) / 10000 = 4805 (CGST 2403, SGST 2402)
    // Total = 100905
    const res = await db.query<{
      checkout: {
        subtotal_paise: number;
        tax_paise: number;
        cgst_paise: number;
        sgst_paise: number;
        total_paise: number;
      };
    }>(`
      SELECT public.complete_pos_checkout(
        '${orderId}',
        '${TERMINAL_1_ID}',
        'T1',
        1,
        '[
          {"menu_item_id":"shake-belgian-choc","variant_id":"shake-belgian-large","quantity":1,"expected_unit_price_paise":24900},
          {"menu_item_id":"sundae-brownie-blast","variant_id":"sundae-brownie-grande","quantity":1,"expected_unit_price_paise":25900},
          {"menu_item_id":"waffle-nutella-bliss","variant_id":"waffle-nutella-full","addon_id":"scoop-vanilla","quantity":1,"expected_unit_price_paise":24900},
          {"menu_item_id":"drink-matcha-latte","variant_id":"matcha-oat","quantity":1,"expected_unit_price_paise":18900},
          {"menu_item_id":"extra-wafer-cone","quantity":1,"expected_unit_price_paise":1500}
        ]'::jsonb,
        0, NULL, NULL,
        '[{"method":"upi","amount_paise":100905}]'::jsonb,
        now(), NULL, '${SUPABASE_STAFF_ID}',
        96100, 100905,
        '${staffMemberId}',
        '${activeSessionId}'
      ) AS checkout;
    `);

    const checkout = res.rows[0].checkout;
    expect(Number(checkout.subtotal_paise)).toBe(96100);
    expect(Number(checkout.tax_paise)).toBe(4805);
    expect(Number(checkout.cgst_paise)).toBe(2403);
    expect(Number(checkout.sgst_paise)).toBe(2402);
    expect(Number(checkout.total_paise)).toBe(100905);

    const rows = await db.query<any>(`
      SELECT menu_item_id, variant_label, addon_label, unit_price_paise, addon_price_paise, total_price_paise
      FROM public.order_items
      WHERE order_id = '${orderId}'
      ORDER BY menu_item_id;
    `);
    expect(rows.rows).toHaveLength(5);
    expect(rows.rows.find((r) => r.menu_item_id === 'shake-belgian-choc')).toMatchObject({
      variant_label: 'Large',
      unit_price_paise: 24900,
    });
    expect(rows.rows.find((r) => r.menu_item_id === 'sundae-brownie-blast')).toMatchObject({
      variant_label: 'Grande',
      unit_price_paise: 25900,
    });
    expect(rows.rows.find((r) => r.menu_item_id === 'waffle-nutella-bliss')).toMatchObject({
      variant_label: 'Full',
      addon_label: 'Vanilla Scoop',
      unit_price_paise: 18900,
      addon_price_paise: 6000,
      total_price_paise: 24900,
    });
    expect(rows.rows.find((r) => r.menu_item_id === 'drink-matcha-latte')).toMatchObject({
      variant_label: 'Oat Milk',
      unit_price_paise: 18900,
    });
    expect(rows.rows.find((r) => r.menu_item_id === 'extra-wafer-cone')).toMatchObject({
      variant_label: null,
      unit_price_paise: 1500,
    });
  });

  it('2. Validates multi-category variants identically through PIN-authenticated complete_pos_checkout_as_staff', async () => {
    await setSession('service_role');
    const orderId = crypto.randomUUID();

    // Thickshake Small (14900) + Sundae Regular (17900) = 32800; 5% tax = 1640; total = 34440
    const res = await db.query<{
      checkout: {
        subtotal_paise: number;
        tax_paise: number;
        cgst_paise: number;
        sgst_paise: number;
        total_paise: number;
      };
    }>(`
      SELECT public.complete_pos_checkout_as_staff(
        '${staffTokenHash}',
        '${orderId}',
        '${TERMINAL_1_ID}',
        'T1',
        2,
        '[
          {"menu_item_id":"shake-belgian-choc","variant_id":"shake-belgian-small","quantity":1,"expected_unit_price_paise":14900},
          {"menu_item_id":"sundae-brownie-blast","variant_id":"sundae-brownie-reg","quantity":1,"expected_unit_price_paise":17900}
        ]'::jsonb,
        0, NULL, NULL,
        '[{"method":"cash","amount_paise":34440}]'::jsonb,
        now(), NULL,
        32800, 34440,
        '${staffMemberId}',
        '${activeSessionId}'
      ) AS checkout;
    `);

    expect(Number(res.rows[0].checkout.subtotal_paise)).toBe(32800);
    expect(Number(res.rows[0].checkout.total_paise)).toBe(34440);
  });

  it('3. Rejects missing variant, cross-product variant, archived variant, unexpected variant, and tampered variant price', async () => {
    await setSession('authenticated', SUPABASE_STAFF_ID);

    // 3A. Missing variant on product that has active variants
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 10,
          '[{"menu_item_id":"shake-belgian-choc","quantity":1,"expected_unit_price_paise":14900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":15645}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          14900, 15645, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/Variant selection is required/i);

    // 3B. Cross-product variant ID (Sundae variant submitted for Thickshake)
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 11,
          '[{"menu_item_id":"shake-belgian-choc","variant_id":"sundae-brownie-reg","quantity":1,"expected_unit_price_paise":17900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":18795}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          17900, 18795, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/belongs to a different menu item/i);

    // 3C. Archived variant rejected
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 12,
          '[{"menu_item_id":"shake-belgian-choc","variant_id":"shake-belgian-archived","quantity":1,"expected_unit_price_paise":34900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":36645}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          34900, 36645, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/is archived/i);

    // 3D. Bogus variant submitted on a variantless product
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 13,
          '[{"menu_item_id":"extra-wafer-cone","variant_id":"non-existent","quantity":1,"expected_unit_price_paise":1500}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":1575}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          1500, 1575, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/not found or archived/i);

    // 3E. Tampered price for valid variant rejected (Large is 24900, client sends 14900)
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 14,
          '[{"menu_item_id":"shake-belgian-choc","variant_id":"shake-belgian-large","quantity":1,"expected_unit_price_paise":14900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":15645}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          14900, 15645, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/Price manipulation rejected/i);
  });

  it('4. Migration 14 configures Option B Hot Chocolate products idempotently without modifying unrelated products or creating duplicates', async () => {
    await setSession('postgres');

    // Verify both existing Hot Chocolate products preserved their IDs, names, availability, and archive status
    const itemsRes = await db.query<Record<string, unknown>>(`
      SELECT id, category_id, name, base_price_paise, interaction_type, is_available, is_archived, is_premium
      FROM public.menu_items
      WHERE id IN ('hot-choc-classic', 'hot-choc-hazelnut')
      ORDER BY id;
    `);
    expect(itemsRes.rows).toHaveLength(2);
    expect(itemsRes.rows[0]).toMatchObject({
      id: 'hot-choc-classic',
      category_id: 'hot_chocolate',
      name: 'Classic Thick Hot Chocolate',
      base_price_paise: 7900,
      interaction_type: 'hot_chocolate_options',
      is_available: true,
      is_archived: false,
      is_premium: false,
    });
    expect(itemsRes.rows[1]).toMatchObject({
      id: 'hot-choc-hazelnut',
      category_id: 'hot_chocolate',
      name: 'Hazelnut Hot Chocolate',
      base_price_paise: 7900,
      interaction_type: 'hot_chocolate_options',
      is_available: true,
      is_archived: false,
      is_premium: true,
    });

    // Verify exactly two active variants per product with exact integer paise prices
    const variantsRes = await db.query<Record<string, unknown>>(`
      SELECT id, menu_item_id, label, price_paise, is_archived
      FROM public.menu_variants
      WHERE menu_item_id IN ('hot-choc-classic', 'hot-choc-hazelnut')
        AND is_archived = false
      ORDER BY menu_item_id, price_paise;
    `);
    expect(variantsRes.rows).toEqual([
      {
        id: 'hot-choc-classic-small',
        menu_item_id: 'hot-choc-classic',
        label: 'Small',
        price_paise: 7900,
        is_archived: false,
      },
      {
        id: 'hot-choc-classic-large',
        menu_item_id: 'hot-choc-classic',
        label: 'Large',
        price_paise: 14900,
        is_archived: false,
      },
      {
        id: 'hot-choc-hazelnut-small',
        menu_item_id: 'hot-choc-hazelnut',
        label: 'Small',
        price_paise: 7900,
        is_archived: false,
      },
      {
        id: 'hot-choc-hazelnut-large',
        menu_item_id: 'hot-choc-hazelnut',
        label: 'Large',
        price_paise: 14900,
        is_archived: false,
      },
    ]);

    // Verify unrelated product remains untouched
    const unrelatedRes = await db.query<Record<string, unknown>>(`
      SELECT id, name, base_price_paise, interaction_type
      FROM public.menu_items
      WHERE id = 'sundae-hot-choc-fudge';
    `);
    expect(unrelatedRes.rows[0]).toMatchObject({
      id: 'sundae-hot-choc-fudge',
      name: 'Hot Chocolate Fudge',
      base_price_paise: 14900,
      interaction_type: 'direct',
    });

    // Re-running Migration 14 must be idempotent and produce zero duplicate variants
    const migration14Sql = cleanSql(
      fs.readFileSync(
        path.join(process.cwd(), 'supabase/migrations', '20261201000014_hot_chocolate_variants.sql'),
        'utf-8'
      )
    );
    await db.exec(migration14Sql);

    const afterRerun = await db.query<{ is_archived: boolean }>(`
      SELECT id, menu_item_id, label, price_paise, is_archived
      FROM public.menu_variants
      WHERE menu_item_id IN ('hot-choc-classic', 'hot-choc-hazelnut')
      ORDER BY menu_item_id, price_paise;
    `);
    expect(afterRerun.rows).toHaveLength(4);
    expect(afterRerun.rows.every((r) => r.is_archived === false)).toBe(true);
  });

  it('5. Server checkout validates all four Option B Hot Chocolate combinations with unchanged 5% GST and rejects invalid variant/product pairings', async () => {
    await setSession('authenticated', SUPABASE_STAFF_ID);
    const orderId = crypto.randomUUID();

    // All 4 combinations:
    // Classic Small (7900) + Classic Large (14900) + Hazelnut Small (7900) + Hazelnut Large (14900) = 45600
    // 5% GST = (45600 * 500 + 5000) / 10000 = 2280 (CGST 1140 + SGST 1140)
    // Total = 47880
    const res = await db.query<{
      checkout: {
        subtotal_paise: number;
        tax_paise: number;
        cgst_paise: number;
        sgst_paise: number;
        total_paise: number;
      };
    }>(`
      SELECT public.complete_pos_checkout(
        '${orderId}',
        '${TERMINAL_1_ID}',
        'T1',
        20,
        '[
          {"menu_item_id":"hot-choc-classic","variant_id":"hot-choc-classic-small","quantity":1,"expected_unit_price_paise":7900},
          {"menu_item_id":"hot-choc-classic","variant_id":"hot-choc-classic-large","quantity":1,"expected_unit_price_paise":14900},
          {"menu_item_id":"hot-choc-hazelnut","variant_id":"hot-choc-hazelnut-small","quantity":1,"expected_unit_price_paise":7900},
          {"menu_item_id":"hot-choc-hazelnut","variant_id":"hot-choc-hazelnut-large","quantity":1,"expected_unit_price_paise":14900}
        ]'::jsonb,
        0, NULL, NULL,
        '[{"method":"upi","amount_paise":47880}]'::jsonb,
        now(), NULL, '${SUPABASE_STAFF_ID}',
        45600, 47880,
        '${staffMemberId}',
        '${activeSessionId}'
      ) AS checkout;
    `);

    const checkout = res.rows[0].checkout;
    expect(Number(checkout.subtotal_paise)).toBe(45600);
    expect(Number(checkout.tax_paise)).toBe(2280);
    expect(Number(checkout.cgst_paise)).toBe(1140);
    expect(Number(checkout.sgst_paise)).toBe(1140);
    expect(Number(checkout.total_paise)).toBe(47880);

    const savedItems = await db.query<Record<string, unknown>>(`
      SELECT menu_item_id, product_name, variant_label, unit_price_paise, total_price_paise
      FROM public.order_items
      WHERE order_id = '${orderId}'
      ORDER BY menu_item_id, unit_price_paise;
    `);
    expect(savedItems.rows).toEqual([
      {
        menu_item_id: 'hot-choc-classic',
        product_name: 'Classic Thick Hot Chocolate',
        variant_label: 'Small',
        unit_price_paise: 7900,
        total_price_paise: 7900,
      },
      {
        menu_item_id: 'hot-choc-classic',
        product_name: 'Classic Thick Hot Chocolate',
        variant_label: 'Large',
        unit_price_paise: 14900,
        total_price_paise: 14900,
      },
      {
        menu_item_id: 'hot-choc-hazelnut',
        product_name: 'Hazelnut Hot Chocolate',
        variant_label: 'Small',
        unit_price_paise: 7900,
        total_price_paise: 7900,
      },
      {
        menu_item_id: 'hot-choc-hazelnut',
        product_name: 'Hazelnut Hot Chocolate',
        variant_label: 'Large',
        unit_price_paise: 14900,
        total_price_paise: 14900,
      },
    ]);

    // 5A. Reject cross-product variant: Classic Thick paired with Hazelnut's Small variant ID
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 21,
          '[{"menu_item_id":"hot-choc-classic","variant_id":"hot-choc-hazelnut-small","quantity":1,"expected_unit_price_paise":7900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":8295}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          7900, 8295, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/belongs to a different menu item/i);

    // 5B. Reject cross-product variant: Hazelnut paired with Classic's Large variant ID
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 22,
          '[{"menu_item_id":"hot-choc-hazelnut","variant_id":"hot-choc-classic-large","quantity":1,"expected_unit_price_paise":14900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":15645}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          14900, 15645, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/belongs to a different menu item/i);

    // 5C. Reject missing variant on Hot Chocolate product
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 23,
          '[{"menu_item_id":"hot-choc-classic","quantity":1,"expected_unit_price_paise":7900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":8295}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          7900, 8295, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/Variant selection is required/i);

    // 5D. Reject tampered variant price (Large 14900 submitted as 7900)
    await expect(
      db.query(`
        SELECT public.complete_pos_checkout(
          '${crypto.randomUUID()}', '${TERMINAL_1_ID}', 'T1', 24,
          '[{"menu_item_id":"hot-choc-hazelnut","variant_id":"hot-choc-hazelnut-large","quantity":1,"expected_unit_price_paise":7900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":8295}]'::jsonb,
          now(), NULL, '${SUPABASE_STAFF_ID}',
          7900, 8295, '${staffMemberId}', '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/Price manipulation rejected/i);

    // 5E. PIN-authenticated checkout also accepts valid Hot Chocolate variants and rejects cross-product pairings
    await setSession('service_role');
    const pinOrderId = crypto.randomUUID();
    const pinRes = await db.query<{
      checkout: {
        subtotal_paise: number;
        tax_paise: number;
        cgst_paise: number;
        sgst_paise: number;
        total_paise: number;
      };
    }>(`
      SELECT public.complete_pos_checkout_as_staff(
        '${staffTokenHash}',
        '${pinOrderId}',
        '${TERMINAL_1_ID}',
        'T1',
        25,
        '[
          {"menu_item_id":"hot-choc-classic","variant_id":"hot-choc-classic-small","quantity":1,"expected_unit_price_paise":7900},
          {"menu_item_id":"hot-choc-hazelnut","variant_id":"hot-choc-hazelnut-large","quantity":1,"expected_unit_price_paise":14900}
        ]'::jsonb,
        0, NULL, NULL,
        '[{"method":"cash","amount_paise":23940}]'::jsonb,
        now(), NULL,
        22800, 23940,
        '${staffMemberId}',
        '${activeSessionId}'
      ) AS checkout;
    `);
    expect(Number(pinRes.rows[0].checkout.subtotal_paise)).toBe(22800);
    expect(Number(pinRes.rows[0].checkout.tax_paise)).toBe(1140);
    expect(Number(pinRes.rows[0].checkout.total_paise)).toBe(23940);

    await expect(
      db.query(`
        SELECT public.complete_pos_checkout_as_staff(
          '${staffTokenHash}',
          '${crypto.randomUUID()}',
          '${TERMINAL_1_ID}',
          'T1',
          26,
          '[{"menu_item_id":"hot-choc-classic","variant_id":"hot-choc-hazelnut-large","quantity":1,"expected_unit_price_paise":14900}]'::jsonb,
          0, NULL, NULL,
          '[{"method":"cash","amount_paise":15645}]'::jsonb,
          now(), NULL,
          14900, 15645,
          '${staffMemberId}',
          '${activeSessionId}'
        );
      `)
    ).rejects.toThrow(/not found or archived/i);
  });
});
