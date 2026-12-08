// @vitest-environment node
/**
 * Suite B — Real PostgreSQL Multi-Connection Concurrency Tests (Revision 6)
 *
 * Runs against a disposable, isolated real PostgreSQL instance using separate
 * `pg` database connections (distinct `pg_backend_pid()` processes).
 *
 * Isolation & Safety:
 *   - Never contacts production or local Supabase.
 *   - Never reads `.env.local` or production credentials.
 *   - If `TEST_POSTGRES_URL` is set (must point to localhost / 127.0.0.1), creates
 *     and drops an isolated temporary database on that disposable instance.
 *   - Otherwise (including when Docker is unavailable), boots a self-contained
 *     disposable PostgreSQL cluster via `embedded-postgres` in `os.tmpdir()` on an
 *     ephemeral free localhost port with synthetic credentials, then stops and
 *     deletes the data directory in `afterAll`.
 *
 * Scenarios covered:
 *   1. Simultaneous checkout attempts across separate connections (same terminal
 *      distinct orders + same-order idempotent retry race).
 *   2. Duplicate live checkout token consumption race across separate connections.
 *   3. Billing stop versus live checkout contention (both lock-winner orderings).
 *   4. Lock contention across IST midnight (post-lock `clock_timestamp()` under real
 *      lock wait + IST midnight boundary rollover & per-date token sequencing).
 *   5. Concurrent authorization issuance (`prepare_live_checkout` superseding race
 *      for same order_id + issuance racing with billing stop).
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
  pgVersion: string;
  cleanup: () => Promise<void>;
}

const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
const OWNER_USER_ID = '11111111-1111-1111-1111-111111111111';
const SUPABASE_STAFF_1_ID = '22222222-2222-2222-2222-222222222222';
const SUPABASE_STAFF_2_ID = '33333333-3333-3333-3333-333333333333';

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
] as const;

function cleanSqlForIsolatedPg(sql: string): string {
  return sql
    .replace(/CREATE EXTENSION IF NOT EXISTS\s+"[^"]+";/gi, '-- skipped extension')
    .replace(/DO \$\$[\s\S]*?supabase_realtime[\s\S]*?END \$\$;/gi, '-- skipped realtime publication')
    .replace(/ALTER PUBLICATION\s+[^;]+;/gi, '-- skipped publication');
}

function loadMigration(filename: string): string {
  const fullPath = path.join(process.cwd(), 'supabase', 'migrations', filename);
  return cleanSqlForIsolatedPg(fs.readFileSync(fullPath, 'utf-8'));
}

function loadRollback(filename: string): string {
  const fullPath = path.join(process.cwd(), 'supabase', 'rollbacks', filename);
  return cleanSqlForIsolatedPg(fs.readFileSync(fullPath, 'utf-8'));
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function assertDisposableLocalUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1']);
  if (!allowedHosts.has(host)) {
    throw new Error(
      `Refusing to run Suite B against non-local host "${host}". Use a disposable localhost PostgreSQL instance only.`
    );
  }
  // Guard against standard local Supabase port (54322) so local Supabase is never touched.
  if (parsed.port === '54322') {
    throw new Error(
      'Refusing to connect to port 54322 (local Supabase). Suite B requires an isolated disposable PostgreSQL instance.'
    );
  }
  return parsed;
}

async function startDisposablePostgres(): Promise<IsolatedPgHandle> {
  const externalUrl = process.env.TEST_POSTGRES_URL?.trim();

  if (externalUrl) {
    const parsed = assertDisposableLocalUrl(externalUrl);
    const isolatedDbName = `rev6_conc_${crypto.randomBytes(4).toString('hex')}`;
    const adminPool = new Pool({
      connectionString: externalUrl,
      max: 2,
      connectionTimeoutMillis: 10_000,
    });

    await adminPool.query(
      `CREATE DATABASE "${isolatedDbName}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`
    );

    const isolatedUrl = new URL(parsed.toString());
    isolatedUrl.pathname = `/${isolatedDbName}`;

    const pool = new Pool({
      connectionString: isolatedUrl.toString(),
      max: 12,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 10_000,
    });

    const versionRes = await pool.query<{ v: string }>('SELECT version() AS v');
    return {
      pool,
      pgVersion: versionRes.rows[0].v,
      cleanup: async () => {
        await pool.end().catch(() => {});
        try {
          await adminPool.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [isolatedDbName]
          );
          await adminPool.query(`DROP DATABASE IF EXISTS "${isolatedDbName}"`);
        } finally {
          await adminPool.end().catch(() => {});
        }
      },
    };
  }

  // Fallback when Docker / TEST_POSTGRES_URL is not configured:
  // Disposable, isolated real PostgreSQL cluster via embedded-postgres in os.tmpdir().
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everytime-r6-pg-'));
  const port = await allocateEphemeralPort();
  const disposablePassword = `isolated_${crypto.randomBytes(8).toString('hex')}`;

  const embedded = new EmbeddedPostgres({
    databaseDir: tempDir,
    user: 'postgres',
    password: disposablePassword,
    port,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });

  await embedded.initialise();
  await embedded.start();

  // Create a dedicated UTF-8 database (Windows initdb defaults to WIN1252, which cannot store ₹)
  const isolatedDbName = `rev6_conc_${crypto.randomBytes(4).toString('hex')}`;
  const bootstrapPool = new Pool({
    host: '127.0.0.1',
    port,
    user: 'postgres',
    password: disposablePassword,
    database: 'postgres',
    max: 1,
    connectionTimeoutMillis: 10_000,
  });
  try {
    await bootstrapPool.query(
      `CREATE DATABASE "${isolatedDbName}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`
    );
  } finally {
    await bootstrapPool.end().catch(() => {});
  }

  const pool = new Pool({
    host: '127.0.0.1',
    port,
    user: 'postgres',
    password: disposablePassword,
    database: isolatedDbName,
    max: 12,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000,
  });

  const versionRes = await pool.query<{ v: string }>('SELECT version() AS v');
  return {
    pool,
    pgVersion: versionRes.rows[0].v,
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
  monitorClient: PoolClient,
  targetPid: number,
  timeoutMs = 5_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await monitorClient.query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM pg_stat_activity
         WHERE pid = $1
           AND wait_event_type = 'Lock'
       ) AS waiting`,
      [targetPid]
    );
    if (res.rows[0]?.waiting) {
      return true;
    }
    await sleep(25);
  }
  return false;
}

describe('Suite B — Real PostgreSQL Multi-Connection Concurrency Tests (Revision 6)', () => {
  let handle: IsolatedPgHandle | undefined;
  let pool: Pool;

  let pinStaffMemberId: string;
  let pinStaffTokenHash: string;
  let pinStaff2MemberId: string;
  let pinStaff2TokenHash: string;
  let activeSessionId: string;
  let menuItemId: string;
  let menuItemPrice: number;
  let expectedTax: number;
  let expectedTotal: number;
  let singleItemJson: string;
  let cashPaymentJson: string;

  async function withConnection<T>(
    role: 'postgres' | 'service_role' | 'authenticated' | 'anon',
    uid: string,
    fn: (client: PoolClient, backendPid: number) => Promise<T>
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(`SET lock_timeout = '8000ms'`);
      await client.query(`SET statement_timeout = '15000ms'`);
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const pid = Number(pidRes.rows[0].pid);

      await client.query(`SET ROLE ${role}`);
      await client.query(`SELECT pg_catalog.set_config('request.jwt.claim.sub', $1, false)`, [uid]);
      await client.query(`SELECT pg_catalog.set_config('request.jwt.claim.role', $1, false)`, [
        role === 'postgres' ? '' : role,
      ]);

      return await fn(client, pid);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.query('RESET ROLE').catch(() => {});
      await client.query('RESET ALL').catch(() => {});
      client.release();
    }
  }

  beforeAll(async () => {
    handle = await startDisposablePostgres();
    pool = handle.pool;

    const admin = await pool.connect();
    try {
      await admin.query(`SET statement_timeout = '30000ms'`);

      // 1. Setup Supabase-compatible auth schema and roles in disposable PostgreSQL
      await admin.query(`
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

      // 2. Apply migrations 00-02
      for (const file of MIGRATION_FILES_PRE) {
        await admin.query(loadMigration(file));
      }

      await admin.query(`
        GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
        GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
        GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
        GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
      `);

      // 3. Apply migrations 03-17 (including Pre-M15, M15, M16, M17)
      for (const file of MIGRATION_FILES_POST) {
        await admin.query(loadMigration(file));
      }

      // 4. Seed Owner, Supabase Staff 1 & 2, and PIN Staff A & B
      await admin.query(`
        INSERT INTO auth.users (id, email, email_confirmed_at)
        VALUES
          ('${OWNER_USER_ID}', 'owner@everytimecreamery.com', now()),
          ('${SUPABASE_STAFF_1_ID}', 'staff1@everytimecreamery.com', now()),
          ('${SUPABASE_STAFF_2_ID}', 'staff2@everytimecreamery.com', now());

        SELECT public.bootstrap_initial_owner('owner@everytimecreamery.com');

        INSERT INTO public.profiles (id, store_id, role, full_name, is_active)
        VALUES
          ('${SUPABASE_STAFF_1_ID}', '${STORE_1_ID}', 'staff', 'Staff One', true),
          ('${SUPABASE_STAFF_2_ID}', '${STORE_1_ID}', 'staff', 'Staff Two', true)
        ON CONFLICT (id) DO UPDATE
        SET store_id = EXCLUDED.store_id, role = 'staff', is_active = true;
      `);

      const pin1Res = await admin.query<{ id: string }>(
        `INSERT INTO public.staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
         VALUES ($1, 'PIN Cashier A', 'PIN-A1', 'hash_a', true)
         RETURNING id`,
        [STORE_1_ID]
      );
      pinStaffMemberId = pin1Res.rows[0].id;
      pinStaffTokenHash = await hashSessionToken('suite-b-pin-token-a');

      const pin2Res = await admin.query<{ id: string }>(
        `INSERT INTO public.staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
         VALUES ($1, 'PIN Cashier B', 'PIN-B2', 'hash_b', true)
         RETURNING id`,
        [STORE_1_ID]
      );
      pinStaff2MemberId = pin2Res.rows[0].id;
      pinStaff2TokenHash = await hashSessionToken('suite-b-pin-token-b');

      await admin.query(
        `INSERT INTO public.staff_sessions (staff_member_id, store_id, token_hash, expires_at)
         VALUES
           ($1, $2, $3, now() + interval '8 hours'),
           ($4, $2, $5, now() + interval '8 hours')`,
        [pinStaffMemberId, STORE_1_ID, pinStaffTokenHash, pinStaff2MemberId, pinStaff2TokenHash]
      );

      // Pick a deterministic 0-variant Gelato item
      const itemRes = await admin.query<{ id: string; base_price_paise: string }>(
        `SELECT mi.id, mi.base_price_paise::text AS base_price_paise
         FROM public.menu_items mi
         WHERE mi.category_id = 'gelato'
           AND mi.is_available = true
           AND mi.is_archived = false
           AND NOT EXISTS (
             SELECT 1 FROM public.menu_variants mv
             WHERE mv.menu_item_id = mi.id AND mv.is_archived = false
           )
         ORDER BY mi.id ASC
         LIMIT 1`
      );
      menuItemId = itemRes.rows[0].id;
      menuItemPrice = Number(itemRes.rows[0].base_price_paise);
      expectedTax = Math.floor((menuItemPrice * 500 + 5000) / 10000);
      expectedTotal = menuItemPrice + expectedTax;
      singleItemJson = JSON.stringify([
        { menu_item_id: menuItemId, quantity: 1, expected_unit_price_paise: menuItemPrice },
      ]);
      cashPaymentJson = JSON.stringify([
        { method: 'cash', amount_paise: expectedTotal, upi_utr: null },
      ]);
    } finally {
      admin.release();
    }

    // Start initial active billing session as authenticated staff
    activeSessionId = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const res = await client.query<{ res: { session_id: string } }>(
        `SELECT public.start_billing_session($1, $2, $3) AS res`,
        [STORE_1_ID, TERMINAL_1_ID, pinStaffMemberId]
      );
      return res.rows[0].res.session_id;
    });
  }, 60_000);

  afterAll(async () => {
    if (handle) {
      await handle.cleanup();
    }
  }, 30_000);

  it('1. Simultaneous checkout attempts across separate connections serialize cleanly without deadlocks or duplicate tokens', async () => {
    expect(handle?.pgVersion).toMatch(/PostgreSQL/i);

    // Part A: 4 separate backend connections simultaneously minting + completing distinct orders on Terminal 1
    const orderIds = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];

    // Hold terminal advisory lock briefly on a barrier connection so all 4 checkouts contend concurrently
    const barrier = await pool.connect();
    let barrierHeld = false;
    try {
      await barrier.query('BEGIN');
      await barrier.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('billing_session_terminal_' || $1::text))`,
        [TERMINAL_1_ID]
      );
      barrierHeld = true;

      const workers = orderIds.map((orderId, idx) => {
        const usePinStaff = idx % 2 === 1;
        if (usePinStaff) {
          const tokenHash = idx === 1 ? pinStaffTokenHash : pinStaff2TokenHash;
          const staffId = idx === 1 ? pinStaffMemberId : pinStaff2MemberId;
          return withConnection('service_role', '', async (client, pid) => {
            const prep = await client.query<{ res: { live_checkout_token: string } }>(
              `SELECT public.prepare_live_checkout_as_staff(
                 $1, $2, $3, $4::jsonb, 0, NULL, NULL, $5::jsonb, $6, $7, $8, $9, 120
               ) AS res`,
              [
                tokenHash,
                orderId,
                TERMINAL_1_ID,
                singleItemJson,
                cashPaymentJson,
                menuItemPrice,
                expectedTotal,
                staffId,
                activeSessionId,
              ]
            );
            const liveToken = prep.rows[0].res.live_checkout_token;
            const done = await client.query<{
              res: { status: string; token_seq: number; order_id: string; idempotent: boolean };
            }>(
              `SELECT public.complete_pos_checkout_as_staff(
                 $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, $10, 'LIVE'
               ) AS res`,
              [
                tokenHash,
                orderId,
                TERMINAL_1_ID,
                singleItemJson,
                cashPaymentJson,
                menuItemPrice,
                expectedTotal,
                staffId,
                activeSessionId,
                liveToken,
              ]
            );
            return { pid, result: done.rows[0].res };
          });
        }

        const actorUid = idx === 0 ? SUPABASE_STAFF_1_ID : SUPABASE_STAFF_2_ID;
        return withConnection('authenticated', actorUid, async (client, pid) => {
          const prep = await client.query<{ res: { live_checkout_token: string } }>(
            `SELECT public.prepare_live_checkout(
               $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
             ) AS res`,
            [
              orderId,
              TERMINAL_1_ID,
              singleItemJson,
              cashPaymentJson,
              menuItemPrice,
              expectedTotal,
              pinStaffMemberId,
              activeSessionId,
            ]
          );
          const liveToken = prep.rows[0].res.live_checkout_token;
          const done = await client.query<{
            res: { status: string; token_seq: number; order_id: string; idempotent: boolean };
          }>(
            `SELECT public.complete_pos_checkout(
               $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
             ) AS res`,
            [
              orderId,
              TERMINAL_1_ID,
              singleItemJson,
              cashPaymentJson,
              actorUid,
              menuItemPrice,
              expectedTotal,
              pinStaffMemberId,
              activeSessionId,
              liveToken,
            ]
          );
          return { pid, result: done.rows[0].res };
        });
      });

      // Wait briefly so all 4 connections queue behind the terminal lock, then release simultaneously
      await sleep(150);
      await barrier.query('COMMIT');
      barrierHeld = false;

      const settled = await Promise.all(workers);
      const distinctPids = new Set(settled.map((s) => s.pid));
      expect(distinctPids.size).toBe(4);

      const seqs = settled.map((s) => s.result.token_seq).sort((a, b) => a - b);
      expect(seqs).toEqual([1, 2, 3, 4]);
      for (const s of settled) {
        expect(s.result.status).toBe('COMPLETED');
        expect(s.result.idempotent).toBe(false);
      }
    } finally {
      if (barrierHeld) {
        await barrier.query('ROLLBACK').catch(() => {});
      }
      barrier.release();
    }

    // Part B: Same-order simultaneous retry race on 2 separate connections
    const sharedOrderId = crypto.randomUUID();
    const sharedToken = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const prep = await client.query<{ res: { live_checkout_token: string } }>(
        `SELECT public.prepare_live_checkout(
           $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
         ) AS res`,
        [
          sharedOrderId,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
        ]
      );
      return prep.rows[0].res.live_checkout_token;
    });

    const retryBarrier = await pool.connect();
    let retryBarrierHeld = false;
    try {
      await retryBarrier.query('BEGIN');
      await retryBarrier.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || $1::text))`,
        [sharedOrderId]
      );
      retryBarrierHeld = true;

      const submitSameOrder = () =>
        withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client, pid) => {
          const done = await client.query<{ res: { status: string; idempotent: boolean; token_seq: number } }>(
            `SELECT public.complete_pos_checkout(
               $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
             ) AS res`,
            [
              sharedOrderId,
              TERMINAL_1_ID,
              singleItemJson,
              cashPaymentJson,
              SUPABASE_STAFF_1_ID,
              menuItemPrice,
              expectedTotal,
              pinStaffMemberId,
              activeSessionId,
              sharedToken,
            ]
          );
          return { pid, res: done.rows[0].res };
        });

      const p1 = submitSameOrder();
      const p2 = submitSameOrder();
      await sleep(120);
      await retryBarrier.query('COMMIT');
      retryBarrierHeld = false;

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.pid).not.toBe(r2.pid);
      expect([r1.res.idempotent, r2.res.idempotent].sort()).toEqual([false, true]);
      expect(r1.res.token_seq).toBe(r2.res.token_seq);

      const dbCounts = await withConnection('postgres', '', async (client) => {
        const ordersCnt = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM public.orders WHERE id = $1`,
          [sharedOrderId]
        );
        const payCnt = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM public.payments WHERE order_id = $1`,
          [sharedOrderId]
        );
        return { orders: Number(ordersCnt.rows[0].cnt), payments: Number(payCnt.rows[0].cnt) };
      });
      expect(dbCounts).toEqual({ orders: 1, payments: 1 });
    } finally {
      if (retryBarrierHeld) {
        await retryBarrier.query('ROLLBACK').catch(() => {});
      }
      retryBarrier.release();
    }
  }, 25_000);

  it('2. Duplicate live checkout token consumption race allows strictly one order and rejects replay', async () => {
    const orderA = crypto.randomUUID();
    const orderB = crypto.randomUUID();

    // Mint ONE token bound to orderA
    const singleToken = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const prep = await client.query<{ res: { live_checkout_token: string } }>(
        `SELECT public.prepare_live_checkout(
           $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
         ) AS res`,
        [
          orderA,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
        ]
      );
      return prep.rows[0].res.live_checkout_token;
    });

    // Conn 1 consumes token inside an explicit tx and pauses before COMMIT while Conn 2 races with the SAME token for orderB
    const conn1 = await pool.connect();
    const conn2 = await pool.connect();
    const monitor = await pool.connect();
    try {
      await conn1.query(`SET lock_timeout = '8000ms'; SET statement_timeout = '15000ms';`);
      await conn2.query(`SET lock_timeout = '8000ms'; SET statement_timeout = '15000ms';`);

      const pid1 = Number((await conn1.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      const pid2 = Number((await conn2.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      expect(pid1).not.toBe(pid2);

      // Configure authenticated Staff 1 on both separate connections
      for (const c of [conn1, conn2]) {
        await c.query(`SET ROLE authenticated`);
        await c.query(`SELECT pg_catalog.set_config('request.jwt.claim.sub', $1, false)`, [SUPABASE_STAFF_1_ID]);
        await c.query(`SELECT pg_catalog.set_config('request.jwt.claim.role', 'authenticated', false)`);
      }

      await conn1.query('BEGIN');
      const res1 = await conn1.query<{ res: { status: string; order_id: string } }>(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         ) AS res`,
        [
          orderA,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          SUPABASE_STAFF_1_ID,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
          singleToken,
        ]
      );
      expect(res1.rows[0].res.status).toBe('COMPLETED');

      // Launch Conn 2 trying to consume the exact same token for orderB while Conn 1 holds locks
      const conn2Promise = conn2.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         ) AS res`,
        [
          orderB,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          SUPABASE_STAFF_1_ID,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
          singleToken,
        ]
      );

      // Verify Conn 2 is genuinely blocked waiting on PostgreSQL locks until Conn 1 commits
      const isBlocked = await waitForBlockedConnection(monitor, pid2, 4_000);
      expect(isBlocked).toBe(true);

      await conn1.query('COMMIT');

      await expect(conn2Promise).rejects.toThrow(/already been used|replay rejected/i);

      // Verify DB state: only orderA exists, orderB does NOT exist, token consumed strictly by orderA
      const audit = await withConnection('postgres', '', async (client) => {
        const ordersRes = await client.query<{ id: string }>(
          `SELECT id FROM public.orders WHERE id IN ($1, $2)`,
          [orderA, orderB]
        );
        const authRes = await client.query<{ consumed_order_id: string; consumed_at: string | null }>(
          `SELECT consumed_order_id, consumed_at::text
           FROM public.live_checkout_authorizations
           WHERE order_id = $1 AND revoked_at IS NULL`,
          [orderA]
        );
        return { orders: ordersRes.rows.map((r) => r.id), auth: authRes.rows };
      });

      expect(audit.orders).toEqual([orderA]);
      expect(audit.auth).toHaveLength(1);
      expect(audit.auth[0].consumed_order_id).toBe(orderA);
      expect(audit.auth[0].consumed_at).toBeTruthy();
    } finally {
      await conn1.query('ROLLBACK').catch(() => {});
      await conn2.query('ROLLBACK').catch(() => {});
      for (const c of [conn1, conn2]) {
        await c.query('RESET ROLE').catch(() => {});
        await c.query('RESET ALL').catch(() => {});
        c.release();
      }
      monitor.release();
    }
  }, 25_000);

  it('3. Billing stop versus live checkout serializes cleanly in both lock-winner orderings with zero deadlocks', async () => {
    // -------------------------------------------------------------------------
    // Subcase A: stop_billing_session acquires Level 3 first; live checkout waits
    // and MUST fail closed after stop commits (token stays unconsumed, no order).
    // -------------------------------------------------------------------------
    const orderAfterStop = crypto.randomUUID();
    const tokenBeforeStop = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const prep = await client.query<{ res: { live_checkout_token: string } }>(
        `SELECT public.prepare_live_checkout(
           $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
         ) AS res`,
        [
          orderAfterStop,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
        ]
      );
      return prep.rows[0].res.live_checkout_token;
    });

    const stopConn = await pool.connect();
    const checkoutConn = await pool.connect();
    const monitor = await pool.connect();
    try {
      await stopConn.query(`SET lock_timeout = '8000ms'; SET statement_timeout = '15000ms';`);
      await checkoutConn.query(`SET lock_timeout = '8000ms'; SET statement_timeout = '15000ms';`);

      const stopPid = Number((await stopConn.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      const checkoutPid = Number(
        (await checkoutConn.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      );
      expect(stopPid).not.toBe(checkoutPid);

      await stopConn.query(`SET ROLE authenticated`);
      await stopConn.query(`SELECT pg_catalog.set_config('request.jwt.claim.sub', $1, false)`, [OWNER_USER_ID]);
      await stopConn.query(`SELECT pg_catalog.set_config('request.jwt.claim.role', 'authenticated', false)`);

      await checkoutConn.query(`SET ROLE authenticated`);
      await checkoutConn.query(`SELECT pg_catalog.set_config('request.jwt.claim.sub', $1, false)`, [
        SUPABASE_STAFF_1_ID,
      ]);
      await checkoutConn.query(`SELECT pg_catalog.set_config('request.jwt.claim.role', 'authenticated', false)`);

      // Owner begins stopping billing session (acquires Levels 3 -> 4 -> 5)
      await stopConn.query('BEGIN');
      await stopConn.query(`SELECT public.stop_billing_session($1, 'Shift close race A')`, [activeSessionId]);

      // Staff simultaneously submits live checkout (acquires Levels 1 -> 2, blocks on Level 3)
      const checkoutPromise = checkoutConn.query(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         ) AS res`,
        [
          orderAfterStop,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          SUPABASE_STAFF_1_ID,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
          tokenBeforeStop,
        ]
      );

      expect(await waitForBlockedConnection(monitor, checkoutPid, 4_000)).toBe(true);

      await stopConn.query('COMMIT');
      await expect(checkoutPromise).rejects.toThrow(/Billing session inactive|STOPPED/i);

      // Verify orderAfterStop was NOT created and token was NOT consumed
      const postStopCheck = await withConnection('postgres', '', async (client) => {
        const ord = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM public.orders WHERE id = $1`,
          [orderAfterStop]
        );
        const tok = await client.query<{ consumed_at: string | null }>(
          `SELECT consumed_at::text FROM public.live_checkout_authorizations WHERE order_id = $1`,
          [orderAfterStop]
        );
        return { orderCount: Number(ord.rows[0].cnt), consumedAt: tok.rows[0]?.consumed_at ?? null };
      });
      expect(postStopCheck).toEqual({ orderCount: 0, consumedAt: null });

      // -----------------------------------------------------------------------
      // Subcase B: live checkout acquires Level 3 first; stop_billing_session
      // waits on Level 3, then stops cleanly with accurate post-commit order_count.
      // -----------------------------------------------------------------------
      const session2Id = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
        const r = await client.query<{ res: { session_id: string } }>(
          `SELECT public.start_billing_session($1, $2, $3) AS res`,
          [STORE_1_ID, TERMINAL_1_ID, pinStaffMemberId]
        );
        return r.rows[0].res.session_id;
      });

      const orderBeforeStop = crypto.randomUUID();
      const tokenForSession2 = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
        const prep = await client.query<{ res: { live_checkout_token: string } }>(
          `SELECT public.prepare_live_checkout(
             $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
           ) AS res`,
          [
            orderBeforeStop,
            TERMINAL_1_ID,
            singleItemJson,
            cashPaymentJson,
            menuItemPrice,
            expectedTotal,
            pinStaffMemberId,
            session2Id,
          ]
        );
        return prep.rows[0].res.live_checkout_token;
      });

      // Staff begins checkout (acquires Levels 1 -> 2 -> 3 -> 4 -> 5 -> 6)
      await checkoutConn.query('BEGIN');
      const liveDone = await checkoutConn.query<{ res: { status: string; order_id: string } }>(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         ) AS res`,
        [
          orderBeforeStop,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          SUPABASE_STAFF_1_ID,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          session2Id,
          tokenForSession2,
        ]
      );
      expect(liveDone.rows[0].res.status).toBe('COMPLETED');

      // Owner calls stop_billing_session concurrently -> blocks on Level 3
      const stopPromise = stopConn.query<{ res: { status: string; order_count: number; sales_total_paise: number } }>(
        `SELECT public.stop_billing_session($1, 'Shift close race B') AS res`,
        [session2Id]
      );

      expect(await waitForBlockedConnection(monitor, stopPid, 4_000)).toBe(true);

      await checkoutConn.query('COMMIT');

      const stopRes = await stopPromise;
      expect(stopRes.rows[0].res.status).toBe('STOPPED');
      expect(stopRes.rows[0].res.order_count).toBe(1);
      expect(stopRes.rows[0].res.sales_total_paise).toBe(expectedTotal);
    } finally {
      await stopConn.query('ROLLBACK').catch(() => {});
      await checkoutConn.query('ROLLBACK').catch(() => {});
      for (const c of [stopConn, checkoutConn]) {
        await c.query('RESET ROLE').catch(() => {});
        await c.query('RESET ALL').catch(() => {});
        c.release();
      }
      monitor.release();
    }

    // Restart an active billing session for remaining tests
    activeSessionId = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const r = await client.query<{ res: { session_id: string } }>(
        `SELECT public.start_billing_session($1, $2, $3) AS res`,
        [STORE_1_ID, TERMINAL_1_ID, pinStaffMemberId]
      );
      return r.rows[0].res.session_id;
    });
  }, 25_000);

  it('4. Lock contention stamps post-lock clock_timestamp() and cleanly assigns IST midnight business dates & per-date token sequences', async () => {
    // Part A: Prove post-lock clock_timestamp() (not stale transaction-start now()) under real lock contention
    const delayedLockOrderId = crypto.randomUUID();
    const lockToken = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const prep = await client.query<{ res: { live_checkout_token: string } }>(
        `SELECT public.prepare_live_checkout(
           $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
         ) AS res`,
        [
          delayedLockOrderId,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
        ]
      );
      return prep.rows[0].res.live_checkout_token;
    });

    const holder = await pool.connect();
    const waiter = await pool.connect();
    const monitor = await pool.connect();
    try {
      await holder.query(`SET lock_timeout = '8000ms'; SET statement_timeout = '15000ms';`);
      await waiter.query(`SET lock_timeout = '8000ms'; SET statement_timeout = '15000ms';`);
      const waiterPid = Number((await waiter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid);

      await waiter.query(`SET ROLE authenticated`);
      await waiter.query(`SELECT pg_catalog.set_config('request.jwt.claim.sub', $1, false)`, [SUPABASE_STAFF_1_ID]);
      await waiter.query(`SELECT pg_catalog.set_config('request.jwt.claim.role', 'authenticated', false)`);

      // Holder acquires Level 3 terminal lock
      await holder.query('BEGIN');
      await holder.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('billing_session_terminal_' || $1::text))`,
        [TERMINAL_1_ID]
      );

      // Waiter starts transaction and captures transaction-start now() BEFORE blocking on Level 3
      await waiter.query('BEGIN');
      const txStartRes = await waiter.query<{ tx_start_ms: string }>(
        `SELECT (EXTRACT(EPOCH FROM pg_catalog.now()) * 1000)::bigint::text AS tx_start_ms`
      );
      const txStartMs = Number(txStartRes.rows[0].tx_start_ms);

      const waiterCheckoutPromise = waiter.query<{
        res: { server_received_at: string; business_date: string; status: string };
      }>(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         ) AS res`,
        [
          delayedLockOrderId,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          SUPABASE_STAFF_1_ID,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
          lockToken,
        ]
      );

      expect(await waitForBlockedConnection(monitor, waiterPid, 4_000)).toBe(true);

      // Hold the lock for 350ms so clock_timestamp() advances clearly beyond tx_start now()
      await sleep(350);
      await holder.query('COMMIT');

      const waiterRes = await waiterCheckoutPromise;
      await waiter.query('COMMIT');

      expect(waiterRes.rows[0].res.status).toBe('COMPLETED');
      const serverReceivedMs = new Date(waiterRes.rows[0].res.server_received_at).getTime();
      expect(serverReceivedMs - txStartMs).toBeGreaterThanOrEqual(250);
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await waiter.query('ROLLBACK').catch(() => {});
      await waiter.query('RESET ROLE').catch(() => {});
      await waiter.query('RESET ALL').catch(() => {});
      holder.release();
      waiter.release();
      monitor.release();
    }

    // Part B: Verify IST Midnight rollover boundary (23:59:59 IST -> previous date; 00:00:00 IST -> next date)
    // and concurrent cross-date contention (Owner approving previous-IST-day offline order while Staff runs live checkout)
    const boundaryDates = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const res = await client.query<{
        before_midnight: string;
        at_midnight: string;
        after_midnight_1am: string;
        prev_day_ist: string;
        today_ist: string;
      }>(
        `SELECT
           public.resolve_business_date($1::uuid, '2026-11-30T23:59:59+05:30'::timestamptz)::text AS before_midnight,
           public.resolve_business_date($1::uuid, '2026-12-01T00:00:00+05:30'::timestamptz)::text AS at_midnight,
           public.resolve_business_date($1::uuid, '2026-12-01T01:30:00+05:30'::timestamptz)::text AS after_midnight_1am,
           public.resolve_business_date($1::uuid, pg_catalog.clock_timestamp() - INTERVAL '1 day')::text AS prev_day_ist,
           public.resolve_business_date($1::uuid, pg_catalog.clock_timestamp())::text AS today_ist`,
        [STORE_1_ID]
      );
      return res.rows[0];
    });

    expect(boundaryDates.before_midnight).toBe('2026-11-30');
    expect(boundaryDates.at_midnight).toBe('2026-12-01');
    expect(boundaryDates.after_midnight_1am).toBe('2026-12-01');

    // Replace active session with an overnight ACTIVE session started 26 hours ago (spanning IST midnight)
    await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      await client.query(`SELECT public.stop_billing_session($1, 'Setup overnight shift simulation')`, [
        activeSessionId,
      ]);
    });
    activeSessionId = await withConnection('postgres', '', async (client) => {
      const r = await client.query<{ id: string }>(
        `INSERT INTO public.billing_sessions (
           store_id, terminal_id, staff_member_id, started_at, started_by, status, created_at, updated_at
         ) VALUES (
           $1, $2, $3, now() - INTERVAL '26 hours', $4, 'ACTIVE', now() - INTERVAL '26 hours', now() - INTERVAL '26 hours'
         )
         RETURNING id`,
        [STORE_1_ID, TERMINAL_1_ID, pinStaffMemberId, SUPABASE_STAFF_1_ID]
      );
      return r.rows[0].id;
    });

    // Queue an offline order claimed at 23:59:59 IST of the previous IST business date
    const prevDateOrderId = crypto.randomUUID();
    const prevIstTimestamp = `${boundaryDates.prev_day_ist}T23:59:59+05:30`;
    const queuedOffline = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const r = await client.query<{
        res: {
          delayed_review: boolean;
          claimed_business_date: string;
          claimed_business_date_valid: boolean;
          server_received_date: string;
        };
      }>(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5::timestamptz, NULL, $6, $7, $8, $9, $10, NULL, 'OFFLINE_SYNC'
         ) AS res`,
        [
          prevDateOrderId,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          prevIstTimestamp,
          SUPABASE_STAFF_1_ID,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
        ]
      );
      return r.rows[0].res;
    });

    expect(queuedOffline.delayed_review).toBe(true);
    expect(queuedOffline.claimed_business_date_valid).toBe(true);
    expect(queuedOffline.claimed_business_date).toBe(boundaryDates.prev_day_ist);
    expect(queuedOffline.server_received_date).toBe(boundaryDates.today_ist);

    // Prepare a live checkout for today's IST date
    const todayLiveOrderId = crypto.randomUUID();
    const todayLiveToken = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const prep = await client.query<{ res: { live_checkout_token: string } }>(
        `SELECT public.prepare_live_checkout(
           $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
         ) AS res`,
        [
          todayLiveOrderId,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
        ]
      );
      return prep.rows[0].res.live_checkout_token;
    });

    // Concurrently run Owner approval for prev_day_ist (Conn 1) AND Staff live checkout for today_ist (Conn 2)
    // behind a Level 3 barrier to force real contention across the two IST business dates
    const midnightBarrier = await pool.connect();
    let midnightBarrierHeld = false;
    try {
      await midnightBarrier.query('BEGIN');
      await midnightBarrier.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('billing_session_terminal_' || $1::text))`,
        [TERMINAL_1_ID]
      );
      midnightBarrierHeld = true;

      const ownerApprovePromise = withConnection('authenticated', OWNER_USER_ID, async (client, pid) => {
        const r = await client.query<{
          res: { review_status: string; approved_business_date: string; token_seq: number };
        }>(
          `SELECT public.review_delayed_offline_order($1, 'APPROVED', 'Verified midnight slip', 'CLAIMED_DATE', NULL) AS res`,
          [prevDateOrderId]
        );
        return { pid, res: r.rows[0].res };
      });

      const staffLivePromise = withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client, pid) => {
        const r = await client.query<{
          res: { status: string; business_date: string; token_seq: number };
        }>(
          `SELECT public.complete_pos_checkout(
             $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
           ) AS res`,
          [
            todayLiveOrderId,
            TERMINAL_1_ID,
            singleItemJson,
            cashPaymentJson,
            SUPABASE_STAFF_1_ID,
            menuItemPrice,
            expectedTotal,
            pinStaffMemberId,
            activeSessionId,
            todayLiveToken,
          ]
        );
        return { pid, res: r.rows[0].res };
      });

      await sleep(150);
      await midnightBarrier.query('COMMIT');
      midnightBarrierHeld = false;

      const [approved, live] = await Promise.all([ownerApprovePromise, staffLivePromise]);
      expect(approved.pid).not.toBe(live.pid);

      // Previous IST date gets independent token_seq = 1; today IST date continues its own sequence (> 1)
      expect(approved.res.review_status).toBe('APPROVED');
      expect(approved.res.approved_business_date).toBe(boundaryDates.prev_day_ist);
      expect(approved.res.token_seq).toBe(1);

      expect(live.res.status).toBe('COMPLETED');
      expect(live.res.business_date).toBe(boundaryDates.today_ist);
      expect(live.res.token_seq).toBeGreaterThan(1);

      // Verify billing session remains ACTIVE across IST midnight & Owner/Staff reporting parity matches on both dates
      const [ownerPrev, pinPrev] = await Promise.all([
        withConnection('authenticated', OWNER_USER_ID, async (client) => {
          const r = await client.query<{ res: { finalized_sales: { order_count: number; net_sales_paise: number } } }>(
            `SELECT public.get_finalized_sales_summary($1, $2::date, $2::date) AS res`,
            [STORE_1_ID, boundaryDates.prev_day_ist]
          );
          return r.rows[0].res.finalized_sales;
        }),
        withConnection('service_role', '', async (client) => {
          const r = await client.query<{ res: { finalized_sales: { order_count: number; net_sales_paise: number } } }>(
            `SELECT public.get_finalized_sales_summary_as_staff($1, $2::date, $2::date) AS res`,
            [pinStaffTokenHash, boundaryDates.prev_day_ist]
          );
          return r.rows[0].res.finalized_sales;
        }),
      ]);

      expect(ownerPrev.order_count).toBe(1);
      expect(ownerPrev.net_sales_paise).toBe(expectedTotal);
      expect(pinPrev).toEqual(ownerPrev);
    } finally {
      if (midnightBarrierHeld) {
        await midnightBarrier.query('ROLLBACK').catch(() => {});
      }
      midnightBarrier.release();
    }
  }, 25_000);

  it('5. Concurrent authorization issuance supersedes older tokens atomically and leaves strictly one active token', async () => {
    const contestedOrderId = crypto.randomUUID();
    const issuanceCount = 5;

    // Hold Level 1 order advisory lock so all 5 prepare_live_checkout connections contend simultaneously
    const prepBarrier = await pool.connect();
    let prepBarrierHeld = false;
    let issuedTokens: Array<{ pid: number; token: string; authId: string }> = [];

    try {
      await prepBarrier.query('BEGIN');
      await prepBarrier.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || $1::text))`,
        [contestedOrderId]
      );
      prepBarrierHeld = true;

      const prepareWorkers = Array.from({ length: issuanceCount }, () =>
        withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client, pid) => {
          const res = await client.query<{
            res: { authorization_id: string; live_checkout_token: string };
          }>(
            `SELECT public.prepare_live_checkout(
               $1, $2, $3::jsonb, 0, NULL, NULL, $4::jsonb, $5, $6, $7, $8, 120
             ) AS res`,
            [
              contestedOrderId,
              TERMINAL_1_ID,
              singleItemJson,
              cashPaymentJson,
              menuItemPrice,
              expectedTotal,
              pinStaffMemberId,
              activeSessionId,
            ]
          );
          return {
            pid,
            token: res.rows[0].res.live_checkout_token,
            authId: res.rows[0].res.authorization_id,
          };
        })
      );

      await sleep(150);
      await prepBarrier.query('COMMIT');
      prepBarrierHeld = false;

      issuedTokens = await Promise.all(prepareWorkers);
    } finally {
      if (prepBarrierHeld) {
        await prepBarrier.query('ROLLBACK').catch(() => {});
      }
      prepBarrier.release();
    }

    // All 5 connections had distinct backend PIDs and minted 5 distinct raw tokens
    expect(new Set(issuedTokens.map((t) => t.pid)).size).toBe(issuanceCount);
    expect(new Set(issuedTokens.map((t) => t.token)).size).toBe(issuanceCount);

    // Inspect database table: strictly 1 active (unrevoked, unconsumed) authorization; 4 SUPERSEDED
    const authRows = await withConnection('postgres', '', async (client) => {
      const r = await client.query<{
        id: string;
        revoked_at: string | null;
        revoked_reason: string | null;
        consumed_at: string | null;
      }>(
        `SELECT id, revoked_at::text, revoked_reason, consumed_at::text
         FROM public.live_checkout_authorizations
         WHERE order_id = $1`,
        [contestedOrderId]
      );
      return r.rows;
    });

    expect(authRows).toHaveLength(issuanceCount);
    const activeRows = authRows.filter((r) => r.revoked_at === null && r.consumed_at === null);
    const supersededRows = authRows.filter((r) => r.revoked_at !== null && r.revoked_reason === 'SUPERSEDED');
    expect(activeRows).toHaveLength(1);
    expect(supersededRows).toHaveLength(issuanceCount - 1);

    const survivingAuthId = activeRows[0].id;
    const survivingToken = issuedTokens.find((t) => t.authId === survivingAuthId);
    const revokedTokens = issuedTokens.filter((t) => t.authId !== survivingAuthId);
    expect(survivingToken).toBeDefined();

    // Every superseded token MUST be rejected on complete_pos_checkout
    for (const revoked of revokedTokens) {
      await expect(
        withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
          await client.query(
            `SELECT public.complete_pos_checkout(
               $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
             )`,
            [
              contestedOrderId,
              TERMINAL_1_ID,
              singleItemJson,
              cashPaymentJson,
              SUPABASE_STAFF_1_ID,
              menuItemPrice,
              expectedTotal,
              pinStaffMemberId,
              activeSessionId,
              revoked.token,
            ]
          );
        })
      ).rejects.toThrow(/revoked/i);
    }

    // Only the single surviving token succeeds
    const finalRes = await withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
      const r = await client.query<{ res: { status: string; order_id: string } }>(
        `SELECT public.complete_pos_checkout(
           $1, $2, 'T1', NULL, $3::jsonb, 0, NULL, NULL, $4::jsonb, now(), NULL, $5, $6, $7, $8, $9, $10, 'LIVE'
         ) AS res`,
        [
          contestedOrderId,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          SUPABASE_STAFF_1_ID,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
          survivingToken!.token,
        ]
      );
      return r.rows[0].res;
    });

    expect(finalRes.status).toBe('COMPLETED');
    expect(finalRes.order_id).toBe(contestedOrderId);
  }, 25_000);

  it('6. Business-day functions waiting on locks across IST midnight resolve to the new IST calendar date', async () => {
    // Helper: install a test-only time-offset shim ONLY on resolve_business_date() so we can
    // deterministically cross 23:59:59 IST -> 00:00:00 IST during a real PostgreSQL lock wait
    // while exercising the UNMODIFIED open_business_day(), close_business_day(),
    // business_day_unresolved_items(), get_business_day_overview(), and get_owner_financial_dashboard().
    await withConnection('postgres', '', async (client) => {
      await client.query(`
        CREATE OR REPLACE FUNCTION public.resolve_business_date(
            p_store_id UUID,
            p_at TIMESTAMPTZ DEFAULT NULL
        )
        RETURNS DATE
        LANGUAGE plpgsql
        VOLATILE
        SECURITY DEFINER
        SET search_path = ''
        AS $test_shift$
        DECLARE
            v_ts TIMESTAMPTZ;
            v_shift INTERVAL;
        BEGIN
            v_shift := COALESCE(
                nullif(pg_catalog.current_setting('app.test_ist_clock_offset', true), '')::INTERVAL,
                INTERVAL '0'
            );
            v_ts := COALESCE(p_at, pg_catalog.clock_timestamp()) + v_shift;
            RETURN (v_ts AT TIME ZONE 'Asia/Kolkata')::DATE;
        END;
        $test_shift$;
      `);
    });

    async function waitUntilShiftedTimeReached(
      monitorClient: PoolClient,
      shiftInterval: string,
      targetIsoIst: string
    ): Promise<void> {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const res = await monitorClient.query<{ reached: boolean }>(
          `SELECT (pg_catalog.clock_timestamp() + $1::interval >= $2::timestamptz) AS reached`,
          [shiftInterval, targetIsoIst]
        );
        if (res.rows[0]?.reached) {
          return;
        }
        await sleep(25);
      }
      throw new Error(`Timed out waiting for shifted IST clock to reach ${targetIsoIst}`);
    }

    const holder = await pool.connect();
    const waiter = await pool.connect();
    const monitor = await pool.connect();

    try {
      await holder.query(`SET lock_timeout = '8000ms'; SET statement_timeout = '15000ms';`);
      await waiter.query(`SET lock_timeout = '8000ms'; SET statement_timeout = '15000ms';`);
      const waiterPid = Number((await waiter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid);

      await waiter.query(`SET ROLE authenticated`);
      await waiter.query(`SELECT pg_catalog.set_config('request.jwt.claim.sub', $1, false)`, [OWNER_USER_ID]);
      await waiter.query(`SELECT pg_catalog.set_config('request.jwt.claim.role', 'authenticated', false)`);

      // Setup: Open business day 2026-11-30 while shifted clock is 2026-11-30 23:59:40 IST
      // (billing session activeSessionId is ACTIVE on Terminal 1 across midnight).
      const setupShiftRes = await monitor.query<{ shift: string }>(
        `SELECT ('2026-11-30T23:59:40+05:30'::timestamptz - pg_catalog.clock_timestamp())::text AS shift`
      );
      await waiter.query(`SELECT pg_catalog.set_config('app.test_ist_clock_offset', $1, false)`, [
        setupShiftRes.rows[0].shift,
      ]);
      const setupOpenRes = await waiter.query<{ res: { business_day_id: string; business_date: string } }>(
        `SELECT public.open_business_day($1, '2026-11-30'::date, 10000, 'Pre-midnight day setup') AS res`,
        [STORE_1_ID]
      );
      const nov30DayId = setupOpenRes.rows[0].res.business_day_id;
      expect(setupOpenRes.rows[0].res.business_date).toBe('2026-11-30');

      // -----------------------------------------------------------------------
      // Subcase A: close_business_day() -> business_day_unresolved_items()
      // Transaction starts BEFORE IST midnight (2026-11-30 23:59:59.300 IST) while
      // billing is ACTIVE, waits on store advisory lock until AFTER IST midnight
      // (2026-12-01 00:00:00.150 IST). Post-lock clock_timestamp() must resolve
      // v_current_date = 2026-12-01 so 2026-11-30 is recognized as a past date and
      // is NOT falsely blocked by ACTIVE_BILLING_SESSIONS.
      // -----------------------------------------------------------------------
      await holder.query('BEGIN');
      await holder.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('business_day_store_' || $1::text))`,
        [STORE_1_ID]
      );

      await waiter.query('BEGIN');
      const closeShiftRes = await waiter.query<{ shift: string }>(
        `SELECT ('2026-12-01T00:00:00+05:30'::timestamptz - (pg_catalog.now() + INTERVAL '700 milliseconds'))::text AS shift`
      );
      const closeShift = closeShiftRes.rows[0].shift;
      await waiter.query(`SELECT pg_catalog.set_config('app.test_ist_clock_offset', $1, false)`, [closeShift]);

      const preCloseDates = await waiter.query<{ now_date: string; clock_date: string }>(
        `SELECT
           public.resolve_business_date($1::uuid, pg_catalog.now())::text AS now_date,
           public.resolve_business_date($1::uuid, pg_catalog.clock_timestamp())::text AS clock_date`,
        [STORE_1_ID]
      );
      expect(preCloseDates.rows[0].now_date).toBe('2026-11-30');
      expect(preCloseDates.rows[0].clock_date).toBe('2026-11-30');

      // Launch close_business_day while holder holds the store advisory lock
      const closePromise = waiter.query<{ res: { status: string; business_date: string } }>(
        `SELECT public.close_business_day($1, 'Close across IST midnight', true) AS res`,
        [nov30DayId]
      );

      expect(await waitForBlockedConnection(monitor, waiterPid, 4_000)).toBe(true);

      // Keep lock held until strictly after 2026-12-01 00:00:00.150 IST, then release
      await waitUntilShiftedTimeReached(monitor, closeShift, '2026-12-01T00:00:00.150+05:30');
      await holder.query('COMMIT');

      const closeRes = await closePromise;
      const postCloseNowDate = await waiter.query<{ now_date: string }>(
        `SELECT public.resolve_business_date($1::uuid, pg_catalog.now())::text AS now_date`,
        [STORE_1_ID]
      );
      await waiter.query('COMMIT');

      // Transaction-start now() was STILL 2026-11-30, yet close succeeded using post-lock 2026-12-01
      expect(postCloseNowDate.rows[0].now_date).toBe('2026-11-30');
      expect(closeRes.rows[0].res.status).toBe('CLOSED');
      expect(closeRes.rows[0].res.business_date).toBe('2026-11-30');

      // -----------------------------------------------------------------------
      // Subcase B: open_business_day()
      // Transaction starts BEFORE IST midnight (2026-11-30 23:59:59.300 IST),
      // waits on business_day_store_<store_id> advisory lock until AFTER IST
      // midnight (2026-12-01 00:00:00.150 IST). Must resolve business_date to
      // the NEW IST calendar date ('2026-12-01') and stamp post-lock opened_at.
      // -----------------------------------------------------------------------
      await holder.query('BEGIN');
      await holder.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('business_day_store_' || $1::text))`,
        [STORE_1_ID]
      );

      await waiter.query('BEGIN');
      const openShiftRes = await waiter.query<{ shift: string; tx_start_ms: string }>(
        `SELECT
           ('2026-12-01T00:00:00+05:30'::timestamptz - (pg_catalog.now() + INTERVAL '700 milliseconds'))::text AS shift,
           (EXTRACT(EPOCH FROM pg_catalog.now()) * 1000)::bigint::text AS tx_start_ms`
      );
      const openShift = openShiftRes.rows[0].shift;
      const openTxStartMs = Number(openShiftRes.rows[0].tx_start_ms);
      await waiter.query(`SELECT pg_catalog.set_config('app.test_ist_clock_offset', $1, false)`, [openShift]);

      const preOpenDates = await waiter.query<{ now_date: string; clock_date: string }>(
        `SELECT
           public.resolve_business_date($1::uuid, pg_catalog.now())::text AS now_date,
           public.resolve_business_date($1::uuid, pg_catalog.clock_timestamp())::text AS clock_date`,
        [STORE_1_ID]
      );
      expect(preOpenDates.rows[0].now_date).toBe('2026-11-30');
      expect(preOpenDates.rows[0].clock_date).toBe('2026-11-30');

      // Call open_business_day with p_business_date = NULL so it resolves current IST date post-lock
      const openPromise = waiter.query<{
        res: { business_day_id: string; business_date: string; status: string; opened_at: string };
      }>(
        `SELECT public.open_business_day($1, NULL, 50000, 'Opened after midnight lock wait') AS res`,
        [STORE_1_ID]
      );

      expect(await waitForBlockedConnection(monitor, waiterPid, 4_000)).toBe(true);

      // Hold the advisory lock across IST midnight, then release
      await waitUntilShiftedTimeReached(monitor, openShift, '2026-12-01T00:00:00.150+05:30');
      await holder.query('COMMIT');

      const openRes = await openPromise;
      const postOpenNowDate = await waiter.query<{ now_date: string }>(
        `SELECT public.resolve_business_date($1::uuid, pg_catalog.now())::text AS now_date`,
        [STORE_1_ID]
      );
      await waiter.query('COMMIT');

      // Transaction-start now() was STILL 2026-11-30, yet open_business_day opened 2026-12-01!
      expect(postOpenNowDate.rows[0].now_date).toBe('2026-11-30');
      expect(openRes.rows[0].res.status).toBe('OPEN');
      expect(openRes.rows[0].res.business_date).toBe('2026-12-01');

      const openedAtMs = new Date(openRes.rows[0].res.opened_at).getTime();
      expect(openedAtMs - openTxStartMs).toBeGreaterThanOrEqual(700);

      // Confirm audit event recorded resolved_current_business_date = 2026-12-01
      const auditEvent = await withConnection('postgres', '', async (client) => {
        const r = await client.query<{ resolved_date: string }>(
          `SELECT metadata->>'resolved_current_business_date' AS resolved_date
           FROM public.business_day_events
           WHERE business_day_id = $1 AND event_type = 'OPENED'`,
          [openRes.rows[0].res.business_day_id]
        );
        return r.rows[0]?.resolved_date;
      });
      expect(auditEvent).toBe('2026-12-01');

      // -----------------------------------------------------------------------
      // Subcase C: Read models (get_business_day_overview & get_owner_financial_dashboard)
      // inside a transaction started before IST midnight (2026-12-01 23:59:59.600 IST)
      // called after IST midnight (2026-12-02 00:00:00.100 IST) return live
      // current_business_date = '2026-12-02' rather than stale transaction-start now().
      // -----------------------------------------------------------------------
      await waiter.query('BEGIN');
      const readShiftRes = await waiter.query<{ shift: string }>(
        `SELECT ('2026-12-02T00:00:00+05:30'::timestamptz - (pg_catalog.now() + INTERVAL '400 milliseconds'))::text AS shift`
      );
      const readShift = readShiftRes.rows[0].shift;
      await waiter.query(`SELECT pg_catalog.set_config('app.test_ist_clock_offset', $1, false)`, [readShift]);

      const readNowDate = await waiter.query<{ now_date: string }>(
        `SELECT public.resolve_business_date($1::uuid, pg_catalog.now())::text AS now_date`,
        [STORE_1_ID]
      );
      expect(readNowDate.rows[0].now_date).toBe('2026-12-01');

      await waitUntilShiftedTimeReached(monitor, readShift, '2026-12-02T00:00:00.100+05:30');

      const overviewRes = await waiter.query<{
        res: {
          current_business_date: string;
          business_date: string;
          unresolved_items: Array<{ code: string }>;
        };
      }>(`SELECT public.get_business_day_overview($1, NULL) AS res`, [STORE_1_ID]);
      const dashboardRes = await waiter.query<{
        res: { current_business_date: string; focus_business_date: string };
      }>(`SELECT public.get_owner_financial_dashboard($1) AS res`, [STORE_1_ID]);
      await waiter.query('COMMIT');

      expect(overviewRes.rows[0].res.current_business_date).toBe('2026-12-02');
      expect(overviewRes.rows[0].res.business_date).toBe('2026-12-01');
      // Because current_business_date is 2026-12-02 (> open day 2026-12-01), ACTIVE_BILLING_SESSIONS is NOT emitted
      expect(overviewRes.rows[0].res.unresolved_items.some((i) => i.code === 'ACTIVE_BILLING_SESSIONS')).toBe(false);

      expect(dashboardRes.rows[0].res.current_business_date).toBe('2026-12-02');
      expect(dashboardRes.rows[0].res.focus_business_date).toBe('2026-12-01');

      // -----------------------------------------------------------------------
      // Subcase D: Midnight occurring BETWEEN reporting calculations inside a
      // single get_business_day_overview() invocation.
      // Wrap compute_business_day_financials() (test-only) so clock_timestamp() +
      // shift crosses 2026-12-02 23:59:59 IST -> 2026-12-03 00:00:01 IST mid-call.
      // Because get_business_day_overview() captures v_now / v_current_date ONCE
      // and passes v_current_date to compute_business_day_unresolved_items(),
      // ACTIVE_BILLING_SESSIONS MUST be consistently emitted for 2026-12-02!
      // -----------------------------------------------------------------------
      await withConnection('postgres', '', async (client) => {
        await client.query(`
          CREATE OR REPLACE FUNCTION public.resolve_business_date(
              p_store_id UUID,
              p_at TIMESTAMPTZ DEFAULT NULL
          )
          RETURNS DATE
          LANGUAGE plpgsql
          VOLATILE
          SECURITY DEFINER
          SET search_path = ''
          AS $test_shift_cnt$
          DECLARE
              v_calls INT;
              v_ts TIMESTAMPTZ;
              v_shift INTERVAL;
          BEGIN
              v_calls := COALESCE(nullif(pg_catalog.current_setting('app.test_resolve_calls', true), ''), '0')::INT + 1;
              PERFORM pg_catalog.set_config('app.test_resolve_calls', v_calls::TEXT, false);
              v_shift := COALESCE(
                  nullif(pg_catalog.current_setting('app.test_ist_clock_offset', true), '')::INTERVAL,
                  INTERVAL '0'
              );
              v_ts := COALESCE(p_at, pg_catalog.clock_timestamp()) + v_shift;
              RETURN (v_ts AT TIME ZONE 'Asia/Kolkata')::DATE;
          END;
          $test_shift_cnt$;

          ALTER FUNCTION public.compute_business_day_financials(UUID, DATE)
              RENAME TO compute_business_day_financials_orig_pgtest;

          CREATE OR REPLACE FUNCTION public.compute_business_day_financials(
              p_store_id UUID,
              p_business_date DATE
          )
          RETURNS JSONB
          LANGUAGE plpgsql
          VOLATILE
          SECURITY DEFINER
          SET search_path = ''
          AS $test_fin_sleep$
          DECLARE
              v_res JSONB;
              v_sleep_sec DOUBLE PRECISION;
          BEGIN
              v_res := public.compute_business_day_financials_orig_pgtest(p_store_id, p_business_date);
              v_sleep_sec := COALESCE(
                  nullif(pg_catalog.current_setting('app.test_fin_sleep_seconds', true), ''),
                  '0'
              )::DOUBLE PRECISION;
              IF v_sleep_sec > 0 THEN
                  PERFORM pg_catalog.pg_sleep(v_sleep_sec);
                  PERFORM pg_catalog.set_config('app.test_fin_sleep_seconds', '0', false);
              END IF;
              RETURN v_res;
          END;
          $test_fin_sleep$;
        `);
      });

      // Place shifted clock 200ms before 2026-12-03 00:00:00 IST, and sleep 450ms inside compute_business_day_financials()
      // so real wall-clock time crosses IST midnight BETWEEN v_current_date capture and unresolved_items calculation!
      const midCallShiftRes = await waiter.query<{ shift: string }>(
        `SELECT ('2026-12-03T00:00:00+05:30'::timestamptz - (pg_catalog.clock_timestamp() + INTERVAL '200 milliseconds'))::text AS shift`
      );
      const midCallShift = midCallShiftRes.rows[0].shift;
      await waiter.query(`SELECT pg_catalog.set_config('app.test_resolve_calls', '0', false)`);
      await waiter.query(`SELECT pg_catalog.set_config('app.test_ist_clock_offset', $1, false)`, [midCallShift]);
      await waiter.query(`SELECT pg_catalog.set_config('app.test_fin_sleep_seconds', '0.45', false)`);

      const midOverviewRes = await waiter.query<{
        res: {
          server_now: string;
          current_business_date: string;
          business_date: string;
          financials: { active_billing_sessions: number };
          unresolved_items: Array<{ code: string; severity: string }>;
        };
      }>(`SELECT public.get_business_day_overview($1, '2026-12-02'::date) AS res`, [STORE_1_ID]);

      const midOverview = midOverviewRes.rows[0].res;
      expect(midOverview.current_business_date).toBe('2026-12-02');
      expect(midOverview.business_date).toBe('2026-12-02');
      expect(midOverview.financials.active_billing_sessions).toBeGreaterThanOrEqual(1);
      expect(
        midOverview.unresolved_items.some(
          (i) => i.code === 'ACTIVE_BILLING_SESSIONS' && i.severity === 'BLOCKING'
        )
      ).toBe(true);

      const midResolveCalls = await waiter.query<{ calls: string }>(
        `SELECT pg_catalog.current_setting('app.test_resolve_calls', true) AS calls`
      );
      expect(Number(midResolveCalls.rows[0].calls)).toBe(1);

      // Confirm wall-clock genuinely crossed midnight during get_business_day_overview()
      const postMidDateRes = await waiter.query<{ d: string }>(
        `SELECT public.resolve_business_date($1::uuid, NULL)::text AS d`,
        [STORE_1_ID]
      );
      expect(postMidDateRes.rows[0].d).toBe('2026-12-03');
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await waiter.query('ROLLBACK').catch(() => {});
      await waiter.query(`SELECT pg_catalog.set_config('app.test_ist_clock_offset', '', false)`).catch(() => {});
      await waiter.query(`SELECT pg_catalog.set_config('app.test_resolve_calls', '', false)`).catch(() => {});
      await waiter.query(`SELECT pg_catalog.set_config('app.test_fin_sleep_seconds', '', false)`).catch(() => {});
      await waiter.query('RESET ROLE').catch(() => {});
      await waiter.query('RESET ALL').catch(() => {});
      holder.release();
      waiter.release();
      monitor.release();

      // Always restore the exact unmodified Migration 15 & Migration 17 functions
      await withConnection('postgres', '', async (client) => {
        await client
          .query(`DROP FUNCTION IF EXISTS public.compute_business_day_financials_orig_pgtest(UUID, DATE)`)
          .catch(() => {});
        await client.query(loadMigration('20261202000015_midnight_ist_business_date_rollover.sql'));
        await client.query(loadMigration('20261202000017_owner_staff_reporting_parity.sql'));
      });
    }
  }, 30_000);

  it('6b. Pending and rejected offline orders appear consistently in Owner reporting, preserve distinct dates, leave historical orders unchanged, and stay excluded from finalized sales', async () => {
    const D_CLAIMED = '2026-11-21';
    const D_RECEIVED = '2026-11-22';

    const existingBefore = await withConnection('postgres', '', async (client) => {
      const r = await client.query<{ id: string; business_date: string; total_paise: string }>(
        `SELECT id, business_date::text AS business_date, total_paise::text AS total_paise
         FROM public.orders
         ORDER BY id ASC`
      );
      return r.rows;
    });

    const cgstPaise = Math.floor((expectedTax + 1) / 2);
    const sgstPaise = expectedTax - cgstPaise;
    const resolvedItemsJson = JSON.stringify([
      {
        menu_item_id: menuItemId,
        product_name: 'Gelato Concurrency Test',
        variant_label: null,
        addon_label: null,
        quantity: 1,
        unit_price_paise: menuItemPrice,
        addon_price_paise: 0,
        total_price_paise: menuItemPrice,
      },
    ]);

    const legacyPendingId = crypto.randomUUID();
    const crossDayPendingId = crypto.randomUUID();
    const crossDayRejectedId = crypto.randomUUID();

    await withConnection('postgres', '', async (client) => {
      await client.query('BEGIN');
      await client.query(`SELECT pg_catalog.set_config('app.delayed_order_rpc', 'true', true)`);
      await client.query(
        `INSERT INTO public.delayed_offline_orders (
           id, store_id, terminal_id, billing_session_id, cashier_id, staff_member_id,
           token_terminal, token_seq, subtotal_paise, discount_paise, discount_percent,
           tax_paise, cgst_paise, sgst_paise, total_paise, items, payments,
           client_completed_at, client_timestamp_untrusted,
           business_date, server_received_date, claimed_business_date, claimed_business_date_valid,
           queue_reason_code, server_received_at, review_status, created_at, updated_at
         ) VALUES
         (
           $1, $4, $5, $6, $7, $8,
           'T1', NULL, $9, 0, 0,
           $10, $11, $12, $13, $14::jsonb, $15::jsonb,
           '2026-11-21T22:00:00+05:30'::timestamptz, true,
           $16::date, $17::date, NULL, false,
           'OFFLINE_NO_LIVE_AUTH', '2026-11-22T09:00:00+05:30'::timestamptz, 'PENDING_REVIEW',
           '2026-11-22T09:00:00+05:30'::timestamptz, '2026-11-22T09:00:00+05:30'::timestamptz
         ),
         (
           $2, $4, $5, $6, $7, $8,
           'T1', NULL, $9, 0, 0,
           $10, $11, $12, $13, $14::jsonb, $15::jsonb,
           '2026-11-21T22:15:00+05:30'::timestamptz, true,
           $17::date, $17::date, $16::date, true,
           'OFFLINE_NO_LIVE_AUTH', '2026-11-22T09:05:00+05:30'::timestamptz, 'PENDING_REVIEW',
           '2026-11-22T09:05:00+05:30'::timestamptz, '2026-11-22T09:05:00+05:30'::timestamptz
         ),
         (
           $3, $4, $5, $6, $7, $8,
           'T1', NULL, $9, 0, 0,
           $10, $11, $12, $13, $14::jsonb, $15::jsonb,
           '2026-11-21T22:30:00+05:30'::timestamptz, true,
           $17::date, $17::date, $16::date, true,
           'OFFLINE_NO_LIVE_AUTH', '2026-11-22T09:10:00+05:30'::timestamptz, 'PENDING_REVIEW',
           '2026-11-22T09:10:00+05:30'::timestamptz, '2026-11-22T09:10:00+05:30'::timestamptz
         )`,
        [
          legacyPendingId,
          crossDayPendingId,
          crossDayRejectedId,
          STORE_1_ID,
          TERMINAL_1_ID,
          activeSessionId,
          SUPABASE_STAFF_1_ID,
          pinStaffMemberId,
          menuItemPrice,
          expectedTax,
          cgstPaise,
          sgstPaise,
          expectedTotal,
          resolvedItemsJson,
          cashPaymentJson,
          D_CLAIMED,
          D_RECEIVED,
        ]
      );
      await client.query(`SELECT pg_catalog.set_config('app.delayed_order_rpc', 'false', true)`);
      await client.query('COMMIT');
    });

    await withConnection('authenticated', OWNER_USER_ID, async (client) => {
      await client.query(
        `SELECT public.review_delayed_offline_order($1, 'REJECTED', 'Rejected duplicate offline slip')`,
        [crossDayRejectedId]
      );

      // Query Owner reporting for both D_RECEIVED and D_CLAIMED
      const ovRecvRes = await client.query<{
        res: {
          financials: {
            sales: { order_count: number; net_sales_paise: number };
            delayed: {
              pending_count: number;
              pending_total_paise: number;
              rejected_count: number;
              rejected_total_paise: number;
            };
          };
          unresolved_items: Array<{ code: string; count: number; amount_paise?: number }>;
          pending_delayed_orders: Array<{
            id: string;
            server_received_date: string;
            claimed_business_date: string | null;
            claimed_business_date_valid: boolean;
            approved_business_date: string | null;
          }>;
        };
      }>(`SELECT public.get_business_day_overview($1, $2::date) AS res`, [STORE_1_ID, D_RECEIVED]);

      const sumRecvRes = await client.query<{
        res: {
          finalized_sales: { order_count: number; net_sales_paise: number };
          pending_offline_review: {
            pending_count: number;
            pending_total_paise: number;
            rejected_count: number;
            excluded_from_finalized_sales: boolean;
          };
        };
      }>(`SELECT public.get_finalized_sales_summary($1, $2::date, $2::date) AS res`, [
        STORE_1_ID,
        D_RECEIVED,
      ]);

      const ovClaimRes = await client.query<{
        res: {
          financials: {
            sales: { order_count: number; net_sales_paise: number };
            delayed: { pending_count: number; rejected_count: number };
          };
          pending_delayed_orders: unknown[];
        };
      }>(`SELECT public.get_business_day_overview($1, $2::date) AS res`, [STORE_1_ID, D_CLAIMED]);

      const sumClaimRes = await client.query<{
        res: {
          finalized_sales: { order_count: number; net_sales_paise: number };
          pending_offline_review: { pending_count: number; rejected_count: number };
        };
      }>(`SELECT public.get_finalized_sales_summary($1, $2::date, $2::date) AS res`, [
        STORE_1_ID,
        D_CLAIMED,
      ]);

      const ovRecv = ovRecvRes.rows[0].res;
      const sumRecv = sumRecvRes.rows[0].res;
      const ovClaim = ovClaimRes.rows[0].res;
      const sumClaim = sumClaimRes.rows[0].res;

      // Both pending orders (including legacyPendingId whose legacy business_date was D_CLAIMED)
      // appear consistently under server_received_date (D_RECEIVED) and NEVER in finalized sales.
      expect(ovRecv.financials.sales.order_count).toBe(0);
      expect(ovRecv.financials.sales.net_sales_paise).toBe(0);
      expect(sumRecv.finalized_sales.order_count).toBe(0);
      expect(sumRecv.finalized_sales.net_sales_paise).toBe(0);

      expect(ovRecv.financials.delayed.pending_count).toBe(2);
      expect(ovRecv.financials.delayed.pending_total_paise).toBe(2 * expectedTotal);
      expect(ovRecv.financials.delayed.rejected_count).toBe(1);
      expect(sumRecv.pending_offline_review.pending_count).toBe(2);
      expect(sumRecv.pending_offline_review.pending_total_paise).toBe(2 * expectedTotal);
      expect(sumRecv.pending_offline_review.rejected_count).toBe(1);
      expect(sumRecv.pending_offline_review.excluded_from_finalized_sales).toBe(true);

      expect(ovRecv.pending_delayed_orders.map((p) => p.id)).toEqual([
        legacyPendingId,
        crossDayPendingId,
      ]);
      expect(ovRecv.pending_delayed_orders[1].server_received_date).toBe(D_RECEIVED);
      expect(ovRecv.pending_delayed_orders[1].claimed_business_date).toBe(D_CLAIMED);
      expect(ovRecv.pending_delayed_orders[1].approved_business_date).toBeNull();

      // D_CLAIMED has zero pending/rejected and zero finalized sales before approval
      expect(ovClaim.financials.sales.order_count).toBe(0);
      expect(ovClaim.financials.delayed.pending_count).toBe(0);
      expect(ovClaim.financials.delayed.rejected_count).toBe(0);
      expect(ovClaim.pending_delayed_orders).toEqual([]);
      expect(sumClaim.finalized_sales.order_count).toBe(0);
      expect(sumClaim.pending_offline_review.pending_count).toBe(0);

      // Approve crossDayPendingId for CLAIMED_DATE (D_CLAIMED) and check dashboard + overview parity
      await client.query(
        `SELECT public.review_delayed_offline_order($1, 'APPROVED', 'Verified receipt', 'CLAIMED_DATE', NULL)`,
        [crossDayPendingId]
      );

      const dashRes = await client.query<{
        res: {
          recent_approved_delayed: Array<{
            id: string;
            business_date: string;
            approved_business_date: string;
            approved_business_date_choice: string;
            server_received_date: string;
            claimed_business_date: string | null;
          }>;
          recent_rejected_delayed: Array<{
            id: string;
            business_date: string;
            server_received_date: string;
            claimed_business_date: string | null;
            approved_business_date: string | null;
          }>;
        };
      }>(`SELECT public.get_owner_financial_dashboard($1) AS res`, [STORE_1_ID]);

      const approved = dashRes.rows[0].res.recent_approved_delayed.find(
        (d) => d.id === crossDayPendingId
      );
      expect(approved?.business_date).toBe(D_CLAIMED);
      expect(approved?.approved_business_date).toBe(D_CLAIMED);
      expect(approved?.approved_business_date_choice).toBe('CLAIMED_DATE');
      expect(approved?.server_received_date).toBe(D_RECEIVED);
      expect(approved?.claimed_business_date).toBe(D_CLAIMED);

      const rejected = dashRes.rows[0].res.recent_rejected_delayed.find(
        (d) => d.id === crossDayRejectedId
      );
      expect(rejected?.business_date).toBe(D_RECEIVED);
      expect(rejected?.server_received_date).toBe(D_RECEIVED);
      expect(rejected?.claimed_business_date).toBe(D_CLAIMED);
      expect(rejected?.approved_business_date).toBeNull();
    });

    // Verify all pre-existing historical orders remained completely unchanged
    const existingAfter = await withConnection('postgres', '', async (client) => {
      const r = await client.query<{ id: string; business_date: string; total_paise: string }>(
        `SELECT id, business_date::text AS business_date, total_paise::text AS total_paise
         FROM public.orders
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC`,
        [existingBefore.map((o) => o.id)]
      );
      return r.rows;
    });
    expect(existingAfter).toEqual(existingBefore);
  }, 25_000);

  it('7. Migration 15 rollback restores all four Migration 11 business-day functions and reapplication restores midnight consistency cleanly', async () => {
    const inspectedFunctions = [
      'resolve_business_date',
      'business_day_unresolved_items',
      'open_business_day',
      'get_business_day_overview',
      'get_owner_financial_dashboard',
    ];

    const r6Rollbacks = [
      '20261203000018_revision6_security_fixes_rollback.sql',
      '20261202000017_owner_staff_reporting_parity_rollback.sql',
      '20261202000016_payment_bound_checkout_and_offline_review_rollback.sql',
      '20261202000015_midnight_ist_business_date_rollover_rollback.sql',
    ];
    const r6Forward = [
      '20261202000015_midnight_ist_business_date_rollover.sql',
      '20261202000016_payment_bound_checkout_and_offline_review.sql',
      '20261202000017_owner_staff_reporting_parity.sql',
      '20261203000018_revision6_security_fixes.sql',
    ];

    const beforeCounts = await withConnection('postgres', '', async (client) => {
      const ord = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.orders`);
      const bd = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.business_days`);
      return { orders: Number(ord.rows[0].cnt), businessDays: Number(bd.rows[0].cnt) };
    });

    // Apply reverse rollback R17 -> R16 -> R15 (and re-run R15 to prove rollback idempotency)
    await withConnection('postgres', '', async (client) => {
      for (const file of r6Rollbacks) {
        await client.query(loadRollback(file));
      }
      await client.query(loadRollback('20261202000015_midnight_ist_business_date_rollover_rollback.sql'));
    });

    const afterRollback = await withConnection('postgres', '', async (client) => {
      const cutoff = await client.query<{ business_day_cutoff_hour: number }>(
        `SELECT business_day_cutoff_hour FROM public.stores WHERE id = $1`,
        [STORE_1_ID]
      );
      const procs = await client.query<{ proname: string; provolatile: string; def: string }>(
        `SELECT p.proname, p.provolatile::text, pg_catalog.pg_get_functiondef(p.oid) AS def
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = ANY($1::text[])
         ORDER BY p.proname`,
        [inspectedFunctions]
      );
      const ord = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.orders`);
      const bd = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.business_days`);
      const helperCnt = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = 'compute_business_day_unresolved_items'`
      );
      return {
        cutoff: cutoff.rows[0].business_day_cutoff_hour,
        procs: new Map(procs.rows.map((r) => [r.proname, r])),
        orders: Number(ord.rows[0].cnt),
        businessDays: Number(bd.rows[0].cnt),
        helperCount: Number(helperCnt.rows[0].cnt),
      };
    });

    expect(afterRollback.cutoff).toBe(4);
    expect(afterRollback.orders).toBe(beforeCounts.orders);
    expect(afterRollback.businessDays).toBe(beforeCounts.businessDays);
    expect(afterRollback.helperCount).toBe(0);

    // Pre-Migration 15 volatility & now() restored
    expect(afterRollback.procs.get('resolve_business_date')?.provolatile).toBe('s');
    expect(afterRollback.procs.get('business_day_unresolved_items')?.provolatile).toBe('s');
    expect(afterRollback.procs.get('get_business_day_overview')?.provolatile).toBe('s');
    expect(afterRollback.procs.get('get_owner_financial_dashboard')?.provolatile).toBe('s');
    expect(afterRollback.procs.get('business_day_unresolved_items')?.def).toContain('pg_catalog.now()');
    expect(afterRollback.procs.get('open_business_day')?.def).toContain('pg_catalog.now()');
    expect(afterRollback.procs.get('get_business_day_overview')?.def).toContain('pg_catalog.now()');
    expect(afterRollback.procs.get('get_owner_financial_dashboard')?.def).toContain('pg_catalog.now()');

    // Reapply M15 -> M16 -> M17 (and re-run M15 for forward idempotency)
    await withConnection('postgres', '', async (client) => {
      for (const file of r6Forward) {
        await client.query(loadMigration(file));
      }
      await client.query(loadMigration('20261202000015_midnight_ist_business_date_rollover.sql'));
    });

    const afterReapply = await withConnection('postgres', '', async (client) => {
      const cutoff = await client.query<{ business_day_cutoff_hour: number }>(
        `SELECT business_day_cutoff_hour FROM public.stores WHERE id = $1`,
        [STORE_1_ID]
      );
      const procs = await client.query<{ proname: string; provolatile: string; def: string }>(
        `SELECT p.proname, p.provolatile::text, pg_catalog.pg_get_functiondef(p.oid) AS def
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = ANY($1::text[])
         ORDER BY p.proname`,
        [inspectedFunctions]
      );
      const privs = await client.query<{
        anon_open: boolean;
        auth_unresolved: boolean;
        auth_compute_unresolved: boolean;
        auth_open: boolean;
        auth_overview: boolean;
        auth_dashboard: boolean;
      }>(
        `SELECT
           has_function_privilege('anon', 'public.open_business_day(uuid, date, bigint, text)', 'EXECUTE') AS anon_open,
           has_function_privilege('authenticated', 'public.business_day_unresolved_items(uuid, date, jsonb, jsonb)', 'EXECUTE') AS auth_unresolved,
           has_function_privilege('authenticated', 'public.compute_business_day_unresolved_items(uuid, date, jsonb, jsonb, date)', 'EXECUTE') AS auth_compute_unresolved,
           has_function_privilege('authenticated', 'public.open_business_day(uuid, date, bigint, text)', 'EXECUTE') AS auth_open,
           has_function_privilege('authenticated', 'public.get_business_day_overview(uuid, date)', 'EXECUTE') AS auth_overview,
           has_function_privilege('authenticated', 'public.get_owner_financial_dashboard(uuid)', 'EXECUTE') AS auth_dashboard`
      );
      return {
        cutoff: cutoff.rows[0].business_day_cutoff_hour,
        procs: new Map(procs.rows.map((r) => [r.proname, r])),
        privs: privs.rows[0],
      };
    });

    expect(afterReapply.cutoff).toBe(0);
    for (const fn of inspectedFunctions) {
      expect(afterReapply.procs.get(fn)?.provolatile).toBe('v');
    }

    // Verify open_business_day acquires pg_advisory_xact_lock BEFORE clock_timestamp() and resolve_business_date
    const openDef = afterReapply.procs.get('open_business_day')?.def ?? '';
    expect(openDef.indexOf('pg_advisory_xact_lock')).toBeGreaterThan(-1);
    expect(openDef.indexOf('pg_catalog.clock_timestamp()')).toBeGreaterThan(openDef.indexOf('pg_advisory_xact_lock'));
    expect(openDef.indexOf('resolve_business_date')).toBeGreaterThan(openDef.indexOf('pg_advisory_xact_lock'));
    expect(openDef).not.toContain('pg_catalog.now()');

    // Verify least-privilege grants preserved after rollback + reapplication
    expect(afterReapply.privs).toEqual({
      anon_open: false,
      auth_unresolved: false,
      auth_compute_unresolved: false,
      auth_open: true,
      auth_overview: true,
      auth_dashboard: true,
    });

    // Verify authorization & live execution still work after reapplication
    await expect(
      withConnection('authenticated', SUPABASE_STAFF_1_ID, async (client) => {
        await client.query(`SELECT public.get_business_day_overview($1, NULL)`, [STORE_1_ID]);
      })
    ).rejects.toThrow(/Unauthorized/i);

    const ownerOverview = await withConnection('authenticated', OWNER_USER_ID, async (client) => {
      const r = await client.query<{ res: { current_business_date: string } }>(
        `SELECT public.get_business_day_overview($1, NULL) AS res`,
        [STORE_1_ID]
      );
      return r.rows[0].res;
    });
    expect(ownerOverview.current_business_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  }, 30_000);

  it('8. Migration 18 concurrent PIN staff retry serializes cleanly for original actor while blocking unrelated same-store cashier', async () => {
    const pinOrderId = crypto.randomUUID();
    const pinToken = await withConnection('service_role', '', async (client) => {
      const prep = await client.query<{ res: { live_checkout_token: string } }>(
        `SELECT public.prepare_live_checkout_as_staff(
           $1, $2, $3, $4::jsonb, 0, NULL, NULL, $5::jsonb, $6, $7, $8, $9, 120
         ) AS res`,
        [
          pinStaffTokenHash,
          pinOrderId,
          TERMINAL_1_ID,
          singleItemJson,
          cashPaymentJson,
          menuItemPrice,
          expectedTotal,
          pinStaffMemberId,
          activeSessionId,
        ]
      );
      return prep.rows[0].res.live_checkout_token;
    });

    const barrier = await pool.connect();
    let barrierHeld = false;
    try {
      await barrier.query('BEGIN');
      await barrier.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pos_checkout_order_' || $1::text))`,
        [pinOrderId]
      );
      barrierHeld = true;

      // Two legitimate connections for PIN Staff A racing on the same order
      const submitPinA = () =>
        withConnection('service_role', '', async (client, pid) => {
          const done = await client.query<{
            res: { status: string; idempotent: boolean; token_seq: number; staff_member_id: string };
          }>(
            `SELECT public.complete_pos_checkout_as_staff(
               $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, $10, 'LIVE'
             ) AS res`,
            [
              pinStaffTokenHash,
              pinOrderId,
              TERMINAL_1_ID,
              singleItemJson,
              cashPaymentJson,
              menuItemPrice,
              expectedTotal,
              pinStaffMemberId,
              activeSessionId,
              pinToken,
            ]
          );
          return { pid, res: done.rows[0].res };
        });

      const p1 = submitPinA();
      const p2 = submitPinA();
      await sleep(120);
      await barrier.query('COMMIT');
      barrierHeld = false;

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.pid).not.toBe(r2.pid);
      expect([r1.res.idempotent, r2.res.idempotent].sort()).toEqual([false, true]);
      expect(r1.res.token_seq).toBe(r2.res.token_seq);
      expect(r1.res.staff_member_id).toBe(pinStaffMemberId);
      expect(r2.res.staff_member_id).toBe(pinStaffMemberId);

      // Unrelated same-store PIN Staff B cannot claim or inspect the finalized order on a separate connection
      await expect(
        withConnection('service_role', '', async (client) => {
          await client.query(
            `SELECT public.complete_pos_checkout_as_staff(
               $1, $2, $3, 'T1', NULL, $4::jsonb, 0, NULL, NULL, $5::jsonb, now(), NULL, $6, $7, $8, $9, NULL, 'LIVE'
             )`,
            [
              pinStaff2TokenHash,
              pinOrderId,
              TERMINAL_1_ID,
              singleItemJson,
              cashPaymentJson,
              menuItemPrice,
              expectedTotal,
              pinStaff2MemberId,
              activeSessionId,
            ]
          );
        })
      ).rejects.toThrow(/belongs to another store or cashier/i);
    } finally {
      if (barrierHeld) {
        await barrier.query('ROLLBACK').catch(() => {});
      }
      barrier.release();
    }
  }, 25_000);
});
