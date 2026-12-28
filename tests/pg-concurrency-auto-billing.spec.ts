// @vitest-environment node
/**
 * Real PostgreSQL Multi-Connection Concurrency Tests — Migration 19 (Automatic Billing Activation)
 *
 * Uses a self-contained disposable PostgreSQL cluster (`embedded-postgres` in os.tmpdir())
 * with distinct `pg_backend_pid()` connections. Never touches production or local Supabase.
 *
 * Scenarios covered:
 *   1. Simultaneous Owner login + Staff PIN login on separate connections -> strictly 1 ACTIVE session,
 *      1 creator + 1 reuser, 1 SESSION_STARTED event, zero deadlocks.
 *   2. 5 simultaneous Staff PIN logins on separate connections -> strictly 1 ACTIVE session,
 *      1 creator + 4 reusers, 1 SESSION_STARTED event, zero deadlocks.
 *   3. Login activation vs. Authorized Daily Closure (`close_business_day_and_stop_billing`)
 *      in BOTH lock-winner orderings:
 *        - Subcase A: Login activation wins Level 3 first -> subsequent closing stops that session cleanly.
 *        - Subcase B: Authorized closing wins Level 3 first -> subsequent login creates a new ACTIVE session
 *          without reopening the CLOSED business day.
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
const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
const OWNER_USER_ID = '11111111-1111-1111-1111-111111111111';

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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everytime-m19-pg-'));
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

  const dbName = `m19_conc_${crypto.randomBytes(4).toString('hex')}`;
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
    max: 14,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000,
  });

  return {
    pool,
    cleanup: async () => {
      await pool.end().catch(() => {});
      await embedded.stop().catch(() => {});
      fs.rmSync(tempDir, { recursive: true, force: true });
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

describe('Real PostgreSQL Multi-Connection Concurrency — Automatic Billing Activation & Authorized Closing (M19)', () => {
  let pgHandle: IsolatedPgHandle;
  let pool: Pool;
  const staffTokenHashes: string[] = [];

  async function setClientSession(
    client: PoolClient,
    role: 'postgres' | 'service_role' | 'authenticated',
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
    role: 'postgres' | 'service_role' | 'authenticated',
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
        INSERT INTO auth.users (id, email)
        VALUES ('${OWNER_USER_ID}', 'owner@everytimecreamery.com')
        ON CONFLICT (id) DO NOTHING;

        INSERT INTO public.profiles (id, store_id, role, full_name, cashier_code, is_active)
        VALUES ('${OWNER_USER_ID}', '${STORE_1_ID}', 'owner', 'Owner Concurrency', 'OWN-01', true)
        ON CONFLICT (id) DO UPDATE SET role = 'owner', is_active = true, store_id = EXCLUDED.store_id;
      `);

      for (let i = 1; i <= 5; i += 1) {
        const res = await client.query<{ id: string }>(
          `INSERT INTO public.staff_members (store_id, full_name, cashier_code, is_active)
           VALUES ($1, $2, $3, true) RETURNING id`,
          [STORE_1_ID, `Cashier ${i}`, `C0${i}`]
        );
        const tokenHash = await hashSessionToken(`concurrency-staff-token-${i}-secret-999999`);
        staffTokenHashes.push(tokenHash);
        await client.query(
          `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
           VALUES ($1, $2, $3, NOW() + INTERVAL '12 hours')`,
          [res.rows[0].id, STORE_1_ID, tokenHash]
        );
      }
    } finally {
      client.release();
    }
  }, 60_000);

  afterAll(async () => {
    if (pgHandle) {
      await pgHandle.cleanup();
    }
  }, 30_000);

  it('1. Concurrent Owner login and Staff PIN login create strictly 1 ACTIVE session (1 created, 1 reused, 1 SESSION_STARTED event, zero deadlocks)', async () => {
    // Hold Level 3 advisory lock briefly so both connections race right at the gate
    await withConn('postgres', '', async (gate) => {
      await gate.query('BEGIN');
      await gate.query(
        `SELECT pg_advisory_xact_lock(hashtext('billing_session_terminal_' || $1::text))`,
        [TERMINAL_1_ID]
      );

      const ownerPromise = withConn('authenticated', OWNER_USER_ID, async (c, pid) => {
        const r = await c.query<{
          res: { created: boolean; reused: boolean; session_id: string };
        }>(`SELECT public.ensure_active_billing_session($1, NULL, NULL) AS res`, [STORE_1_ID]);
        return { pid, ...r.rows[0].res };
      });

      const staffPromise = withConn('service_role', '', async (c, pid) => {
        const r = await c.query<{
          res: { created: boolean; reused: boolean; session_id: string };
        }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [
          staffTokenHashes[0],
        ]);
        return { pid, ...r.rows[0].res };
      });

      await sleep(150);
      await gate.query('COMMIT');

      const [ownerRes, staffRes] = await Promise.all([ownerPromise, staffPromise]);
      expect(ownerRes.pid).not.toBe(staffRes.pid);
      expect(ownerRes.session_id).toBe(staffRes.session_id);
      expect([ownerRes.created, staffRes.created].filter(Boolean)).toHaveLength(1);
      expect([ownerRes.reused, staffRes.reused].filter(Boolean)).toHaveLength(1);

      const dbCheck = await gate.query<{ active_cnt: string; start_events: string }>(
        `SELECT
           (SELECT COUNT(*)::TEXT FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE') AS active_cnt,
           (SELECT COUNT(*)::TEXT FROM public.billing_session_events WHERE session_id = $2 AND event_type = 'SESSION_STARTED') AS start_events`,
        [TERMINAL_1_ID, ownerRes.session_id]
      );
      expect(Number(dbCheck.rows[0].active_cnt)).toBe(1);
      expect(Number(dbCheck.rows[0].start_events)).toBe(1);
    });
  }, 30_000);

  it('2. Five simultaneous Staff PIN logins create strictly 1 ACTIVE session (1 created, 4 reused, 1 SESSION_STARTED event)', async () => {
    // Stop previous active session first via Owner
    await withConn('authenticated', OWNER_USER_ID, async (c) => {
      const active = await c.query<{ id: string }>(
        `SELECT id FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
        [TERMINAL_1_ID]
      );
      if (active.rows[0]?.id) {
        await c.query(`SELECT public.stop_billing_session($1, 'Reset for 5-way race')`, [
          active.rows[0].id,
        ]);
      }
    });

    await withConn('postgres', '', async (gate) => {
      await gate.query('BEGIN');
      await gate.query(
        `SELECT pg_advisory_xact_lock(hashtext('billing_session_terminal_' || $1::text))`,
        [TERMINAL_1_ID]
      );

      const promises = staffTokenHashes.map((hash) =>
        withConn('service_role', '', async (c) => {
          const r = await c.query<{
            res: { created: boolean; reused: boolean; session_id: string };
          }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [hash]);
          return r.rows[0].res;
        })
      );

      await sleep(180);
      await gate.query('COMMIT');

      const results = await Promise.all(promises);
      const uniqueIds = new Set(results.map((r) => r.session_id));
      expect(uniqueIds.size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(results.filter((r) => r.reused)).toHaveLength(4);

      const sessionId = results[0].session_id;
      const evCount = await gate.query<{ cnt: string }>(
        `SELECT COUNT(*)::TEXT AS cnt FROM public.billing_session_events WHERE session_id = $1 AND event_type = 'SESSION_STARTED'`,
        [sessionId]
      );
      expect(Number(evCount.rows[0].cnt)).toBe(1);
    });
  }, 30_000);

  it('3. Login activation vs. Authorized Daily Closure serializes cleanly in BOTH lock-winner orders with zero deadlocks', async () => {
    // -------------------------------------------------------------------------
    // Subcase A: Login activation wins Level 3 FIRST -> Authorized closing waits
    // on Level 3, then stops that newly created session and closes the day.
    // -------------------------------------------------------------------------
    await withConn('authenticated', OWNER_USER_ID, async (c) => {
      const active = await c.query<{ id: string }>(
        `SELECT id FROM public.billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
        [TERMINAL_1_ID]
      );
      if (active.rows[0]?.id) {
        await c.query(`SELECT public.stop_billing_session($1, 'Setup Race A')`, [
          active.rows[0].id,
        ]);
      }
    });

    const day1 = await withConn('authenticated', OWNER_USER_ID, async (c) => {
      const r = await c.query<{ res: { business_day_id: string } }>(
        `SELECT public.open_business_day($1, '2026-12-01'::date, 50000, 'Race A day') AS res`,
        [STORE_1_ID]
      );
      return r.rows[0].res.business_day_id;
    });

    const loginConnA = await pool.connect();
    const closeConnA = await pool.connect();
    const monitor = await pool.connect();
    try {
      const closePidRes = await closeConnA.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await setClientSession(loginConnA, 'service_role', '');
      await setClientSession(closeConnA, 'authenticated', OWNER_USER_ID);

      // Login acquires Level 3 first inside open tx
      await loginConnA.query('BEGIN');
      const actA = await loginConnA.query<{ res: { session_id: string; created: boolean } }>(
        `SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`,
        [staffTokenHashes[0]]
      );
      expect(actA.rows[0].res.created).toBe(true);
      const createdSessA = actA.rows[0].res.session_id;

      // Launch concurrent authorized closing -> must block on Level 3
      const closePromiseA = closeConnA.query<{
        res: { status: string; stopped_billing_session_count: number };
      }>(
        `SELECT public.close_business_day_and_stop_billing($1, 'Race A close', true, 'Race A closing') AS res`,
        [day1]
      );

      const blockedA = await waitForBlockedConnection(monitor, closePidRes.rows[0].pid);
      expect(blockedA).toBe(true);

      // Commit login -> closing unblocks, sees the newly active session, stops it, and closes day
      await loginConnA.query('COMMIT');
      const closeResA = await closePromiseA;
      expect(closeResA.rows[0].res.status).toBe('CLOSED');
      expect(closeResA.rows[0].res.stopped_billing_session_count).toBe(1);

      const sessAState = await monitor.query<{ status: string }>(
        `SELECT status FROM public.billing_sessions WHERE id = $1`,
        [createdSessA]
      );
      expect(sessAState.rows[0].status).toBe('STOPPED');
    } finally {
      await loginConnA.query('ROLLBACK').catch(() => {});
      await closeConnA.query('ROLLBACK').catch(() => {});
      await loginConnA.query('RESET ROLE').catch(() => {});
      await closeConnA.query('RESET ROLE').catch(() => {});
      loginConnA.release();
      closeConnA.release();
      monitor.release();
    }

    // -------------------------------------------------------------------------
    // Subcase B: Authorized closing wins Level 3 FIRST -> stops existing session
    // and closes day -> waiting Staff PIN login unblocks and starts a brand-new
    // ACTIVE session without reopening the CLOSED business day.
    // -------------------------------------------------------------------------
    const initialSessB = await withConn('authenticated', OWNER_USER_ID, async (c) => {
      const r = await c.query<{ res: { session_id: string } }>(
        `SELECT public.ensure_active_billing_session($1, NULL, NULL) AS res`,
        [STORE_1_ID]
      );
      return r.rows[0].res.session_id;
    });

    const day2 = await withConn('authenticated', OWNER_USER_ID, async (c) => {
      const r = await c.query<{ res: { business_day_id: string } }>(
        `SELECT public.open_business_day($1, '2026-12-02'::date, 50000, 'Race B day') AS res`,
        [STORE_1_ID]
      );
      return r.rows[0].res.business_day_id;
    });

    const closeConnB = await pool.connect();
    const loginConnB = await pool.connect();
    const monitorB = await pool.connect();
    try {
      const loginPidRes = await loginConnB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await setClientSession(closeConnB, 'authenticated', OWNER_USER_ID);
      await setClientSession(loginConnB, 'service_role', '');

      // Closing wins Level 0 -> Level 3 -> Level 4 -> Level 5 -> Level 7 first
      await closeConnB.query('BEGIN');
      const closeResB = await closeConnB.query<{
        res: { status: string; stopped_billing_session_count: number };
      }>(
        `SELECT public.close_business_day_and_stop_billing($1, 'Race B close', true, 'Race B closing') AS res`,
        [day2]
      );
      expect(closeResB.rows[0].res.status).toBe('CLOSED');
      expect(closeResB.rows[0].res.stopped_billing_session_count).toBe(1);

      // Concurrent Staff PIN login blocks on Level 3 until closing commits
      const loginPromiseB = loginConnB.query<{
        res: { created: boolean; reused: boolean; session_id: string };
      }>(`SELECT public.ensure_active_billing_session_as_staff($1, NULL) AS res`, [
        staffTokenHashes[1],
      ]);

      const blockedB = await waitForBlockedConnection(monitorB, loginPidRes.rows[0].pid);
      expect(blockedB).toBe(true);

      await closeConnB.query('COMMIT');
      const loginResB = await loginPromiseB;
      expect(loginResB.rows[0].res.created).toBe(true);
      expect(loginResB.rows[0].res.reused).toBe(false);
      expect(loginResB.rows[0].res.session_id).not.toBe(initialSessB);

      // Verify initialSessB is STOPPED, new session is ACTIVE, and day2 stays CLOSED
      const verifyB = await monitorB.query<{
        old_status: string;
        new_status: string;
        day_status: string;
        active_cnt: string;
      }>(
        `SELECT
           (SELECT status FROM public.billing_sessions WHERE id = $1) AS old_status,
           (SELECT status FROM public.billing_sessions WHERE id = $2) AS new_status,
           (SELECT status FROM public.business_days WHERE id = $3) AS day_status,
           (SELECT COUNT(*)::TEXT FROM public.billing_sessions WHERE terminal_id = $4 AND status = 'ACTIVE') AS active_cnt`,
        [initialSessB, loginResB.rows[0].res.session_id, day2, TERMINAL_1_ID]
      );
      expect(verifyB.rows[0]).toEqual({
        old_status: 'STOPPED',
        new_status: 'ACTIVE',
        day_status: 'CLOSED',
        active_cnt: '1',
      });
    } finally {
      await closeConnB.query('ROLLBACK').catch(() => {});
      await loginConnB.query('ROLLBACK').catch(() => {});
      await closeConnB.query('RESET ROLE').catch(() => {});
      await loginConnB.query('RESET ROLE').catch(() => {});
      closeConnB.release();
      loginConnB.release();
      monitorB.release();
    }
  }, 45_000);
});
