import { test, expect, type Locator, type Page } from '@playwright/test';
import { Client } from 'pg';
import { hashPin } from '../../lib/auth/pin';
import {
  LOCAL_DB_URL,
  LOCAL_SUPABASE_URL,
  stopOwnedActiveBillingSession,
  type TestStaff,
} from './fixtures/local-stack';

/**
 * Task 2.3b — real-browser acceptance for Staff-PIN logout.
 *
 * Scope: the browser-facing logout client contract only.
 * `/api/auth/staff/logout` is intercepted at the browser network boundary so the
 * three outcomes (success, server failure, client timeout) are deterministic.
 * The interception does NOT replace the authoritative server work: the atomic
 * logout RPC (stop billing, revoke session, audit events) is covered by
 * `tests/phase322-task23b-session-continuity.test.ts` and the live E2E suite.
 *
 * Runs only in the `tablet` project (iPad gen 7 landscape: WebKit, 1080x810,
 * device scale factor 2, touch). Authentication uses the real Staff-PIN flow
 * against local Supabase; the test cashier row is created in the local Postgres
 * database with a generated PIN hash. No production system is touched.
 */

const TABLET_PROJECT = 'tablet';

const FALLBACK_BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3000';
// The real base URL for this project (the tablet project uses local HTTPS so
// WebKit will transmit the production `Secure` Staff session cookie).
let BASE_URL = FALLBACK_BASE_URL;
const LOCAL_SUPABASE_HEALTH_URL = `${LOCAL_SUPABASE_URL}/auth/v1/health`;

const STAFF_SESSION_COOKIE = 'everytime_staff_session'; // lib/auth/staff-session.ts
const LOGOUT_ROUTE = '**/api/auth/staff/logout';

const OFFLINE_DB_NAME = 'everytime_pos_offline_db';
const SESSION_CONTEXT_STORE = 'session_context';
const ACTIVE_SESSION_CONTEXT_KEY = 'active_staff_session_context';

const TEST_STAFF_CODE = 'PWLOGOUT1';
const TEST_STAFF_PIN = '7788';
const TEST_STAFF_NAME = 'Asha';

// Exact client messages from lib/auth/staffLogoutClient.ts.
const FAILED_MESSAGE = 'Failed to sign out and stop billing. Please try again.';
const UNREACHABLE_MESSAGE = 'Unable to reach the server to sign out. Please try again.';

const IPAD_LANDSCAPE = { width: 1080, height: 810 };
const IPAD_DEVICE_SCALE_FACTOR = 2;

interface CachedSessionContext {
  key: string;
  storeId: string;
  terminalId: string;
  billingSessionId: string;
  staffMemberId: string | null;
  cashierCode: string | null;
  authType: string;
  cachedAt: string;
}

let runsInThisProject = false;
let localStackAvailable = false;
let skipReason = '';
let pg: Client | null = null;
let testStoreId = '';
let testTerminalId = '';
let testStaffMemberId = '';

async function probeLocalSupabase(): Promise<boolean> {
  try {
    const res = await fetch(LOCAL_SUPABASE_HEALTH_URL, {
      signal: AbortSignal.timeout(2_000),
    });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function ensureLocalTestStaff(client: Client): Promise<void> {
  const storeRes = await client.query('SELECT id FROM stores ORDER BY created_at ASC LIMIT 1');
  if (storeRes.rows.length === 0) {
    throw new Error('Local Supabase database has no store seeded.');
  }
  testStoreId = storeRes.rows[0].id;

  const termRes = await client.query(
    'SELECT id FROM terminals WHERE store_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1',
    [testStoreId]
  );
  if (termRes.rows.length === 0) {
    throw new Error('Local Supabase database has no terminal seeded.');
  }
  testTerminalId = termRes.rows[0].id;

  const pinHash = hashPin(TEST_STAFF_PIN);
  const existing = await client.query(
    'SELECT id FROM staff_members WHERE store_id = $1 AND cashier_code = $2 LIMIT 1',
    [testStoreId, TEST_STAFF_CODE]
  );

  if (existing.rows.length > 0) {
    testStaffMemberId = existing.rows[0].id;
    await client.query(
      'UPDATE staff_members SET full_name = $1, pin_hash = $2, is_active = true WHERE id = $3',
      [TEST_STAFF_NAME, pinHash, testStaffMemberId]
    );
    return;
  }

  const inserted = await client.query(
    `INSERT INTO staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
     VALUES ($1, $2, $3, $4, true)
     RETURNING id`,
    [testStoreId, TEST_STAFF_NAME, TEST_STAFF_CODE, pinHash]
  );
  testStaffMemberId = inserted.rows[0].id;
}

async function readCachedSessionContext(page: Page): Promise<CachedSessionContext | null> {
  return await page.evaluate(
    async ({ dbName, storeName, key }) => {
      return await new Promise<CachedSessionContext | null>((resolve) => {
        const openReq = indexedDB.open(dbName, 1);
        openReq.onerror = () => resolve(null);
        openReq.onupgradeneeded = () => {
          const db = openReq.result;
          db.close();
          resolve(null);
        };
        openReq.onsuccess = () => {
          const db = openReq.result;
          try {
            const tx = db.transaction(storeName, 'readonly');
            const getReq = tx.objectStore(storeName).get(key);
            getReq.onsuccess = () => {
              const value = (getReq.result as CachedSessionContext | undefined) ?? null;
              db.close();
              resolve(value);
            };
            getReq.onerror = () => {
              db.close();
              resolve(null);
            };
          } catch {
            db.close();
            resolve(null);
          }
        };
      });
    },
    { dbName: OFFLINE_DB_NAME, storeName: SESSION_CONTEXT_STORE, key: ACTIVE_SESSION_CONTEXT_KEY }
  );
}

/**
 * Cache identity without `cachedAt`: the POS rewrites the snapshot on each billing
 * status refresh, so only the session identity proves the context was preserved.
 */
function cacheIdentity(ctx: CachedSessionContext | null) {
  if (!ctx) return null;
  return {
    key: ctx.key,
    storeId: ctx.storeId,
    terminalId: ctx.terminalId,
    billingSessionId: ctx.billingSessionId,
    staffMemberId: ctx.staffMemberId,
    cashierCode: ctx.cashierCode,
    authType: ctx.authType,
  };
}

function staffSessionCookies(cookies: Array<{ name: string; value: string }>) {
  return cookies.filter((c) => c.name === STAFF_SESSION_COOKIE && c.value !== '');
}

async function loginAsStaff(page: Page): Promise<void> {
  // networkidle: the form is a client component; typing before hydration is lost.
  await page.goto('/login?mode=staff', { waitUntil: 'networkidle' });
  const codeInput = page.getByLabel(/Employee Code/i);
  const pinInput = page.getByLabel(/Personal PIN/i);
  // Real key events: the form is controlled by React state, and WebKit does not
  // always propagate a scripted `fill` value into that state.
  await codeInput.click();
  await codeInput.pressSequentially(TEST_STAFF_CODE, { delay: 20 });
  await expect(codeInput).toHaveValue(TEST_STAFF_CODE);
  await pinInput.click();
  await pinInput.pressSequentially(TEST_STAFF_PIN, { delay: 20 });
  await expect(pinInput).toHaveValue(TEST_STAFF_PIN);
  await page.getByRole('button', { name: /Sign In to POS/i }).click();

  await expect(page).toHaveURL(/\/staff(\?|$)/, { timeout: 45_000 });
  await expect(page.getByRole('region', { name: 'Order Cart Sidebar' })).toBeVisible({
    timeout: 45_000,
  });
  await expect(page.getByRole('button', { name: 'Sign out of Staff POS' })).toBeVisible();

  // The cached continuity snapshot is written after the billing status loads.
  await expect
    .poll(async () => await readCachedSessionContext(page), { timeout: 20_000 })
    .not.toBeNull();
}

async function assertInsideViewport(target: Locator, label: string): Promise<void> {
  const viewport = target.page().viewportSize();
  expect(viewport, `${label}: viewport must be known`).not.toBeNull();
  const box = await target.boundingBox();
  expect(box, `${label}: must have a layout box`).not.toBeNull();
  const { x, y, width, height } = box!;
  expect(x, `${label}: must not start left of the viewport`).toBeGreaterThanOrEqual(0);
  expect(y, `${label}: must not start above the viewport`).toBeGreaterThanOrEqual(0);
  expect(x + width, `${label}: must not be clipped on the right`).toBeLessThanOrEqual(
    viewport!.width + 0.5
  );
  expect(y + height, `${label}: must not be clipped at the bottom`).toBeLessThanOrEqual(
    viewport!.height + 0.5
  );
}

async function assertIpadLandscapeLayout(page: Page, stage: string): Promise<void> {
  expect(page.viewportSize(), `${stage}: iPad landscape viewport`).toEqual(IPAD_LANDSCAPE);

  const metrics = await page.evaluate(() => ({
    devicePixelRatio: window.devicePixelRatio,
    hasTouch: 'ontouchstart' in window || navigator.maxTouchPoints > 0,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(metrics.devicePixelRatio, `${stage}: device scale factor`).toBe(
    IPAD_DEVICE_SCALE_FACTOR
  );
  expect(metrics.hasTouch, `${stage}: touch input`).toBe(true);
  expect(
    metrics.scrollWidth,
    `${stage}: no unintended horizontal scrolling`
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);

  const signOut = page.getByRole('button', { name: 'Sign out of Staff POS' });
  await expect(signOut).toBeVisible();

  // The header must fit the viewport: no control may spill past the right edge.
  const headerFits = await page.evaluate(() => {
    const header = document.querySelector('header');
    return header ? header.scrollWidth <= header.clientWidth + 1 : false;
  });
  expect(headerFits, `${stage}: header content must fit the viewport`).toBe(true);

  await assertInsideViewport(signOut, `${stage}: sign-out control`);
  await expect(signOut).toBeInViewport({ ratio: 1 });

  // Header controls must not overlap the sign-out control.
  const history = page.getByRole('button', { name: 'Order History' });
  const signOutBox = await signOut.boundingBox();
  const historyBox = await history.boundingBox();
  if (signOutBox && historyBox) {
    const overlaps =
      signOutBox.x < historyBox.x + historyBox.width &&
      historyBox.x < signOutBox.x + signOutBox.width &&
      signOutBox.y < historyBox.y + historyBox.height &&
      historyBox.y < signOutBox.y + signOutBox.height;
    expect(overlaps, `${stage}: sign-out must not overlap Order History`).toBe(false);
  }
}

function ownedTestStaff(): TestStaff | null {
  if (!testStaffMemberId) return null;
  return {
    staffMemberId: testStaffMemberId,
    employeeCode: TEST_STAFF_CODE,
    pin: TEST_STAFF_PIN,
    fullName: TEST_STAFF_NAME,
    storeId: testStoreId,
    terminalId: testTerminalId,
  };
}

test.describe('Task 2.3b — Staff-PIN logout browser acceptance (iPad 7 landscape)', () => {
  // The service worker proxies page fetches, and Playwright cannot intercept a
  // request that a service worker handles. Blocking it for this spec keeps the
  // logout request observable at the browser network boundary. It changes nothing
  // about the app's logout path, which never relies on the service worker.
  test.use({ serviceWorkers: 'block' });

  test.beforeAll(async ({}, testInfo) => {
    if (testInfo.project.name !== TABLET_PROJECT) return;
    runsInThisProject = true;
    BASE_URL = testInfo.project.use.baseURL || FALLBACK_BASE_URL;

    localStackAvailable = await probeLocalSupabase();
    if (!localStackAvailable) {
      skipReason = `Local Supabase (${LOCAL_SUPABASE_URL}) is not running; the Staff-PIN logout acceptance needs the real local auth stack.`;
      return;
    }

    pg = new Client({ connectionString: LOCAL_DB_URL });
    try {
      await pg.connect();
      await ensureLocalTestStaff(pg);
    } catch (err) {
      localStackAvailable = false;
      skipReason = `Local Postgres test setup failed: ${
        err instanceof Error ? err.message : String(err)
      }`;
      await pg?.end().catch(() => undefined);
      pg = null;
    }
  });

  test.beforeEach(() => {
    test.skip(
      !runsInThisProject,
      `Staff-PIN logout browser acceptance runs only in the "${TABLET_PROJECT}" project (iPad gen 7 landscape / WebKit).`
    );
    // The production Staff session cookie is `Secure`; WebKit does not send it
    // over plain http://localhost. Run this spec over the bundled local HTTPS
    // proxy: E2E_TABLET_BASE_URL=https://127.0.0.1:3443 npx playwright test \
    //   tests/e2e/staff-logout.spec.ts --project=tablet
    test.skip(
      !BASE_URL.startsWith('https://'),
      'WebKit needs local HTTPS for the Secure Staff session cookie; set E2E_TABLET_BASE_URL=https://127.0.0.1:3443.'
    );
    test.skip(!localStackAvailable, skipReason);
  });

  test.afterEach(async () => {
    if (!runsInThisProject || !localStackAvailable || !pg) return;
    const staff = ownedTestStaff();
    if (!staff) return;
    // Stop only a session proven to belong to this spec's Staff account, through
    // the real app login/logout workflow.
    await stopOwnedActiveBillingSession(pg, staff, BASE_URL);
  });

  test.afterAll(async () => {
    if (!runsInThisProject) return;

    if (pg) {
      try {
        const staff = ownedTestStaff();
        if (staff && localStackAvailable) {
          await stopOwnedActiveBillingSession(pg, staff, BASE_URL);
        }
      } finally {
        try {
          if (testStaffMemberId) {
            await pg.query('UPDATE staff_members SET is_active = false WHERE id = $1', [
              testStaffMemberId,
            ]);
            const active = await pg.query(
              `SELECT count(*)::int AS cnt FROM billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'`,
              [testTerminalId]
            );
            if (active.rows[0]?.cnt > 0) {
              console.warn(
                `[staff-logout.spec] ${active.rows[0].cnt} ACTIVE billing session(s) still open on the test terminal.`
              );
            }
          }
        } finally {
          await pg.end().catch(() => undefined);
          pg = null;
        }
      }
    }
  });

  test('successful logout redirects to the Staff login and clears the cached session context', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);

    await loginAsStaff(page);
    const cachedBefore = await readCachedSessionContext(page);
    expect(cachedBefore, 'cached Staff session context must exist before logout').not.toBeNull();
    expect(cachedBefore!.authType).toBe('staff_pin');
    expect(staffSessionCookies(await context.cookies()).length).toBe(1);
    await assertIpadLandscapeLayout(page, 'before successful logout');

    let logoutCalls = 0;
    await context.route(LOGOUT_ROUTE, async (route) => {
      logoutCalls += 1;
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'application/json',
          // Mirrors the real route: clears the HttpOnly Staff session cookie.
          'set-cookie': `${STAFF_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
        },
        body: JSON.stringify({ success: true, billingStopped: true, idempotent: false }),
      });
    });

    await Promise.all([
      page.waitForURL('**/owner/login?mode=staff', { timeout: 45_000 }),
      page.getByRole('button', { name: 'Sign out of Staff POS' }).click(),
    ]);

    expect(logoutCalls, 'exactly one logout request').toBe(1);

    const finalUrl = new URL(page.url());
    expect(finalUrl.pathname).toBe('/owner/login');
    expect(finalUrl.search).toBe('?mode=staff');
    await expect(page.getByLabel(/Employee Code/i)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('region', { name: 'Order Cart Sidebar' })).toHaveCount(0);

    await expect
      .poll(async () => await readCachedSessionContext(page), { timeout: 15_000 })
      .toBeNull();
    expect(staffSessionCookies(await context.cookies())).toEqual([]);

    // No stale Staff POS session survives the navigation.
    await page.goto('/staff');
    await expect(page).toHaveURL(/\/owner\/login\?redirect=%2Fstaff/, { timeout: 45_000 });
    await expect(page.getByRole('region', { name: 'Order Cart Sidebar' })).toHaveCount(0);
  });

  test('failed logout keeps the POS, the cached context and shows the failure message', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);

    await loginAsStaff(page);
    const cachedBefore = await readCachedSessionContext(page);
    expect(cachedBefore, 'cached Staff session context must exist before logout').not.toBeNull();
    await assertIpadLandscapeLayout(page, 'before failed logout');

    await context.route(LOGOUT_ROUTE, async (route) => {
      await route.fulfill({
        status: 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          success: false,
          error: FAILED_MESSAGE,
          billingStopped: false,
          idempotent: false,
        }),
      });
    });

    const signOut = page.getByRole('button', { name: 'Sign out of Staff POS' });
    await signOut.click();

    // Next.js also renders a route-announcer with role="alert", so match the message.
    const alert = page.getByRole('alert').filter({ hasText: FAILED_MESSAGE });
    await expect(alert).toBeVisible({ timeout: 20_000 });
    await expect(alert).toHaveText(FAILED_MESSAGE);
    await expect(alert).toBeInViewport();
    await assertInsideViewport(alert, 'failed logout: error feedback');

    await expect(page).toHaveURL(/\/staff(\?|$)/);
    await expect(page.getByRole('region', { name: 'Order Cart Sidebar' })).toBeVisible();
    await expect(signOut).toBeEnabled({ timeout: 15_000 });

    expect(cacheIdentity(await readCachedSessionContext(page))).toEqual(cacheIdentity(cachedBefore));
    expect(staffSessionCookies(await context.cookies()).length).toBe(1);

    // The valid cached session survives a reload.
    await page.reload();
    await expect(page.getByRole('region', { name: 'Order Cart Sidebar' })).toBeVisible({
      timeout: 45_000,
    });
    await expect(page.getByRole('button', { name: 'Sign out of Staff POS' })).toBeVisible();
    expect(await readCachedSessionContext(page)).not.toBeNull();
  });

  test('malformed logout response is treated as failure and preserves the session', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);

    await loginAsStaff(page);
    const cachedBefore = await readCachedSessionContext(page);
    expect(cachedBefore, 'cached Staff session context must exist before logout').not.toBeNull();

    await context.route(LOGOUT_ROUTE, async (route) => {
      // HTTP 200 without the exact `success === true` contract.
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ success: 'yes', billingStopped: true }),
      });
    });

    await page.getByRole('button', { name: 'Sign out of Staff POS' }).click();

    const alert = page.getByRole('alert').filter({ hasText: FAILED_MESSAGE });
    await expect(alert).toBeVisible({ timeout: 20_000 });
    await expect(alert).toHaveText(FAILED_MESSAGE);
    await expect(page).toHaveURL(/\/staff(\?|$)/);
    expect(cacheIdentity(await readCachedSessionContext(page))).toEqual(cacheIdentity(cachedBefore));
    expect(staffSessionCookies(await context.cookies()).length).toBe(1);
  });

  test('logout timeout after 15s fails closed without navigating', async ({ page, context }) => {
    test.setTimeout(180_000);

    await loginAsStaff(page);
    const cachedBefore = await readCachedSessionContext(page);
    expect(cachedBefore, 'cached Staff session context must exist before logout').not.toBeNull();
    await assertIpadLandscapeLayout(page, 'before timed-out logout');

    const mutationRequests: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'GET') return;
      mutationRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
    });

    await context.route(LOGOUT_ROUTE, async (route) => {
      // Hold the response past the client's 15-second bound.
      await new Promise((resolve) => setTimeout(resolve, 17_000));
      try {
        await route.fulfill({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ success: true, billingStopped: true, idempotent: false }),
        });
      } catch {
        // Expected: the app's AbortController cancelled the request at its timeout.
      }
    });

    const startedAt = Date.now();
    await page.getByRole('button', { name: 'Sign out of Staff POS' }).click();

    const alert = page.getByRole('alert').filter({ hasText: UNREACHABLE_MESSAGE });
    await expect(alert).toBeVisible({ timeout: 30_000 });
    await expect(alert).toHaveText(UNREACHABLE_MESSAGE);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(14_000);
    await expect(alert).toBeInViewport();
    await assertInsideViewport(alert, 'timed-out logout: error feedback');

    // No navigation to the Owner/Staff login as though logout succeeded.
    await expect(page).toHaveURL(/\/staff(\?|$)/);
    await expect(page.getByRole('region', { name: 'Order Cart Sidebar' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign out of Staff POS' })).toBeEnabled({
      timeout: 15_000,
    });

    expect(cacheIdentity(await readCachedSessionContext(page))).toEqual(cacheIdentity(cachedBefore));
    expect(staffSessionCookies(await context.cookies()).length).toBe(1);

    // No local client-side billing stop was attempted: the only mutation is the logout POST.
    expect(mutationRequests).toEqual(['POST /api/auth/staff/logout']);
  });
});
