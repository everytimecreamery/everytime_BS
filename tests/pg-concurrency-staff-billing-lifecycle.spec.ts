// @vitest-environment node
/**
 * Real PostgreSQL Multi-Connection Concurrency & Security Tests — Migrations 20 & 21
 * (Staff Login/Logout Billing Lifecycle, Idempotency, Lock Ordering & Audit Security)
 *
 * Uses a self-contained disposable PostgreSQL cluster (`embedded-postgres` in os.tmpdir())
 * with distinct `pg_backend_pid()` connections. Never touches production or local Supabase.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { Pool, type PoolClient } from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { hashSessionToken } from '@/lib/auth/staff-session';

interface IsolatedPgHandle {
  pool: Pool;
  cleanup: () => Promise<void>;
}

const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const STORE_2_ID = '00000000-0000-0000-0000-000000000099';
const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
const STORE_2_TERMINAL_ID = '00000000-0000-0000-0000-000000000092';
const OWNER_1_ID = '11111111-1111-1111-1111-111111111111';
const OWNER_2_ID = '11111111-1111-1111-1111-111111111199';
const INACTIVE_OWNER_ID = '11111111-1111-1111-1111-111111111177';
const STAFF_USER_1_ID = '22222222-2222-2222-2222-222222222222';

const MIGRATION_FILES_PRE = [
  '20261122000000_init_billing_schema.sql',
  '20261122000001_seed_menu_items.sql',
  '20261122000002_menu_management_columns.sql',
] as const;

const MIGRATION_FILES_POST = [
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
] as const;

function cleanSql(sql: string): string {
  return sql
    .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
    .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
    .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');
}

function loadMigration(filename: string): string {
  return cleanSql(
    fs.readFileSync(path.join(process.cwd(), 'supabase', 'migrations', filename), 'utf-8')
  );
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function startDisposablePostgres(): Promise<IsolatedPgHandle> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everytime-m21-pg-'));
  const port = await allocateEphemeralPort();
  const password = `isolated_${crypto.randomBytes(8).toString('hex')}`;

  const embedded = new EmbeddedPostgres({
    databaseDir: tempDir,
    user: 'postgres',
    password,
    port,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });

  await embedded.initialise();
  await embedded.start();

  const dbName = `m21_conc_${crypto.randomBytes(4).toString('hex')}`;
  const bootstrap = new Pool({
    host: '127.0.0.1',
    port,
    user: 'postgres',
    password,
    database: 'postgres',
    max: 1,
    connectionTimeoutMillis: 10_000,
  });
  try {
    await bootstrap.query(
      `CREATE DATABASE "${dbName}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`
    );
  } finally {
    await bootstrap.end().catch(() => {});
  }

  const pool = new Pool({
    host: '127.0.0.1',
    port,
    user: 'postgres',
    password,
    database: dbName,
    max: 16,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000,
  });

  return {
    pool,
    cleanup: async () => {
      await pool.end().catch(() => {});
      await embedded.stop().catch(() => {});
      try {
        fs.rmSync(tempDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      } catch {
        // Ignore transient Windows file handle lock in os.tmpdir()
      }
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForBlockedConnection(
  monitor: PoolClient,
  targetPid: number,
  timeoutMs = 5_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await monitor.query<{ waiting: boolean }>(
      `SELECT (wait_event_type = 'Lock') AS waiting
       FROM pg_stat_activity
       WHERE pid = $1`,
      [targetPid]
    );
    if (res.rows[0]?.waiting) return true;
    await sleep(25);
  }
  return false;
}

describe('Real PostgreSQL Multi-Connection Concurrency & Security — Staff Billing Lifecycle (M20–M21)', () => {
  let pgHandle: IsolatedPgHandle;
  let pool: Pool;
  let staff1Id: string;
  let staff2Id: string;

  async function setClientSession(
    client: PoolClient,
    role: 'postgres' | 'service_role' | 'authenticated' | 'anon',
    uid = ''
  ) {
    await client.query(`RESET ROLE`);
    if (role !== 'postgres') {
      await client.query(`SET ROLE ${role}`);
    }
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [uid]);
    await client.query(`SELECT set_config('request.jwt.claim.role', $1, false)`, [
      role === 'postgres' ? '' : role,
    ]);
  }

  async function withConn<T>(
    role: 'postgres' | 'service_role' | 'authenticated' | 'anon',
    uid: string,
    fn: (client: PoolClient, pid: number) => Promise<T>
  ): Promise<T> {
    const client = await pool.connect();
    try {
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await setClientSession(client, role, uid);
      return await fn(client, pidRes.rows[0].pid);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.query('RESET ROLE').catch(() => {});
      client.release();
    }
  }

  beforeAll(async () => {
    pgHandle = await startDisposablePostgres();
    pool = pgHandle.pool;

    const client = await pool.connect();
    try {
      await client.query(`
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

      for (const f of MIGRATION_FILES_PRE) {
        await client.query(loadMigration(f));
      }

      await client.query(`
        GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
        GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
        GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
        GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
      `);

      for (const f of MIGRATION_FILES_POST) {
        await client.query(loadMigration(f));
      }

      await client.query(`
        INSERT INTO public.stores (id, name) VALUES
          ('${STORE_2_ID}', 'Everytime Creamery - Store 2')
        ON CONFLICT (id) DO NOTHING;

        INSERT INTO public.terminals (id, store_id, terminal_number, device_name, created_at)
        VALUES ('${STORE_2_TERMINAL_ID}', '${STORE_2_ID}', '01', 'Store 2 Terminal #01', NOW())
        ON CONFLICT (id) DO NOTHING;

        INSERT INTO auth.users (id, email) VALUES
          ('${OWNER_1_ID}', 'owner1@everytimecreamery.com'),
          ('${OWNER_2_ID}', 'owner2@everytimecreamery.com'),
          ('${INACTIVE_OWNER_ID}', 'inactive-owner@everytimecreamery.com'),
          ('${STAFF_USER_1_ID}', 'staff1@everytimecreamery.com')
        ON CONFLICT (id) DO NOTHING;

        INSERT INTO public.profiles (id, store_id, role, full_name, cashier_code, is_active) VALUES
          ('${OWNER_1_ID}', '${STORE_1_ID}', 'owner', 'Owner 1', 'OWN-01', true),
          ('${OWNER_2_ID}', '${STORE_2_ID}', 'owner', 'Owner 2', 'OWN-02', true),
          ('${INACTIVE_OWNER_ID}', '${STORE_1_ID}', 'owner', 'Inactive Owner', 'OWN-OFF', false),
          ('${STAFF_USER_1_ID}', '${STORE_1_ID}', 'staff', 'Supabase Staff 1', 'SUP-01', true)
        ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, is_active = EXCLUDED.is_active, store_id = EXCLUDED.store_id;
      `);

      const s1 = await client.query<{ id: string }>(
        `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
         VALUES ($1, 'Concurrent Cashier 1', 'CC01', true) RETURNING id`,
        [STORE_1_ID]
      );
      staff1Id = s1.rows[0].id;

      const s2 = await client.query<{ id: string }>(
        `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
         VALUES ($1, 'Concurrent Cashier 2', 'CC02', true) RETURNING id`,
        [STORE_1_ID]
      );
      staff2Id = s2.rows[0].id;
    } finally {
      client.release();
    }
  }, 60_000);

  afterAll(async () => {
    if (pgHandle) {
      await pgHandle.cleanup();
    }
  }, 30_000);

  it('1. 5 simultaneous logout requests on the same staff session stop billing strictly once with zero duplicate events and zero deadlocks', async () => {
    const tokenHash = await hashSessionToken('conc-same-session-logout-token-11111111111');
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();

    const { authSessionId, billingSessionId } = await withConn('service_role', '', async (c) => {
      const sRes = await c.query<{ res: { id: string } }>(
        `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL) AS res`,
        [staff1Id, STORE_1_ID, tokenHash, expiresAt]
      );
      const bRes = await c.query<{ res: { session_id: string } }>(
        `SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`,
        [tokenHash]
      );
      return {
        authSessionId: sRes.rows[0].res.id,
        billingSessionId: bRes.rows[0].res.session_id,
      };
    });

    // Gate all 5 connections at staff_session advisory lock so they race simultaneously
    await withConn('postgres', '', async (gate) => {
      await gate.query('BEGIN');
      await gate.query(
        `SELECT pg_advisory_xact_lock(hashtext('staff_session_' || $1::text))`,
        [authSessionId]
      );

      const promises = Array.from({ length: 5 }, () =>
        withConn('service_role', '', async (c, pid) => {
          const r = await c.query<{
            res: {
              success: boolean;
              idempotent: boolean;
              logged_out: boolean;
              already_revoked?: boolean;
              billing_stopped: boolean;
            };
          }>(`SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Staff logout', NULL) AS res`, [
            tokenHash,
          ]);
          return { pid, ...r.rows[0].res };
        })
      );

      await sleep(180);
      await gate.query('COMMIT');

      const results = await Promise.all(promises);
      expect(new Set(results.map((r) => r.pid)).size).toBe(5);
      expect(results.every((r) => r.success)).toBe(true);
      expect(results.filter((r) => r.logged_out)).toHaveLength(1);
      expect(results.filter((r) => r.billing_stopped)).toHaveLength(1);
      expect(results.filter((r) => r.idempotent && r.already_revoked)).toHaveLength(4);

      const counts = await gate.query<{
        billing_stop_events: string;
        activity_stop_events: string;
        activity_logout_events: string;
      }>(
        `SELECT
           (SELECT COUNT(*)::TEXT FROM public.billing_session_events WHERE session_id = $1 AND event_type = 'SESSION_STOPPED') AS billing_stop_events,
           (SELECT COUNT(*)::TEXT FROM public.staff_activity_events WHERE staff_session_id = $2 AND event_type = 'BILLING_SESSION_STOPPED') AS activity_stop_events,
           (SELECT COUNT(*)::TEXT FROM public.staff_activity_events WHERE staff_session_id = $2 AND event_type = 'STAFF_LOGOUT') AS activity_logout_events`,
        [billingSessionId, authSessionId]
      );
      expect(counts.rows[0]).toEqual({
        billing_stop_events: '1',
        activity_stop_events: '1',
        activity_logout_events: '1',
      });
    });
  }, 30_000);

  it('2. Concurrent logouts from TWO different staff sessions on the same terminal serialize cleanly (billing stopped once, zero deadlocks)', async () => {
    const hashA = await hashSessionToken('conc-two-staff-logout-a-222222222222222');
    const hashB = await hashSessionToken('conc-two-staff-logout-b-333333333333333');
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();

    const { sessA, sessB, billingSessId } = await withConn('service_role', '', async (c) => {
      const a = await c.query<{ res: { id: string } }>(
        `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL) AS res`,
        [staff1Id, STORE_1_ID, hashA, expiresAt]
      );
      const b = await c.query<{ res: { id: string } }>(
        `SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL) AS res`,
        [staff2Id, STORE_1_ID, hashB, expiresAt]
      );
      const act = await c.query<{ res: { session_id: string } }>(
        `SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`,
        [hashA]
      );
      return {
        sessA: a.rows[0].res.id,
        sessB: b.rows[0].res.id,
        billingSessId: act.rows[0].res.session_id,
      };
    });

    await withConn('postgres', '', async (gate) => {
      await gate.query('BEGIN');
      await gate.query(
        `SELECT pg_advisory_xact_lock(hashtext('billing_session_terminal_' || $1::text))`,
        [TERMINAL_1_ID]
      );

      const pA = withConn('service_role', '', async (c) => {
        const r = await c.query<{ res: { logged_out: boolean; billing_stopped: boolean } }>(
          `SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Staff A logout', NULL) AS res`,
          [hashA]
        );
        return r.rows[0].res;
      });
      const pB = withConn('service_role', '', async (c) => {
        const r = await c.query<{ res: { logged_out: boolean; billing_stopped: boolean } }>(
          `SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Staff B logout', NULL) AS res`,
          [hashB]
        );
        return r.rows[0].res;
      });

      await sleep(160);
      await gate.query('COMMIT');

      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA.logged_out).toBe(true);
      expect(resB.logged_out).toBe(true);
      expect([resA.billing_stopped, resB.billing_stopped].filter(Boolean)).toHaveLength(1);

      const counts = await gate.query<{
        active_cnt: string;
        session_stopped_cnt: string;
        act_stopped_cnt: string;
        act_logout_cnt: string;
      }>(
        `SELECT
           (SELECT COUNT(*)::TEXT FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE') AS active_cnt,
           (SELECT COUNT(*)::TEXT FROM public.billing_session_events WHERE session_id = $2 AND event_type = 'SESSION_STOPPED') AS session_stopped_cnt,
           (SELECT COUNT(*)::TEXT FROM public.staff_activity_events WHERE billing_session_id = $2 AND event_type = 'BILLING_SESSION_STOPPED') AS act_stopped_cnt,
           (SELECT COUNT(*)::TEXT FROM public.staff_activity_events WHERE staff_session_id IN ($3, $4) AND event_type = 'STAFF_LOGOUT') AS act_logout_cnt`,
        [TERMINAL_1_ID, billingSessId, sessA, sessB]
      );
      expect(counts.rows[0]).toEqual({
        active_cnt: '0',
        session_stopped_cnt: '1',
        act_stopped_cnt: '1',
        act_logout_cnt: '2',
      });
    });
  }, 30_000);

  it('3. Concurrent logout vs. activation on the SAME staff session never leaves billing active after logout (both lock-winner orderings)', async () => {
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();

    // Subcase A: logout wins staff_sessions lock FIRST -> concurrent activation waits, then MUST reject
    const hashA = await hashSessionToken('conc-race-logout-first-444444444444444');
    await withConn('service_role', '', async (c) => {
      await c.query(`SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`, [
        staff1Id,
        STORE_1_ID,
        hashA,
        expiresAt,
      ]);
      await c.query(`SELECT public.ensure_active_billing_session_as_staff($1, NULL)`, [hashA]);
    });

    const logoutConnA = await pool.connect();
    const actConnA = await pool.connect();
    const monitorA = await pool.connect();
    try {
      const actPidRes = await actConnA.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await setClientSession(logoutConnA, 'service_role');
      await setClientSession(actConnA, 'service_role');

      await logoutConnA.query('BEGIN');
      const logoutRes = await logoutConnA.query<{ res: { billing_stopped: boolean } }>(
        `SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Logout wins first', NULL) AS res`,
        [hashA]
      );
      expect(logoutRes.rows[0].res.billing_stopped).toBe(true);

      const actPromise = actConnA.query(
        `SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`,
        [hashA]
      );

      const blocked = await waitForBlockedConnection(monitorA, actPidRes.rows[0].pid);
      expect(blocked).toBe(true);

      await logoutConnA.query('COMMIT');
      await expect(actPromise).rejects.toThrow(/invalid, expired, or revoked/i);

      const activeAfterA = await monitorA.query<{ cnt: string }>(
        `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
        [TERMINAL_1_ID]
      );
      expect(Number(activeAfterA.rows[0].cnt)).toBe(0);
    } finally {
      await logoutConnA.query('ROLLBACK').catch(() => {});
      await actConnA.query('ROLLBACK').catch(() => {});
      await logoutConnA.query('RESET ROLE').catch(() => {});
      await actConnA.query('RESET ROLE').catch(() => {});
      logoutConnA.release();
      actConnA.release();
      monitorA.release();
    }

    // Subcase B: activation wins staff_sessions lock FIRST -> logout waits, then stops newly active session
    const hashB = await hashSessionToken('conc-race-act-first-5555555555555555');
    await withConn('service_role', '', async (c) => {
      await c.query(`SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`, [
        staff1Id,
        STORE_1_ID,
        hashB,
        expiresAt,
      ]);
    });

    const actConnB = await pool.connect();
    const logoutConnB = await pool.connect();
    const monitorB = await pool.connect();
    try {
      const logoutPidRes = await logoutConnB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await setClientSession(actConnB, 'service_role');
      await setClientSession(logoutConnB, 'service_role');

      await actConnB.query('BEGIN');
      const actRes = await actConnB.query<{ res: { created: boolean; session_id: string } }>(
        `SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`,
        [hashB]
      );
      expect(actRes.rows[0].res.created).toBe(true);

      const logoutPromiseB = logoutConnB.query<{
        res: { logged_out: boolean; billing_stopped: boolean; billing_session_id: string };
      }>(`SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Logout after activation', NULL) AS res`, [
        hashB,
      ]);

      const blockedB = await waitForBlockedConnection(monitorB, logoutPidRes.rows[0].pid);
      expect(blockedB).toBe(true);

      await actConnB.query('COMMIT');
      const finalLogoutB = await logoutPromiseB;
      expect(finalLogoutB.rows[0].res.logged_out).toBe(true);
      expect(finalLogoutB.rows[0].res.billing_stopped).toBe(true);
      expect(finalLogoutB.rows[0].res.billing_session_id).toBe(actRes.rows[0].res.session_id);

      const activeAfterB = await monitorB.query<{ cnt: string }>(
        `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
        [TERMINAL_1_ID]
      );
      expect(Number(activeAfterB.rows[0].cnt)).toBe(0);
    } finally {
      await actConnB.query('ROLLBACK').catch(() => {});
      await logoutConnB.query('ROLLBACK').catch(() => {});
      await actConnB.query('RESET ROLE').catch(() => {});
      await logoutConnB.query('RESET ROLE').catch(() => {});
      actConnB.release();
      logoutConnB.release();
      monitorB.release();
    }
  }, 30_000);

  it('4. Staff logout vs. Owner Daily Closure serializes cleanly without deadlocks and stops billing strictly once', async () => {
    const hash = await hashSessionToken('conc-logout-vs-close-6666666666666666');
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();

    await withConn('service_role', '', async (c) => {
      await c.query(`SELECT public.create_staff_auth_session($1, $2, $3, $4, NULL, NULL)`, [
        staff1Id,
        STORE_1_ID,
        hash,
        expiresAt,
      ]);
      await c.query(`SELECT public.ensure_active_billing_session_as_staff($1, NULL)`, [hash]);
    });

    const dayId = await withConn('authenticated', OWNER_1_ID, async (c) => {
      const r = await c.query<{ res: { business_day_id: string } }>(
        `SELECT public.open_business_day($1, '2026-12-03'::date, 50000, 'Logout vs Close day') AS res`,
        [STORE_1_ID]
      );
      return r.rows[0].res.business_day_id;
    });

    await withConn('postgres', '', async (gate) => {
      await gate.query('BEGIN');
      await gate.query(
        `SELECT pg_advisory_xact_lock(hashtext('billing_session_terminal_' || $1::text))`,
        [TERMINAL_1_ID]
      );

      const logoutPromise = withConn('service_role', '', async (c) => {
        const r = await c.query<{ res: { logged_out: boolean; billing_stopped: boolean } }>(
          `SELECT public.logout_staff_session($1, 'USER_LOGOUT', 'Staff logout race', NULL) AS res`,
          [hash]
        );
        return r.rows[0].res;
      });

      const closePromise = withConn('authenticated', OWNER_1_ID, async (c) => {
        const r = await c.query<{
          res: { status: string; stopped_billing_session_count: number };
        }>(
          `SELECT public.close_business_day_and_stop_billing($1, 'Close race', true, 'Owner close race') AS res`,
          [dayId]
        );
        return r.rows[0].res;
      });

      await sleep(160);
      await gate.query('COMMIT');

      const [logoutRes, closeRes] = await Promise.all([logoutPromise, closePromise]);
      expect(logoutRes.logged_out).toBe(true);
      expect(closeRes.status).toBe('CLOSED');
      const totalStops =
        (logoutRes.billing_stopped ? 1 : 0) + closeRes.stopped_billing_session_count;
      expect(totalStops).toBe(1);
    });
  }, 30_000);

  it('5. Real PostgreSQL enforces least-privilege grants, TRUNCATE/UPDATE/DELETE immutability, and active owner store-scoped RLS on staff_activity_events', async () => {
    await withConn('postgres', '', async (c) => {
      const privs = await c.query<{
        sr_select: boolean;
        sr_insert: boolean;
        sr_update: boolean;
        sr_delete: boolean;
        sr_truncate: boolean;
        auth_select: boolean;
        auth_insert: boolean;
        auth_update: boolean;
        auth_delete: boolean;
        auth_truncate: boolean;
        anon_select: boolean;
        anon_truncate: boolean;
      }>(
        `SELECT
           has_table_privilege('service_role', 'public.staff_activity_events', 'SELECT') AS sr_select,
           has_table_privilege('service_role', 'public.staff_activity_events', 'INSERT') AS sr_insert,
           has_table_privilege('service_role', 'public.staff_activity_events', 'UPDATE') AS sr_update,
           has_table_privilege('service_role', 'public.staff_activity_events', 'DELETE') AS sr_delete,
           has_table_privilege('service_role', 'public.staff_activity_events', 'TRUNCATE') AS sr_truncate,
           has_table_privilege('authenticated', 'public.staff_activity_events', 'SELECT') AS auth_select,
           has_table_privilege('authenticated', 'public.staff_activity_events', 'INSERT') AS auth_insert,
           has_table_privilege('authenticated', 'public.staff_activity_events', 'UPDATE') AS auth_update,
           has_table_privilege('authenticated', 'public.staff_activity_events', 'DELETE') AS auth_delete,
           has_table_privilege('authenticated', 'public.staff_activity_events', 'TRUNCATE') AS auth_truncate,
           has_table_privilege('anon', 'public.staff_activity_events', 'SELECT') AS anon_select,
           has_table_privilege('anon', 'public.staff_activity_events', 'TRUNCATE') AS anon_truncate`
      );
      expect(privs.rows[0]).toEqual({
        sr_select: true,
        sr_insert: true,
        sr_update: false,
        sr_delete: false,
        sr_truncate: false,
        auth_select: true,
        auth_insert: false,
        auth_update: false,
        auth_delete: false,
        auth_truncate: false,
        anon_select: false,
        anon_truncate: false,
      });

      // Even table owner (postgres) and service_role are blocked from UPDATE, DELETE, and TRUNCATE
      await expect(
        c.query(`UPDATE public.staff_activity_events SET reason = 'hacked'`)
      ).rejects.toThrow(/strictly immutable/i);

      await expect(
        c.query(`DELETE FROM public.staff_activity_events`)
      ).rejects.toThrow(/strictly immutable/i);

      await expect(
        c.query(`TRUNCATE public.staff_activity_events`)
      ).rejects.toThrow(/strictly immutable/i);
    });

    await withConn('service_role', '', async (c) => {
      await expect(
        c.query(`TRUNCATE public.staff_activity_events`)
      ).rejects.toThrow(/permission denied|strictly immutable/i);
    });

    // Active Owner 1 reads Store 1 events; Owner 2, Inactive Owner, and Staff read 0; anon denied
    const owner1Cnt = await withConn('authenticated', OWNER_1_ID, async (c) => {
      const r = await c.query<{ cnt: string }>(
        `SELECT COUNT(*)::TEXT AS cnt FROM public.staff_activity_events WHERE store_id = $1`,
        [STORE_1_ID]
      );
      return Number(r.rows[0].cnt);
    });
    expect(owner1Cnt).toBeGreaterThanOrEqual(4);

    const owner2Cnt = await withConn('authenticated', OWNER_2_ID, async (c) => {
      const r = await c.query<{ cnt: string }>(
        `SELECT COUNT(*)::TEXT AS cnt FROM public.staff_activity_events WHERE store_id = $1`,
        [STORE_1_ID]
      );
      return Number(r.rows[0].cnt);
    });
    expect(owner2Cnt).toBe(0);

    const inactiveOwnerCnt = await withConn('authenticated', INACTIVE_OWNER_ID, async (c) => {
      const r = await c.query<{ cnt: string }>(
        `SELECT COUNT(*)::TEXT AS cnt FROM public.staff_activity_events`
      );
      return Number(r.rows[0].cnt);
    });
    expect(inactiveOwnerCnt).toBe(0);

    const staffCnt = await withConn('authenticated', STAFF_USER_1_ID, async (c) => {
      const r = await c.query<{ cnt: string }>(
        `SELECT COUNT(*)::TEXT AS cnt FROM public.staff_activity_events`
      );
      return Number(r.rows[0].cnt);
    });
    expect(staffCnt).toBe(0);

    await withConn('anon', '', async (c) => {
      await expect(
        c.query(`SELECT COUNT(*) FROM public.staff_activity_events`)
      ).rejects.toThrow(/permission denied/i);
    });
  }, 20_000);
});
