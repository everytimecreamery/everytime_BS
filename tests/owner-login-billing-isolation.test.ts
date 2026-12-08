import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { hashPin } from '@/lib/auth/pin';
import { STAFF_SESSION_COOKIE_NAME } from '@/lib/auth/staff-session';

// Shared in-memory cookie jar simulating Next.js browser cookies across requests
const cookieJar = new Map<string, string>();
const mockCookieStore = {
  get: (name: string) => {
    const val = cookieJar.get(name);
    return val !== undefined ? { name, value: val } : undefined;
  },
  getAll: () =>
    Array.from(cookieJar.entries()).map(([name, value]) => ({ name, value })),
  set: (name: string, value: string, options?: { maxAge?: number }) => {
    if (options?.maxAge === 0 || value === '') {
      cookieJar.delete(name);
    } else {
      cookieJar.set(name, value);
    }
  },
  delete: (name: string) => {
    cookieJar.delete(name);
  },
};

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => mockCookieStore),
  headers: vi.fn(async () => new Headers()),
}));

const mockRedirect = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
vi.mock('next/navigation', () => ({
  redirect: (url: string) => mockRedirect(url),
}));

const OWNER_1_ID = '11111111-1111-1111-1111-111111111111';
const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';

let db: PGlite;
let activeSupabaseUserId: string | null = null;

async function setDbSession(
  role: 'postgres' | 'service_role' | 'authenticated' | 'anon',
  uid = ''
) {
  await db.exec(`
    SET ROLE ${role};
    SET request.jwt.claim.sub = '${uid}';
    SET request.jwt.claim.role = '${role === 'postgres' ? '' : role}';
  `);
}

function buildPgQueryAdapter(mode: 'ssr' | 'admin') {
  async function withRole<T>(fn: () => Promise<T>): Promise<T> {
    if (mode === 'admin') {
      await setDbSession('service_role');
    } else if (activeSupabaseUserId) {
      await setDbSession('authenticated', activeSupabaseUserId);
    } else {
      await setDbSession('anon');
    }
    return fn();
  }

  return {
    auth: {
      getUser: async (_accessToken?: string) => ({
        data: {
          user: activeSupabaseUserId
            ? { id: activeSupabaseUserId, email: 'owner@everytimecreamery.com' }
            : null,
        },
        error: null,
      }),
      getSession: async () => ({
        data: {
          session: activeSupabaseUserId
            ? {
                access_token: 'mock-owner-jwt',
                expires_at: Math.floor(Date.now() / 1000) + 3600,
                user: { id: activeSupabaseUserId, email: 'owner@everytimecreamery.com' },
              }
            : null,
        },
        error: null,
      }),
      signInWithPassword: async ({
        email,
        password,
      }: {
        email: string;
        password: string;
      }) => {
        if (
          email === 'owner@everytimecreamery.com' &&
          password === 'OwnerSecret123!'
        ) {
          activeSupabaseUserId = OWNER_1_ID;
          return {
            data: { user: { id: OWNER_1_ID, email } },
            error: null,
          };
        }
        return {
          data: { user: null },
          error: { message: 'Invalid login credentials' },
        };
      },
      signOut: async () => {
        activeSupabaseUserId = null;
        return { error: null };
      },
    },

    rpc: async (fnName: string, args: Record<string, unknown> = {}) => {
      return withRole(async () => {
        try {
          let res: { rows: Array<{ res: unknown }> };
          switch (fnName) {
            case 'create_staff_auth_session':
              res = await db.query(
                `SELECT public.create_staff_auth_session($1, $2, $3, $4, $5, $6) AS res`,
                [
                  args.p_staff_member_id,
                  args.p_store_id,
                  args.p_token_hash,
                  args.p_expires_at,
                  args.p_ip_address ?? null,
                  args.p_user_agent ?? null,
                ]
              );
              break;
            case 'verify_staff_session_token':
              res = await db.query(
                `SELECT public.verify_staff_session_token($1) AS res`,
                [args.p_session_token_hash]
              );
              break;
            case 'ensure_active_billing_session_as_staff':
              res = await db.query(
                `SELECT public.ensure_active_billing_session_as_staff($1, $2) AS res`,
                [args.p_session_token_hash, args.p_terminal_id ?? null]
              );
              break;
            case 'ensure_active_billing_session':
              res = await db.query(
                `SELECT public.ensure_active_billing_session($1, $2, $3) AS res`,
                [
                  args.p_store_id,
                  args.p_terminal_id ?? null,
                  args.p_staff_member_id ?? null,
                ]
              );
              break;
            case 'logout_staff_session':
              res = await db.query(
                `SELECT public.logout_staff_session($1, $2, $3, $4) AS res`,
                [
                  args.p_session_token_hash,
                  args.p_revoked_reason ?? 'USER_LOGOUT',
                  args.p_stop_reason ?? 'Staff logout',
                  args.p_terminal_id ?? null,
                ]
              );
              break;
            case 'stop_billing_session':
              res = await db.query(
                `SELECT public.stop_billing_session($1, $2) AS res`,
                [args.p_session_id, args.p_stop_reason ?? null]
              );
              break;
            case 'open_business_day':
              res = await db.query(
                `SELECT public.open_business_day($1, $2, $3, $4) AS res`,
                [
                  args.p_store_id,
                  args.p_business_date ?? null,
                  args.p_opening_float_paise ?? 0,
                  args.p_notes ?? null,
                ]
              );
              break;
            case 'close_business_day_and_stop_billing':
              res = await db.query(
                `SELECT public.close_business_day_and_stop_billing($1, $2, $3, $4) AS res`,
                [
                  args.p_business_day_id,
                  args.p_closing_notes ?? null,
                  args.p_acknowledge_unresolved ?? false,
                  args.p_stop_reason ?? null,
                ]
              );
              break;
            default:
              return {
                data: null,
                error: { message: `Unmocked RPC: ${fnName}` },
              };
          }
          return { data: res.rows[0]?.res ?? null, error: null };
        } catch (err: unknown) {
          return {
            data: null,
            error: {
              message: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });
    },

    from: (table: string) => {
      const filters: Array<{ op: 'eq' | 'in' | 'is' | 'gte'; col: string; val: unknown }> = [];
      let selectCols = '*';
      let selectOpts: { count?: string; head?: boolean } | undefined;
      let orderBy: { col: string; asc: boolean } | null = null;
      let limitVal: number | null = null;
      let opType: 'select' | 'update' | 'insert' = 'select';
      let updatePayload: Record<string, unknown> = {};
      let insertPayload: Record<string, unknown> | null = null;
      let singleMode: 'none' | 'maybeSingle' | 'single' = 'none';

      const execute = async () =>
        withRole(async () => {
          try {
            if (opType === 'insert' && insertPayload) {
              const keys = Object.keys(insertPayload);
              const vals = Object.values(insertPayload);
              const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
              await db.query(
                `INSERT INTO public.${table} (${keys.join(', ')}) VALUES (${placeholders})`,
                vals
              );
              return { data: null, error: null };
            }

            const params: unknown[] = [];
            const whereClauses: string[] = [];
            for (const f of filters) {
              if (f.op === 'eq') {
                params.push(f.val);
                whereClauses.push(`${f.col} = $${params.length}`);
              } else if (f.op === 'gte') {
                params.push(f.val);
                whereClauses.push(`${f.col} >= $${params.length}`);
              } else if (f.op === 'is') {
                if (f.val === null) {
                  whereClauses.push(`${f.col} IS NULL`);
                } else {
                  params.push(f.val);
                  whereClauses.push(`${f.col} IS $${params.length}`);
                }
              } else if (f.op === 'in') {
                const arr = Array.isArray(f.val) ? f.val : [];
                if (arr.length === 0) {
                  whereClauses.push('FALSE');
                } else {
                  params.push(arr);
                  whereClauses.push(`${f.col} = ANY($${params.length})`);
                }
              }
            }
            const whereSql =
              whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

            if (opType === 'update') {
              const setClauses: string[] = [];
              for (const [k, v] of Object.entries(updatePayload)) {
                params.push(v);
                setClauses.push(`${k} = $${params.length}`);
              }
              await db.query(
                `UPDATE public.${table} SET ${setClauses.join(', ')} ${whereSql}`,
                params
              );
              return { data: null, error: null };
            }

            if (selectOpts?.head && selectOpts?.count === 'exact') {
              const res = await db.query<{ cnt: string }>(
                `SELECT COUNT(*)::TEXT AS cnt FROM public.${table} ${whereSql}`,
                params
              );
              return {
                data: null,
                count: Number(res.rows[0]?.cnt ?? 0),
                error: null,
              };
            }

            // Strip nested relation projections like payments(*) in select
            const cleanCols =
              selectCols === '*'
                ? '*'
                : selectCols
                    .split(',')
                    .map((s) => s.trim())
                    .filter((s) => !s.includes('('))
                    .join(', ') || '*';

            const orderSql = orderBy
              ? `ORDER BY ${orderBy.col} ${orderBy.asc ? 'ASC' : 'DESC'}`
              : '';
            const limitSql = limitVal != null ? `LIMIT ${limitVal}` : '';
            const res = await db.query(
              `SELECT ${cleanCols} FROM public.${table} ${whereSql} ${orderSql} ${limitSql}`,
              params
            );

            if (singleMode === 'maybeSingle') {
              return { data: res.rows[0] ?? null, error: null };
            }
            if (singleMode === 'single') {
              return res.rows[0]
                ? { data: res.rows[0], error: null }
                : { data: null, error: { message: 'Row not found' } };
            }
            return { data: res.rows, error: null };
          } catch (err: unknown) {
            return {
              data: null,
              error: {
                message: err instanceof Error ? err.message : String(err),
              },
            };
          }
        });

      const chain: Record<string, unknown> = {
        select: (cols = '*', opts?: { count?: string; head?: boolean }) => {
          opType = 'select';
          selectCols = cols;
          selectOpts = opts;
          return chain;
        },
        update: (payload: Record<string, unknown>) => {
          opType = 'update';
          updatePayload = payload;
          return chain;
        },
        insert: (payload: Record<string, unknown>) => {
          opType = 'insert';
          insertPayload = payload;
          return chain;
        },
        eq: (col: string, val: unknown) => {
          filters.push({ op: 'eq', col, val });
          return chain;
        },
        gte: (col: string, val: unknown) => {
          filters.push({ op: 'gte', col, val });
          return chain;
        },
        is: (col: string, val: unknown) => {
          filters.push({ op: 'is', col, val });
          return chain;
        },
        in: (col: string, val: unknown) => {
          filters.push({ op: 'in', col, val });
          return chain;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderBy = { col, asc: opts?.ascending !== false };
          return chain;
        },
        limit: (n: number) => {
          limitVal = n;
          return chain;
        },
        maybeSingle: () => {
          singleMode = 'maybeSingle';
          return execute();
        },
        single: () => {
          singleMode = 'single';
          return execute();
        },
        then: (
          resolve: (value: unknown) => unknown,
          reject?: (reason: unknown) => unknown
        ) => execute().then(resolve, reject),
      };

      return chain;
    },
  };
}

vi.mock('@/utils/supabase/server', () => ({
  createClient: vi.fn(() => buildPgQueryAdapter('ssr')),
}));

vi.mock('@/lib/supabase/server', () => ({
  createServerAdminClient: vi.fn(() => buildPgQueryAdapter('admin')),
}));

import {
  loginOwnerAction,
  loginStaffPinAction,
  logoutOwnerAction,
  logoutStaffAction,
} from '@/app/owner/login/actions';
import {
  ensureActiveBillingSessionAction,
  startBillingSessionAction,
  getOwnerBillingMonitoringAction,
  openBusinessDayAction,
  closeBusinessDayWithBillingStopAction,
} from '@/app/actions/billing-sessions';
import { GET as billingStreamGET } from '@/app/api/owner/billing-stream/route';
import { resetMemoryRateLimit } from '@/lib/auth/rate-limit';

describe('Owner Login & Dashboard Billing Isolation (Real Actions + PGlite Migrations 00–21)', () => {
  const cleanSql = (sql: string) =>
    sql
      .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
      .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
      .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');

  const loadMigration = (filename: string) =>
    cleanSql(
      fs.readFileSync(
        path.join(process.cwd(), 'supabase/migrations', filename),
        'utf-8'
      )
    );

  async function queryActiveSessionsCount(): Promise<number> {
    await setDbSession('postgres');
    const res = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_sessions WHERE store_id = $1 AND status = 'ACTIVE'`,
      [STORE_1_ID]
    );
    return Number(res.rows[0].cnt);
  }

  async function queryActiveSessionId(): Promise<string | null> {
    await setDbSession('postgres');
    const res = await db.query<{ id: string }>(
      `SELECT id FROM public.billing_sessions WHERE store_id = $1 AND status = 'ACTIVE' LIMIT 1`,
      [STORE_1_ID]
    );
    return res.rows[0]?.id ?? null;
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
    ]) {
      await db.exec(loadMigration(f));
    }

    await setDbSession('postgres');
    await db.exec(`
      INSERT INTO auth.users (id, email) VALUES
        ('${OWNER_1_ID}', 'owner@everytimecreamery.com')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.profiles (id, store_id, role, full_name, cashier_code, is_active)
      VALUES ('${OWNER_1_ID}', '${STORE_1_ID}', 'owner', 'Store Owner', 'OWN-01', true)
      ON CONFLICT (id) DO UPDATE SET
        store_id = EXCLUDED.store_id,
        role = EXCLUDED.role,
        full_name = EXCLUDED.full_name,
        is_active = EXCLUDED.is_active;
    `);

    const staffPinHash = hashPin('4829');
    await db.query(
      `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active, pin_hash)
       VALUES ($1, 'Asha Counter', 'C01', true, $2)`,
      [STORE_1_ID, staffPinHash]
    );
  }, 30000);

  afterAll(async () => {
    if (db) {
      await db.close();
    }
  });

  beforeEach(() => {
    resetMemoryRateLimit();
  });

  it('enforces end-to-end Staff-only automatic billing lifecycle and Owner non-activation across login, logout, dashboard refresh, and Daily Closure', async () => {
    // Initial state: no active billing session
    expect(await queryActiveSessionsCount()).toBe(0);

    // 1. Staff PIN login starts billing
    const staffForm1 = new FormData();
    staffForm1.append('employeeCode', 'C01');
    staffForm1.append('pin', '4829');
    const staffLogin1 = await loginStaffPinAction(null, staffForm1);

    expect(staffLogin1.success).toBe(true);
    expect(staffLogin1.billingActivation?.activated).toBe(true);
    expect(staffLogin1.billingActivation?.created).toBe(true);
    expect(cookieJar.get(STAFF_SESSION_COOKIE_NAME)).toBeTruthy();
    const firstSessionId = staffLogin1.billingActivation?.sessionId ?? null;
    expect(firstSessionId).toBeTruthy();
    expect(await queryActiveSessionsCount()).toBe(1);
    expect(await queryActiveSessionId()).toBe(firstSessionId);

    // 2. Staff logout stops billing atomically
    await expect(logoutStaffAction()).rejects.toThrow(
      'NEXT_REDIRECT:/owner/login?mode=staff'
    );
    expect(cookieJar.get(STAFF_SESSION_COOKIE_NAME)).toBeUndefined();
    expect(await queryActiveSessionsCount()).toBe(0);

    // 3. Owner login while billing is OFF keeps billing OFF
    const ownerForm = new FormData();
    ownerForm.append('email', 'owner@everytimecreamery.com');
    ownerForm.append('password', 'OwnerSecret123!');
    const ownerLoginOff = await loginOwnerAction(null, ownerForm);

    expect(ownerLoginOff.success).toBe(true);
    expect(ownerLoginOff.billingActivation).toBeUndefined();
    expect(await queryActiveSessionsCount()).toBe(0);

    // 6a. Owner dashboard read & refresh while OFF displays OFF and does NOT activate billing
    const monitorOff1 = await getOwnerBillingMonitoringAction();
    const monitorOff2 = await getOwnerBillingMonitoringAction();
    expect(monitorOff1.success).toBe(true);
    expect(monitorOff2.success).toBe(true);
    expect(monitorOff2.data?.terminals[0]).toMatchObject({
      terminal_id: TERMINAL_1_ID,
      billing_active: false,
      status: 'OFF',
    });
    expect(await queryActiveSessionsCount()).toBe(0);

    // 5a. Owner logout while OFF keeps billing OFF
    await expect(logoutOwnerAction()).rejects.toThrow('NEXT_REDIRECT:/owner/login');
    expect(await queryActiveSessionsCount()).toBe(0);

    // 7. Staff login after Owner logout starts a brand-new billing session normally
    const staffLogin2 = await loginStaffPinAction(null, staffForm1);
    expect(staffLogin2.success).toBe(true);
    expect(staffLogin2.billingActivation?.activated).toBe(true);
    expect(staffLogin2.billingActivation?.created).toBe(true);
    const secondSessionId = staffLogin2.billingActivation?.sessionId ?? null;
    expect(secondSessionId).toBeTruthy();
    expect(secondSessionId).not.toBe(firstSessionId);
    expect(await queryActiveSessionsCount()).toBe(1);

    // Simulate separate browser/device for Owner login while Staff billing session is ON
    const savedStaffCookie = cookieJar.get(STAFF_SESSION_COOKIE_NAME)!;
    cookieJar.delete(STAFF_SESSION_COOKIE_NAME);

    // 4. Owner login while billing is ON keeps the existing Staff billing session ON (no new session)
    const ownerLoginOn = await loginOwnerAction(null, ownerForm);
    expect(ownerLoginOn.success).toBe(true);
    expect(await queryActiveSessionsCount()).toBe(1);
    expect(await queryActiveSessionId()).toBe(secondSessionId);

    // 6b. Owner dashboard read & refresh while ON displays ON and preserves the exact session
    const monitorOn = await getOwnerBillingMonitoringAction();
    expect(monitorOn.success).toBe(true);
    expect(monitorOn.data?.terminals[0]).toMatchObject({
      terminal_id: TERMINAL_1_ID,
      billing_active: true,
      status: 'ON',
    });
    expect(monitorOn.data?.active_sessions[0]?.session_id).toBe(secondSessionId);

    // 5b. Owner logout while ON does NOT stop the active billing session
    await expect(logoutOwnerAction()).rejects.toThrow('NEXT_REDIRECT:/owner/login');
    expect(await queryActiveSessionsCount()).toBe(1);
    expect(await queryActiveSessionId()).toBe(secondSessionId);

    // 8. Owner Daily Closure continues working and atomically stops active billing
    await loginOwnerAction(null, ownerForm);
    const openDayRes = await openBusinessDayAction({
      openingFloatPaise: 100000,
      notes: 'Morning float',
    });
    expect(openDayRes.success).toBe(true);
    const businessDayId = openDayRes.data.business_day_id as string;

    const closeDayRes = await closeBusinessDayWithBillingStopAction({
      businessDayId,
      closingNotes: 'End of day closure',
      acknowledgeUnresolved: true,
      stopReason: 'Authorized business closing',
    });
    expect(closeDayRes.success).toBe(true);
    expect(closeDayRes.data).toMatchObject({
      success: true,
      status: 'CLOSED',
      stopped_billing_session_count: 1,
    });
    expect(await queryActiveSessionsCount()).toBe(0);

    // Restore staff cookie to verify subsequent Staff login starts a fresh session after Daily Closure
    cookieJar.set(STAFF_SESSION_COOKIE_NAME, savedStaffCookie);
    const staffLogin3 = await loginStaffPinAction(null, staffForm1);
    expect(staffLogin3.success).toBe(true);
    expect(staffLogin3.billingActivation?.activated).toBe(true);
    expect(staffLogin3.billingActivation?.created).toBe(true);
    expect(staffLogin3.billingActivation?.sessionId).not.toBe(secondSessionId);
    expect(await queryActiveSessionsCount()).toBe(1);

    // Log out Staff so subsequent tests start cleanly with billing OFF
    await expect(logoutStaffAction()).rejects.toThrow(
      'NEXT_REDIRECT:/owner/login?mode=staff'
    );
    expect(await queryActiveSessionsCount()).toBe(0);
  });

  async function captureBillingDbSnapshot() {
    await setDbSession('postgres');
    const [sessions, events, staffEvents, terminals] = await Promise.all([
      db.query(
        `SELECT id, terminal_id, staff_member_id, started_by, stopped_by, status, stop_reason, started_at, stopped_at
         FROM public.billing_sessions WHERE store_id = $1 ORDER BY started_at, id`,
        [STORE_1_ID]
      ),
      db.query(
        `SELECT id, session_id, terminal_id, event_type, actor_id, staff_member_id, reason, created_at
         FROM public.billing_session_events WHERE store_id = $1 ORDER BY created_at, id`,
        [STORE_1_ID]
      ),
      db.query(
        `SELECT id, staff_member_id, event_type, terminal_id, billing_session_id, created_at
         FROM public.staff_activity_events WHERE store_id = $1 ORDER BY created_at, id`,
        [STORE_1_ID]
      ),
      db.query(
        `SELECT id, terminal_number, last_synced_at
         FROM public.terminals WHERE store_id = $1 ORDER BY terminal_number, id`,
        [STORE_1_ID]
      ),
    ]);
    return {
      sessions: sessions.rows,
      events: events.rows,
      staffEvents: staffEvents.rows,
      terminals: terminals.rows,
    };
  }

  it('rejects direct ensureActiveBillingSessionAction / startBillingSessionAction calls by Owner without mutating DB state', async () => {
    cookieJar.clear();
    activeSupabaseUserId = null;

    const ownerForm = new FormData();
    ownerForm.append('email', 'owner@everytimecreamery.com');
    ownerForm.append('password', 'OwnerSecret123!');
    const loginRes = await loginOwnerAction(null, ownerForm);
    expect(loginRes.success).toBe(true);

    const beforeSnapshot = await captureBillingDbSnapshot();

    const ensureRes = await ensureActiveBillingSessionAction({ storeId: STORE_1_ID });
    const startRes = await startBillingSessionAction({ storeId: STORE_1_ID });

    expect(ensureRes.success).toBe(false);
    expect(ensureRes.error).toMatch(/Forbidden: Billing activation is a Staff-only operation/i);
    expect(startRes.success).toBe(false);
    expect(startRes.error).toMatch(/Forbidden: Billing activation is a Staff-only operation/i);

    const afterSnapshot = await captureBillingDbSnapshot();
    expect(afterSnapshot).toEqual(beforeSnapshot);
  });

  it('preserves historical Owner-started ACTIVE billing session and offline terminal timestamp across Owner login, monitoring, stream snapshot, and logout', async () => {
    cookieJar.clear();
    activeSupabaseUserId = null;
    expect(await queryActiveSessionsCount()).toBe(0);

    // Seed a historical active billing session attributed to Owner + stale terminal heartbeat (> 5 mins ago)
    const legacySessionId = '99999999-9999-4999-8999-999999999901';
    const staleSyncIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await setDbSession('postgres');
    await db.query(
      `INSERT INTO public.billing_sessions (id, store_id, terminal_id, started_by, staff_member_id, status, started_at)
       VALUES ($1, $2, $3, $4, NULL, 'ACTIVE', NOW() - INTERVAL '15 minutes')`,
      [legacySessionId, STORE_1_ID, TERMINAL_1_ID, OWNER_1_ID]
    );
    await db.query(
      `INSERT INTO public.billing_session_events (session_id, store_id, terminal_id, event_type, actor_id, staff_member_id, metadata)
       VALUES ($1, $2, $3, 'SESSION_STARTED', $4, NULL, '{"activation_source":"owner_login"}'::jsonb)`,
      [legacySessionId, STORE_1_ID, TERMINAL_1_ID, OWNER_1_ID]
    );
    await db.query(`UPDATE public.terminals SET last_synced_at = $1 WHERE id = $2`, [
      staleSyncIso,
      TERMINAL_1_ID,
    ]);

    const snapshotBeforeOwnerOps = await captureBillingDbSnapshot();

    // Owner login, dashboard monitoring read, and /api/owner/billing-stream snapshot must leave DB unchanged
    const ownerForm = new FormData();
    ownerForm.append('email', 'owner@everytimecreamery.com');
    ownerForm.append('password', 'OwnerSecret123!');
    const ownerLogin = await loginOwnerAction(null, ownerForm);
    expect(ownerLogin.success).toBe(true);

    const monitorRes = await getOwnerBillingMonitoringAction();
    expect(monitorRes.success).toBe(true);
    expect(monitorRes.data?.terminals[0]).toMatchObject({
      terminal_id: TERMINAL_1_ID,
      billing_active: true,
      status: 'ON',
    });
    expect(monitorRes.data?.terminals[0]?.active_session).toMatchObject({
      session_id: legacySessionId,
      started_by: OWNER_1_ID,
      staff_member_id: null,
    });

    const streamSnapshotReq = new NextRequest(
      'http://localhost:3000/api/owner/billing-stream?mode=snapshot'
    );
    const streamSnapshotRes = await billingStreamGET(streamSnapshotReq);
    expect(streamSnapshotRes.status).toBe(200);
    const streamBody = await streamSnapshotRes.json();
    expect(streamBody.success).toBe(true);
    expect(streamBody.data.active_sessions[0]).toMatchObject({
      session_id: legacySessionId,
      started_by: OWNER_1_ID,
    });

    await expect(logoutOwnerAction()).rejects.toThrow('NEXT_REDIRECT:/owner/login');

    const snapshotAfterOwnerOps = await captureBillingDbSnapshot();
    expect(snapshotAfterOwnerOps).toEqual(snapshotBeforeOwnerOps);

    // Staff PIN login reuses the existing active session, and Staff PIN logout stops it cleanly
    const staffForm = new FormData();
    staffForm.append('employeeCode', 'C01');
    staffForm.append('pin', '4829');
    const staffLogin = await loginStaffPinAction(null, staffForm);
    expect(staffLogin.success).toBe(true);
    expect(staffLogin.billingActivation).toMatchObject({
      activated: true,
      created: false,
      reused: true,
      sessionId: legacySessionId,
    });

    await expect(logoutStaffAction()).rejects.toThrow(
      'NEXT_REDIRECT:/owner/login?mode=staff'
    );
    expect(await queryActiveSessionsCount()).toBe(0);
  });

  it('enforces 401/403/200 on /api/owner/billing-stream for unauthenticated, Staff-only, and Owner SSE/snapshot requests without mutating billing', async () => {
    cookieJar.clear();
    activeSupabaseUserId = null;
    expect(await queryActiveSessionsCount()).toBe(0);

    // 1. Unauthenticated request -> 401
    const unauthRes = await billingStreamGET(
      new NextRequest('http://localhost:3000/api/owner/billing-stream?mode=snapshot')
    );
    expect(unauthRes.status).toBe(401);

    // 2. Staff-only cookie session (no Owner auth) -> 403 Forbidden (or 401 before Supabase auth)
    const staffForm = new FormData();
    staffForm.append('employeeCode', 'C01');
    staffForm.append('pin', '4829');
    await loginStaffPinAction(null, staffForm);
    const staffOnlyRes = await billingStreamGET(
      new NextRequest('http://localhost:3000/api/owner/billing-stream?mode=snapshot')
    );
    expect(staffOnlyRes.status).toBe(403);
    await expect(logoutStaffAction()).rejects.toThrow(
      'NEXT_REDIRECT:/owner/login?mode=staff'
    );
    expect(await queryActiveSessionsCount()).toBe(0);

    // 3. Authenticated Owner SSE request -> 200 text/event-stream, emits initial snapshot, billing stays OFF
    const ownerForm = new FormData();
    ownerForm.append('email', 'owner@everytimecreamery.com');
    ownerForm.append('password', 'OwnerSecret123!');
    await loginOwnerAction(null, ownerForm);

    const beforeSseSnapshot = await captureBillingDbSnapshot();

    const abortController = new AbortController();
    const sseReq = new NextRequest('http://localhost:3000/api/owner/billing-stream', {
      headers: { accept: 'text/event-stream' },
      signal: abortController.signal,
    });
    const sseRes = await billingStreamGET(sseReq);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const { value } = await reader.read();
    const firstChunk = new TextDecoder().decode(value);
    expect(firstChunk).toContain('event: monitoring_update');
    expect(firstChunk).toContain(`"store_id":"${STORE_1_ID}"`);

    abortController.abort();
    await reader.cancel();

    const afterSseSnapshot = await captureBillingDbSnapshot();
    expect(afterSseSnapshot).toEqual(beforeSseSnapshot);
    expect(await queryActiveSessionsCount()).toBe(0);
  });
});
