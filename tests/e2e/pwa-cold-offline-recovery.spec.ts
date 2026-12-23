import { test, expect, chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { hashPin } from '../../lib/auth/pin';
import { cleanupTestStaffSession, type TestStaff } from './fixtures/local-stack';

const LOCAL_SUPABASE_URL = 'http://127.0.0.1:54321';
const LOCAL_DB_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const LOCAL_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3000';
const TEST_STAFF_CODE = 'PWAE2E01';
const TEST_STAFF_PIN = '2468';
const TEST_STAFF_NAME = 'PWA E2E Cashier';
const TEST_OWNER_EMAIL = 'pwa-e2e-owner@everytime.local';
const TEST_OWNER_PASSWORD = 'OwnerE2E!2026';

async function isLocalSupabaseAvailable(): Promise<boolean> {
  try {
    const res = await fetch(`${LOCAL_SUPABASE_URL}/rest/v1/`, {
      headers: { apikey: LOCAL_SERVICE_ROLE_KEY },
      signal: AbortSignal.timeout(2_000),
    });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function ensureLocalTestActors(pg: Client): Promise<{
  storeId: string;
  terminalId: string;
  staffMemberId: string;
  ownerUserId: string;
}> {
  const storeRes = await pg.query(
    'SELECT id FROM stores ORDER BY created_at ASC LIMIT 1'
  );
  if (storeRes.rows.length === 0) {
    throw new Error('Local Supabase database has no store seeded.');
  }
  const storeId: string = storeRes.rows[0].id;

  const termRes = await pg.query(
    'SELECT id FROM terminals WHERE store_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1',
    [storeId]
  );
  if (termRes.rows.length === 0) {
    throw new Error('Local Supabase database has no terminal seeded.');
  }
  const terminalId: string = termRes.rows[0].id;

  // Upsert dedicated test staff member with fresh PIN hash (non-destructive)
  const pinHash = hashPin(TEST_STAFF_PIN);
  const existingStaff = await pg.query(
    'SELECT id FROM staff_members WHERE store_id = $1 AND cashier_code = $2 LIMIT 1',
    [storeId, TEST_STAFF_CODE]
  );

  let staffMemberId: string;
  if (existingStaff.rows.length > 0) {
    staffMemberId = existingStaff.rows[0].id;
    await pg.query(
      'UPDATE staff_members SET full_name = $1, pin_hash = $2, is_active = true WHERE id = $3',
      [TEST_STAFF_NAME, pinHash, staffMemberId]
    );
  } else {
    const inserted = await pg.query(
      `INSERT INTO staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id`,
      [storeId, TEST_STAFF_NAME, TEST_STAFF_CODE, pinHash]
    );
    staffMemberId = inserted.rows[0].id;
  }

  // Ensure dedicated test Owner user in local Supabase Auth (strictly 127.0.0.1!)
  let ownerUserId: string | null = null;
  const listRes = await fetch(
    `${LOCAL_SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=100`,
    {
      headers: {
        apikey: LOCAL_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}`,
      },
    }
  );
  if (listRes.ok) {
    const listJson = (await listRes.json()) as {
      users?: Array<{ id: string; email?: string }>;
    };
    const found = (listJson.users || []).find(
      (u) => u.email?.toLowerCase() === TEST_OWNER_EMAIL.toLowerCase()
    );
    if (found) {
      ownerUserId = found.id;
      await fetch(`${LOCAL_SUPABASE_URL}/auth/v1/admin/users/${ownerUserId}`, {
        method: 'PUT',
        headers: {
          apikey: LOCAL_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          password: TEST_OWNER_PASSWORD,
          email_confirm: true,
        }),
      });
    }
  }

  if (!ownerUserId) {
    const createRes = await fetch(`${LOCAL_SUPABASE_URL}/auth/v1/admin/users`, {
      method: 'POST',
      headers: {
        apikey: LOCAL_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: TEST_OWNER_EMAIL,
        password: TEST_OWNER_PASSWORD,
        email_confirm: true,
      }),
    });
    if (!createRes.ok) {
      throw new Error(
        `Failed to create local E2E owner user: ${createRes.status} ${await createRes.text()}`
      );
    }
    const created = (await createRes.json()) as { id: string };
    ownerUserId = created.id;
  }

  await pg.query(
    `INSERT INTO profiles (id, store_id, role, full_name, is_active)
     VALUES ($1, $2, 'owner', 'PWA E2E Owner', true)
     ON CONFLICT (id) DO UPDATE
     SET store_id = EXCLUDED.store_id, role = 'owner', full_name = EXCLUDED.full_name, is_active = true`,
    [ownerUserId, storeId]
  );

  return { storeId, terminalId, staffMemberId, ownerUserId };
}

test.describe('Phase 3.1 — Live Chromium PWA & Cold Offline Recovery Lifecycle', () => {
  test.setTimeout(180_000);

  test('full 20-step cold offline recovery, IndexedDB persistence, reconnect sync, Owner review & billing isolation', async ({}, testInfo) => {
    // Chromium-only by design: the spec launches its own persistent Chromium
    // profile. The tablet (WebKit) project does not implement this persistent
    // profile flow.
    test.skip(
      testInfo.project.name !== 'chromium',
      'Cold offline recovery is verified in the Chromium project only.'
    );
    const localSupabaseUp = await isLocalSupabaseAvailable();
    test.skip(
      !localSupabaseUp,
      'Local Supabase (http://127.0.0.1:54321) is unavailable; skipping live DB E2E.'
    );

    // Safety guard: strictly local database only
    expect(LOCAL_SUPABASE_URL).toContain('127.0.0.1');
    expect(LOCAL_DB_URL).toContain('127.0.0.1');

    const pg = new Client({ connectionString: LOCAL_DB_URL });
    await pg.connect();

    const userDataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'everytime-pwa-e2e-')
    );

    let actors: Awaited<ReturnType<typeof ensureLocalTestActors>> | null = null;
    let offlineOrderId = '';
    let activeBillingSessionId = '';

    try {
      actors = await ensureLocalTestActors(pg);

      // -----------------------------------------------------------------------
      // PHASE A: Initial Online Visit — SW Install/Activate/Precache + Offline Order + Active Draft
      // -----------------------------------------------------------------------
      const context1 = await chromium.launchPersistentContext(userDataDir, {
        viewport: { width: 1280, height: 800 },
        serviceWorkers: 'allow',
      });

      try {
        const page1 = context1.pages()[0] || (await context1.newPage());
        const page1Errors: string[] = [];
        page1.on('pageerror', (err) => page1Errors.push(err.message));

        // 1. Sign in via Staff PIN login -> lands on /staff online
        await page1.goto(`${BASE_URL}/login?mode=staff`, {
          waitUntil: 'networkidle',
        });
        await page1.getByLabel(/Employee Code/i).fill(TEST_STAFF_CODE);
        await page1.getByLabel(/Personal PIN/i).fill(TEST_STAFF_PIN);
        await page1.getByRole('button', { name: /Sign In to POS/i }).click();

        await page1.waitForURL(/\/staff/, { timeout: 20_000 });
        await expect(page1.getByText(/Online · Backend Ready/i)).toBeVisible({
          timeout: 20_000,
        });

        // Confirm Staff login started/reused an ACTIVE billing session
        const activeAfterLogin = await pg.query(
          `SELECT id, status, terminal_id, staff_member_id FROM billing_sessions
           WHERE terminal_id = $1 AND status = 'ACTIVE'`,
          [actors.terminalId]
        );
        expect(activeAfterLogin.rows.length).toBe(1);
        activeBillingSessionId = activeAfterLogin.rows[0].id;

        // 2 & 3. Wait for Service Worker registration, activation & required asset caching
        const swStatus = await page1.evaluate(async () => {
          const reg = await navigator.serviceWorker.ready;
          const worker = reg.active || navigator.serviceWorker.controller;
          if (!worker) throw new Error('No active Service Worker found');

          const askStatus = () =>
            new Promise<{
              version: string;
              shellCached: boolean;
              staticAssetCount: number;
              cacheNames: string[];
            }>((resolve, reject) => {
              const ch = new MessageChannel();
              const timer = setTimeout(
                () => reject(new Error('SW GET_STATUS timed out')),
                5000
              );
              ch.port1.onmessage = (ev) => {
                clearTimeout(timer);
                resolve(ev.data);
              };
              worker.postMessage({ type: 'GET_STATUS' }, [ch.port2]);
            });

          // Wait up to 8s for controller + precache completion
          for (let i = 0; i < 16; i++) {
            const st = await askStatus();
            if (st.shellCached && st.staticAssetCount >= 5) {
              return st;
            }
            await new Promise((r) => setTimeout(r, 500));
          }
          return await askStatus();
        });

        expect(swStatus.shellCached).toBe(true);
        expect(swStatus.staticAssetCount).toBeGreaterThanOrEqual(5);
        await expect(page1.getByText(/Offline Shell Ready/i)).toBeVisible({
          timeout: 15_000,
        });

        // Security audit of live Cache Storage: no /staff HTML, no /api/*, no /owner, no credentials or user PII
        const cacheAudit = await page1.evaluate(async () => {
          const names = await caches.keys();
          const allUrls: string[] = [];
          const sensitiveHits: string[] = [];
          for (const name of names) {
            const cache = await caches.open(name);
            const keys = await cache.keys();
            for (const req of keys) {
              allUrls.push(req.url);
              const res = await cache.match(req);
              if (res) {
                if (res.headers.has('set-cookie') || res.headers.has('authorization')) {
                  sensitiveHits.push(`sensitive-header:${req.url}`);
                }
                const ct = (res.headers.get('content-type') || '').toLowerCase();
                if (ct.includes('text/') || ct.includes('json') || ct.includes('javascript')) {
                  const text = await res.text();
                  for (const forbidden of [
                    'PWAE2E01',
                    'PWA E2E Cashier',
                    'pwa-e2e-owner@everytime.local',
                    'OwnerE2E!2026',
                    'sb_secret_N7UND0',
                    'EGIM96RAZx35lJzdJsyH',
                  ]) {
                    if (text.includes(forbidden)) {
                      sensitiveHits.push(`${forbidden}@${req.url}`);
                    }
                  }
                }
              }
            }
          }
          return { names, allUrls, sensitiveHits };
        });

        expect(cacheAudit.sensitiveHits).toEqual([]);
        expect(
          cacheAudit.allUrls.some((u) => new URL(u).pathname === '/offline/staff')
        ).toBe(true);
        expect(
          cacheAudit.allUrls.some((u) => new URL(u).pathname === '/staff')
        ).toBe(false);
        expect(
          cacheAudit.allUrls.some((u) => new URL(u).pathname.startsWith('/api/'))
        ).toBe(false);
        expect(
          cacheAudit.allUrls.some((u) => new URL(u).pathname.startsWith('/owner'))
        ).toBe(false);

        // 4. Disconnect network & create a test offline order
        await context1.setOffline(true);
        await page1.evaluate(() => {
          window.dispatchEvent(new Event('offline'));
        });
        await expect(
          page1.getByText(/Offline Mode \(Local IndexedDB\)/i)
        ).toBeVisible({ timeout: 10_000 });

        const categoriesSidebar = page1.getByRole('region', {
          name: 'Categories Sidebar',
        });
        const menuCatalog = page1.getByRole('region', {
          name: 'Direct Menu Catalog',
        });
        const cartSidebar = page1.getByRole('region', {
          name: 'Order Cart Sidebar',
        });

        await categoriesSidebar.getByRole('button', { name: 'Gelato' }).click();
        await menuCatalog
          .getByRole('article', { name: /Madagascar Vanilla/i })
          .click();
        await expect(cartSidebar.getByText(/Madagascar Vanilla/i)).toBeVisible();

        // Open Payment Preview & save offline order (CASH)
        await cartSidebar
          .getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i })
          .click();
        const payDialog = page1.getByRole('dialog');
        await expect(payDialog).toBeVisible();
        await payDialog.getByRole('button', { name: /^Cash$/i }).click();

        const saveOfflineBtn = payDialog.getByRole('button', {
          name: /Save Offline Order & Continue|Queue Offline & Continue/i,
        });
        await expect(saveOfflineBtn).toBeVisible({ timeout: 10_000 });
        await saveOfflineBtn.click();
        await expect(payDialog).not.toBeVisible({ timeout: 10_000 });

        // 5 & 6. Confirm PENDING_SYNC & UNCONFIRMED_LOCAL in IndexedDB
        const idbRecords = await page1.evaluate(async () => {
          return await new Promise<
            Array<{
              localId: string;
              state: string;
              paymentConfirmationStatus: string;
              localToken: string;
            }>
          >((resolve, reject) => {
            const req = indexedDB.open('everytime_pos_offline_db', 1);
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction('transactions', 'readonly');
              const store = tx.objectStore('transactions');
              const getAll = store.getAll();
              getAll.onsuccess = () => {
                db.close();
                resolve(getAll.result || []);
              };
              getAll.onerror = () => reject(getAll.error);
            };
          });
        });

        expect(idbRecords.length).toBeGreaterThanOrEqual(1);
        const pendingRec = idbRecords.find((r) => r.state === 'PENDING_SYNC');
        expect(pendingRec).toBeDefined();
        expect(pendingRec!.paymentConfirmationStatus).toBe('UNCONFIRMED_LOCAL');
        offlineOrderId = pendingRec!.localId;

        // 7. Confirm NO finalized server order or delayed offline order exists yet in Postgres
        const ordersBefore = await pg.query(
          'SELECT id FROM orders WHERE id = $1',
          [offlineOrderId]
        );
        const delayedBefore = await pg.query(
          'SELECT id FROM delayed_offline_orders WHERE id = $1',
          [offlineOrderId]
        );
        expect(ordersBefore.rows.length).toBe(0);
        expect(delayedBefore.rows.length).toBe(0);

        // Also create an active PROCESSING cart draft (Pistachio Siciliano) so Step 14 verifies draft recovery
        await menuCatalog
          .getByRole('article', { name: /Pistachio Siciliano/i })
          .click();
        await expect(cartSidebar.getByText(/Pistachio Siciliano/i)).toBeVisible();

        // Wait until IndexedDB draft_tickets has persisted the active draft
        await page1.waitForFunction(async () => {
          return await new Promise<boolean>((resolve) => {
            const req = indexedDB.open('everytime_pos_offline_db', 1);
            req.onerror = () => resolve(false);
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction('draft_tickets', 'readonly');
              const getReq = tx.objectStore('draft_tickets').get('active_drafts');
              getReq.onsuccess = () => {
                db.close();
                const entry = getReq.result as { tickets?: Array<{ items?: Array<{ productName: string }> }> } | undefined;
                const hasPistachio = Boolean(
                  entry?.tickets?.some((t) =>
                    t.items?.some((it) => it.productName.includes('Pistachio'))
                  )
                );
                resolve(hasPistachio);
              };
              getReq.onerror = () => {
                db.close();
                resolve(false);
              };
            };
          });
        }, undefined, { timeout: 10_000 });

        expect(page1Errors).toEqual([]);
      } finally {
        // 8. Close the ENTIRE browser process completely
        await context1.close();
      }

      // -----------------------------------------------------------------------
      // PHASE B: Reopen Chromium Cold & Offline -> Direct /staff Navigation -> Recovery -> Reconnect
      // -----------------------------------------------------------------------
      // 9 & 10. Reopen Chromium with the EXACT SAME persistent profile while OFFLINE
      const context2 = await chromium.launchPersistentContext(userDataDir, {
        viewport: { width: 1280, height: 800 },
        offline: true,
        serviceWorkers: 'allow',
      });

      try {
        const page2 = context2.pages()[0] || (await context2.newPage());
        const page2Errors: string[] = [];
        page2.on('pageerror', (err) => page2Errors.push(err.message));

        // 11 & 12. Navigate directly to /staff while completely offline -> cached app shell loads!
        const navResponse = await page2.goto(`${BASE_URL}/staff`, {
          waitUntil: 'domcontentloaded',
          timeout: 20_000,
        });
        expect(navResponse?.status()).toBe(200);
        expect(navResponse?.headers()['x-everytime-offline-shell']).toBe('1');
        expect(new URL(page2.url()).pathname).toBe('/staff');

        // 13. Confirm pending transaction recovery
        await expect(
          page2.getByText(/Recovered Local Transactions \(IndexedDB\)/i)
        ).toBeVisible({ timeout: 15_000 });
        await expect(page2.getByText(/1x Madagascar Vanilla/i)).toBeVisible({
          timeout: 15_000,
        });
        await expect(page2.getByText(/Unconfirmed Local Payment/i)).toBeVisible();
        await expect(page2.getByText(/PENDING_SYNC/i)).toBeVisible();

        // 14. Confirm active draft recovery
        await expect(
          page2.getByText(/Recovered Active Cart Drafts/i)
        ).toBeVisible();
        await expect(page2.getByText(/1x Pistachio Siciliano/i)).toBeVisible({
          timeout: 10_000,
        });

        // 15. Confirm NO false online or authenticated state
        await expect(
          page2.getByText(/Offline Mode \(Local IndexedDB\)/i)
        ).toBeVisible();
        await expect(page2.getByText(/Auth Unverified Offline/i)).toBeVisible();
        await expect(
          page2.getByText(/Cold Offline Recovery Mode — Authentication Unverified/i)
        ).toBeVisible();
        await expect(
          page2.getByText(/Online · Backend Ready/i)
        ).not.toBeVisible();
        await expect(page2.getByText(/Server Confirmed/i)).not.toBeVisible();

        // Security verification: Owner Portal must NOT bypass offline auth
        const ownerOfflinePage = await context2.newPage();
        let ownerOfflineBlocked = false;
        try {
          await ownerOfflinePage.goto(`${BASE_URL}/owner`, { timeout: 8_000 });
        } catch {
          ownerOfflineBlocked = true;
        }
        expect(ownerOfflineBlocked).toBe(true);
        await ownerOfflinePage.close();

        expect(page2Errors).toEqual([]);

        // 16. Restore connectivity!
        await context2.setOffline(false);
        await page2.evaluate(() => {
          window.dispatchEvent(new Event('online'));
        });

        // Offline recovery shell verifies /api/pos/health (200 OK) and reloads live /staff
        await expect(page2.getByText(/Online · Backend Ready/i)).toBeVisible({
          timeout: 25_000,
        });

        // Confirm recovered active cart draft is back in the live Staff POS Cart!
        const liveCart = page2.getByRole('region', {
          name: 'Order Cart Sidebar',
        });
        await expect(liveCart.getByText(/Pistachio Siciliano/i)).toBeVisible({
          timeout: 15_000,
        });

        // 17. Confirm exactly-once synchronization into delayed_offline_orders (PENDING_REVIEW)
        await expect
          .poll(
            async () => {
              const r = await pg.query(
                `SELECT id, review_status, billing_session_id, terminal_id, staff_member_id
                 FROM delayed_offline_orders WHERE id = $1`,
                [offlineOrderId]
              );
              return r.rows.length === 1 ? r.rows[0].review_status : null;
            },
            { timeout: 25_000, intervals: [500, 1000] }
          )
          .toBe('PENDING_REVIEW');

        // Verify STILL zero finalized server orders before Owner approval & zero duplicates
        const finalizedBeforeApproval = await pg.query(
          'SELECT id FROM orders WHERE id = $1',
          [offlineOrderId]
        );
        expect(finalizedBeforeApproval.rows.length).toBe(0);

        const delayedCount = await pg.query(
          'SELECT count(*)::int AS cnt FROM delayed_offline_orders WHERE id = $1',
          [offlineOrderId]
        );
        expect(delayedCount.rows[0].cnt).toBe(1);

        // ---------------------------------------------------------------------
        // PHASE C: Owner Review & Approval + Owner Billing Isolation (Steps 18-20)
        // ---------------------------------------------------------------------
        const ownerBrowser = await chromium.launch();
        const ownerContext = await ownerBrowser.newContext({
          viewport: { width: 1280, height: 800 },
        });
        try {
          const ownerPage = await ownerContext.newPage();

          // Owner logs in at /owner/login
          await ownerPage.goto(`${BASE_URL}/owner/login`, {
            waitUntil: 'networkidle',
          });
          await ownerPage.getByLabel(/Owner Email Address/i).fill(TEST_OWNER_EMAIL);
          await ownerPage.getByLabel(/^Password/i).fill(TEST_OWNER_PASSWORD);
          await ownerPage
            .getByRole('button', { name: /Sign In as Owner/i })
            .click();

          await ownerPage.waitForURL(/\/owner$/, { timeout: 20_000 });

          // 20a. Verify Owner login did NOT alter Staff billing session
          const sessionAfterOwnerLogin = await pg.query(
            `SELECT id, status FROM billing_sessions WHERE id = $1`,
            [activeBillingSessionId]
          );
          expect(sessionAfterOwnerLogin.rows[0].status).toBe('ACTIVE');

          // 18. Navigate to Billing Sessions and approve the delayed offline order
          await ownerPage
            .getByRole('button', { name: /Billing Sessions/i })
            .click();

          const approveBtn = ownerPage.getByRole('button', {
            name: `Approve delayed order ${offlineOrderId}`,
          });
          await expect(approveBtn).toBeVisible({ timeout: 20_000 });
          await approveBtn.click();

          // Confirm promotion in PostgreSQL (delayed_offline_orders -> APPROVED, orders -> 1 row)
          await expect
            .poll(
              async () => {
                const r = await pg.query(
                  'SELECT review_status FROM delayed_offline_orders WHERE id = $1',
                  [offlineOrderId]
                );
                return r.rows[0]?.review_status ?? null;
              },
              { timeout: 15_000 }
            )
            .toBe('APPROVED');

          const finalizedAfterApproval = await pg.query(
            `SELECT id, store_id, terminal_id, billing_session_id, staff_member_id, status
             FROM orders WHERE id = $1`,
            [offlineOrderId]
          );
          expect(finalizedAfterApproval.rows.length).toBe(1);
          expect(finalizedAfterApproval.rows[0].status).toBe('COMPLETED');
          expect(finalizedAfterApproval.rows[0].billing_session_id).toBe(
            activeBillingSessionId
          );
          expect(finalizedAfterApproval.rows[0].terminal_id).toBe(
            actors.terminalId
          );
          expect(finalizedAfterApproval.rows[0].staff_member_id).toBe(
            actors.staffMemberId
          );

          // 20b. Owner logs out -> Staff billing MUST remain ACTIVE!
          await ownerPage
            .getByRole('button', { name: /Sign out of Owner Portal/i })
            .click();
          await ownerPage.waitForURL(/\/(owner\/)?login/, { timeout: 15_000 });

          const sessionAfterOwnerLogout = await pg.query(
            `SELECT id, status FROM billing_sessions WHERE id = $1`,
            [activeBillingSessionId]
          );
          expect(sessionAfterOwnerLogout.rows[0].status).toBe('ACTIVE');
        } finally {
          await ownerContext.close();
          await ownerBrowser.close();
        }

        // 19. Staff signs out cleanly -> billing session stops atomically (leaving zero active sessions!)
        await page2
          .getByRole('button', { name: /Sign out of Staff POS/i })
          .click();
        await page2.waitForURL(/\/(owner\/)?login/, { timeout: 15_000 });

        await expect
          .poll(
            async () => {
              const r = await pg.query(
                `SELECT status FROM billing_sessions WHERE id = $1`,
                [activeBillingSessionId]
              );
              return r.rows[0]?.status ?? null;
            },
            { timeout: 15_000 }
          )
          .toBe('STOPPED');
      } finally {
        await context2.close();
      }
    } finally {
      // Ownership-safe teardown: stop only this spec's own ACTIVE billing
      // session through the real Staff logout route, then deactivate only this
      // spec's Staff row. Cleanup errors propagate so teardown fails visibly.
      try {
        if (actors) {
          const ownedStaff: TestStaff = {
            staffMemberId: actors.staffMemberId,
            employeeCode: TEST_STAFF_CODE,
            pin: TEST_STAFF_PIN,
            fullName: TEST_STAFF_NAME,
            storeId: actors.storeId,
            terminalId: actors.terminalId,
          };
          await cleanupTestStaffSession(pg, ownedStaff, BASE_URL);
        }
      } finally {
        await pg.end();
        try {
          fs.rmSync(userDataDir, { recursive: true, force: true });
        } catch {
          // ignore Windows temp lock cleanup error
        }
      }
    }
  });
});
