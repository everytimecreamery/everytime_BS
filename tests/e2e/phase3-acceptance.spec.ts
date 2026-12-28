import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { Client } from 'pg';
import {
  connectLocalDb,
  deactivateTestStaff,
  ensureTestOwner,
  ensureTestStaff,
  formatPaise,
  getLatestOrder,
  getMenuItem,
  isLocalSupabaseAvailable,
  loginAsOwner,
  loginAsStaff,
  resolveStoreAndTerminal,
  secureCookieTransportSkip,
  stopOwnedActiveBillingSession,
  type LocalActors,
  type TestOwner,
  type TestStaff,
} from './fixtures/local-stack';

/**
 * Phase 3 — POS Operational Excellence browser acceptance.
 *
 * Runs against the real production build and the local Supabase stack.
 * Covers Staff order history search/filter/detail/reprint, order-history error
 * recovery, real browser offline queuing + reconnect sync to Owner review, and
 * Owner live/stale monitoring, delayed review visibility, reporting/Z-report
 * navigation and responsive layout checks.
 */

const OWNER_EMAIL = 'e2e-phase3-owner@everytime.local';
const STAFF_CODE = 'E2EPH3A1';
const PRODUCT_NAME = 'Madagascar Vanilla';

let pg: Client | null = null;
let actors: LocalActors | null = null;
let owner: TestOwner | null = null;
let staff: TestStaff | null = null;
let skipReason = '';

async function newPageFrom(
  browser: Browser,
  baseURL: string | undefined,
  viewport?: { width: number; height: number }
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL,
    ignoreHTTPSErrors: true,
    ...(viewport ? { viewport } : {}),
  });
  const page = await context.newPage();
  return { context, page };
}

async function addProductToCart(
  page: Page,
  productName: string,
  categoryId: string
): Promise<void> {
  await page
    .getByRole('region', { name: 'Categories Sidebar' })
    .getByRole('button', { name: new RegExp(`^${categoryId}$`, 'i') })
    .click();
  await page.getByLabel('Search menu products').fill(productName);
  await page.getByRole('article', { name: new RegExp(productName, 'i') }).click();
  const cart = page.getByRole('region', { name: 'Order Cart Sidebar' });
  await expect(cart.getByText(productName)).toBeVisible();
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect
    .poll(async () =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
      )
    )
    .toBe(true);
}

test.describe('Phase 3 acceptance', () => {
  test.beforeAll(async () => {
    if (!(await isLocalSupabaseAvailable())) {
      skipReason =
        'Local Supabase (http://127.0.0.1:54321) is not running; Phase 3 acceptance needs the local stack.';
      return;
    }

    pg = await connectLocalDb();
    actors = await resolveStoreAndTerminal(pg);
    owner = await ensureTestOwner(pg, actors, {
      email: OWNER_EMAIL,
      fullName: 'E2E Phase3 Owner',
    });
    staff = await ensureTestStaff(pg, actors, {
      employeeCode: STAFF_CODE,
      fullName: 'E2E Phase3 Cashier',
    });
  });

  test.beforeEach(() => {
    test.skip(Boolean(skipReason), skipReason);
  });

  test.afterEach(async ({}, testInfo) => {
    if (!pg || !staff) return;
    await stopOwnedActiveBillingSession(pg, staff, testInfo.project.use.baseURL);
  });

  test.afterAll(async ({}, testInfo) => {
    if (!pg) return;
    try {
      if (staff) {
        await stopOwnedActiveBillingSession(pg, staff, testInfo.project.use.baseURL);
      }
    } finally {
      try {
        await deactivateTestStaff(pg, staff);
      } finally {
        await pg.end();
        pg = null;
      }
    }
  });

  test('Staff order history: search, date filters, detail, reprint, responsive', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    const baseURL = testInfo.project.use.baseURL;
    const product = await getMenuItem(pg!, PRODUCT_NAME);
    const expectedTotal = product.pricePaise + Math.round(product.pricePaise * 0.05);
    const session = await newPageFrom(browser, baseURL);
    const page = session.page;

    try {
      await loginAsStaff(page, staff!);
      await expect(page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByLabel(/Connectivity: Online/i)).toBeVisible();

      // Real checkout creates a server-confirmed order with persisted snapshots.
      await addProductToCart(page, PRODUCT_NAME, product.categoryId);
      const cart = page.getByRole('region', { name: 'Order Cart Sidebar' });
      await cart.getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i }).click();
      const payDialog = page.getByRole('dialog');
      await payDialog.getByRole('button', { name: /^Cash$/i }).click();
      await payDialog.getByRole('button', { name: /Confirm Payment Received/i }).click();
      await expect(payDialog).not.toBeVisible({ timeout: 30_000 });
      await expect(cart.getByText('Your cart is empty')).toBeVisible({ timeout: 30_000 });

      await expect
        .poll(async () => (await getLatestOrder(pg!))?.status ?? null, { timeout: 20_000 })
        .toBe('COMPLETED');
      const order = await getLatestOrder(pg!);
      expect(order).not.toBeNull();
      expect(order!.totalPaise).toBe(expectedTotal);

      const dbCountsBefore = await pg!.query(
        `SELECT (SELECT count(*) FROM orders)::int AS orders_count,
                (SELECT count(*) FROM payments)::int AS payments_count`
      );

      // Open order history.
      await page.getByRole('button', { name: 'Order History' }).click();
      const history = page.getByRole('dialog', { name: 'Order History' });
      await expect(history).toBeVisible();
      const orderRow = history.locator(`[data-order-id="${order!.id}"]`);
      await expect(orderRow).toHaveCount(1, { timeout: 20_000 });

      // Tablet-landscape layout check with the modal open.
      await page.setViewportSize({ width: 1180, height: 820 });
      const box = await history.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(1181);
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath('staff-order-history-tablet.png') });

      // Identifier search (order token).
      const searchInput = history.getByLabel('Search orders');
      await searchInput.fill(order!.token);
      await expect(orderRow).toHaveCount(1, { timeout: 15_000 });

      // Empty search state for an invalid query.
      await searchInput.fill('ZZZ-NO-MATCH-9999');
      await expect(history.getByText('No completed orders found')).toBeVisible({
        timeout: 15_000,
      });

      // Clear search and search by product name.
      await searchInput.fill('');
      await expect(orderRow).toHaveCount(1, { timeout: 15_000 });
      await searchInput.fill('Madagascar');
      await expect(orderRow).toHaveCount(1, { timeout: 15_000 });
      await searchInput.fill('');
      await expect(orderRow).toHaveCount(1, { timeout: 15_000 });

      // Date presets.
      const todayRes = await pg!.query(
        `SELECT public.resolve_business_date($1::uuid, clock_timestamp())::text AS d`,
        [actors!.storeId]
      );
      const todayBusinessDate: string = todayRes.rows[0].d;

      await history.getByRole('button', { name: 'Today' }).click();
      await expect(orderRow).toHaveCount(1, { timeout: 15_000 });
      await history.getByRole('button', { name: 'Yesterday' }).click();
      await expect(orderRow).toHaveCount(0, { timeout: 15_000 });
      await history.getByRole('button', { name: 'Last 7 Days' }).click();
      await expect(orderRow).toHaveCount(1, { timeout: 15_000 });
      await history.getByRole('button', { name: 'Last 30 Days' }).click();
      await expect(orderRow).toHaveCount(1, { timeout: 15_000 });

      // Custom date range validation and valid range.
      await history.getByRole('button', { name: 'Custom Range' }).click();
      const startInput = history.getByLabel('Custom range start date');
      const endInput = history.getByLabel('Custom range end date');
      await startInput.fill('2026-12-31');
      await endInput.fill('2026-01-01');
      await expect(history.getByText(/End date cannot be earlier than start date/i)).toBeVisible();
      await startInput.fill(todayBusinessDate);
      await endInput.fill(todayBusinessDate);
      await expect(orderRow).toHaveCount(1, { timeout: 15_000 });

      // Order detail / read-only receipt.
      await history
        .getByRole('button', { name: `View receipt for order ${order!.token}` })
        .click();
      const receipt = page.locator(
        `[aria-label="Historical Receipt Order ${order!.token}"][data-order-id="${order!.id}"]`
      );
      await expect(receipt).toBeVisible();
      await expect(page.getByText('Official Receipt Preview (Read-Only)')).toBeVisible();
      await expect(receipt.getByText(PRODUCT_NAME)).toBeVisible();
      await expect(receipt.getByText(/CGST \(/i)).toBeVisible();
      await expect(receipt.getByText(/SGST \(/i)).toBeVisible();
      await expect(receipt.getByText(formatPaise(order!.totalPaise)).first()).toBeVisible();
      await expect(receipt.getByText(/Total Paid/i)).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('staff-receipt-reprint.png') });

      // Print/reprint is read-only: intercepted print call, no new DB rows.
      await page.evaluate(() => {
        const w = window as Window & { __printCount?: number };
        w.__printCount = 0;
        window.print = () => {
          w.__printCount = (w.__printCount ?? 0) + 1;
        };
      });
      await receipt.getByRole('button', { name: 'Print Receipt' }).click();
      expect(
        await page.evaluate(() => (window as Window & { __printCount?: number }).__printCount)
      ).toBe(1);

      const dbCountsAfter = await pg!.query(
        `SELECT (SELECT count(*) FROM orders)::int AS orders_count,
                (SELECT count(*) FROM payments)::int AS payments_count`
      );
      expect(dbCountsAfter.rows[0]).toEqual(dbCountsBefore.rows[0]);

      await page.setViewportSize({ width: 1280, height: 720 });
      await page.getByRole('button', { name: 'Back to Order History' }).click();
      await page.getByRole('button', { name: 'Close Order History' }).click();
      await expect(history).not.toBeVisible();
    } finally {
      await session.context.close();
    }
  });

  test('Staff order history shows error state and recovers on refresh', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    const baseURL = testInfo.project.use.baseURL;
    const session = await newPageFrom(browser, baseURL);
    const page = session.page;

    try {
      await loginAsStaff(page, staff!);
      await expect(page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });

      // Real offline condition makes both the server action and the direct
      // database fallback fail, so the modal must show its error state.
      await session.context.setOffline(true);
      await expect(page.getByLabel(/Connectivity: Offline/i)).toBeVisible({ timeout: 20_000 });

      await page.getByRole('button', { name: 'Order History' }).click();
      const history = page.getByRole('dialog', { name: 'Order History' });
      await expect(history).toBeVisible();
      await expect(history.getByText('Offline / Local')).toBeVisible({ timeout: 20_000 });
      await expect(history.getByLabel('Search orders')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('staff-order-history-error.png') });

      // Recovery: reconnect and refresh database orders.
      await session.context.setOffline(false);
      await history.getByRole('button', { name: 'Refresh Database Orders' }).click();
      await expect(history.getByText('Cloud Live')).toBeVisible({ timeout: 20_000 });

      await page.getByRole('button', { name: 'Close Order History' }).click();
      await expect(history).not.toBeVisible();
    } finally {
      await session.context.close();
    }
  });

  test('Offline indicator, pending order visibility, reconnect sync to Owner review', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    const baseURL = testInfo.project.use.baseURL;
    const product = await getMenuItem(pg!, PRODUCT_NAME);
    const session = await newPageFrom(browser, baseURL);
    const page = session.page;

    try {
      await loginAsStaff(page, staff!);
      await expect(page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByLabel(/Connectivity: Online/i)).toBeVisible();

      const pendingBeforeRes = await pg!.query(
        `SELECT count(*)::int AS c FROM delayed_offline_orders WHERE review_status = 'PENDING_REVIEW'`
      );
      const pendingBefore: number = pendingBeforeRes.rows[0].c;

      // Real browser offline condition.
      await session.context.setOffline(true);
      await expect(page.getByLabel(/Connectivity: Offline/i)).toBeVisible({ timeout: 20_000 });

      await addProductToCart(page, PRODUCT_NAME, product.categoryId);
      const cart = page.getByRole('region', { name: 'Order Cart Sidebar' });
      await cart.getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i }).click();
      const payDialog = page.getByRole('dialog');
      await expect(payDialog.getByText('Offline Mode — Saving Locally')).toBeVisible();
      await payDialog
        .getByRole('button', { name: /Save Offline Order & Continue|Queue Offline & Continue/i })
        .click();
      await expect(payDialog).not.toBeVisible({ timeout: 20_000 });
      await expect(cart.getByText('Your cart is empty')).toBeVisible({ timeout: 20_000 });

      // Pending visibility on the status bar / warning banner.
      await expect(page.getByText(/1 Pending Sync/i)).toBeVisible({ timeout: 20_000 });
      await page.screenshot({ path: testInfo.outputPath('staff-offline-pending.png') });

      // Pending offline order is visible in history with honest unconfirmed state.
      await page.getByRole('button', { name: 'Order History' }).click();
      const history = page.getByRole('dialog', { name: 'Order History' });
      await expect(history).toBeVisible();
      await expect(history.getByText(/Pending Sync/i).first()).toBeVisible({ timeout: 15_000 });
      await page.getByRole('button', { name: 'Close Order History' }).click();

      const storedOrders = await page.evaluate(() => {
        const raw = window.localStorage.getItem('everytime_creamery_order_history_v1');
        return raw ? (JSON.parse(raw) as Array<{ id: string; syncStatus?: string }>) : [];
      });
      const offlineOrderId = storedOrders[storedOrders.length - 1]?.id;
      expect(offlineOrderId).toBeTruthy();
      expect(storedOrders[storedOrders.length - 1]?.syncStatus).not.toBe('SYNCED');

      // Reconnect and let the existing single-flight sync engine submit the
      // offline order automatically when connectivity returns.
      await session.context.setOffline(false);
      await expect(page.getByLabel(/Connectivity: Online/i)).toBeVisible({ timeout: 30_000 });

      await expect
        .poll(
          async () => {
            const res = await pg!.query(
              `SELECT count(*)::int AS c FROM delayed_offline_orders WHERE review_status = 'PENDING_REVIEW'`
            );
            return res.rows[0].c as number;
          },
          { timeout: 45_000 }
        )
        .toBeGreaterThan(pendingBefore);

      // Offline orders route to Owner review, never directly into finalized orders.
      const finalizedCheck = await pg!.query('SELECT id FROM orders WHERE id = $1', [
        offlineOrderId,
      ]);
      expect(finalizedCheck.rows).toHaveLength(0);

      await expect(page.getByText(/\d+ Owner Review/i).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText('Outbox Clear')).toBeVisible({ timeout: 15_000 });
      await expect(
        page.getByText(/await owner review before inclusion in finalized sales/i)
      ).toBeVisible({ timeout: 15_000 });
      await page.screenshot({ path: testInfo.outputPath('staff-owner-review-pending.png') });
    } finally {
      await session.context.close();
    }
  });

  test('Owner monitoring: live/stale state, recovery, review visibility, reports and Z-report navigation', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    const baseURL = testInfo.project.use.baseURL;
    const session = await newPageFrom(browser, baseURL);
    const page = session.page;

    try {
      // Block the SSE stream first so monitoring uses the automatic polling
      // fallback. Playwright offline emulation keeps an already-open SSE
      // stream alive, so polling is the deterministic path for stale detection.
      await session.context.route('**/api/owner/billing-stream*', (route) => route.abort());

      await loginAsOwner(page, owner!);
      await expectNoHorizontalOverflow(page);

      await page.getByRole('button', { name: /^Billing Sessions$/i }).click();
      await expect(page.getByText('Current Status by Store & Terminal')).toBeVisible({
        timeout: 30_000,
      });
      await expect(page.getByText('Auto-Refresh · Polling').first()).toBeVisible({
        timeout: 20_000,
      });

      // Wait for the initial polling snapshot to complete so monitoring has
      // last-known terminal data before simulating a network interruption.
      const terminalOverview = page.getByRole('region', {
        name: 'Terminal Billing Status Overview',
      });
      await expect(terminalOverview.getByRole('article').first()).toBeVisible({
        timeout: 30_000,
      });
      await expect(
        page.getByRole('button', { name: 'Refresh Billing Monitor' })
      ).toBeEnabled({ timeout: 20_000 });

      // Polling -> stale on real network interruption.
      await session.context.setOffline(true);
      const staleWarning = page.getByLabel('Stale Monitoring Data Warning');
      await expect(staleWarning).toBeVisible({ timeout: 35_000 });
      await expect(page.getByText(/Showing last known data/i)).toBeVisible();
      await expect(page.getByText('Updates Interrupted · Showing Stale Data')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('owner-monitoring-stale.png') });

      // Recovery clears stale state.
      await session.context.setOffline(false);
      await page.getByRole('button', { name: 'Refresh Billing Monitor' }).click();
      await expect(staleWarning).not.toBeVisible({ timeout: 20_000 });
      await expect(page.getByText('Auto-Refresh · Polling').first()).toBeVisible({
        timeout: 20_000,
      });

      // Restore SSE and reload: live stream status is shown again.
      await session.context.unroute('**/api/owner/billing-stream*');
      await page.reload({ waitUntil: 'domcontentloaded' });
      const billingButton = page.getByRole('button', { name: /^Billing Sessions$/i });
      await expect(billingButton).toBeVisible({ timeout: 30_000 });
      await billingButton.click();
      await expect(page.getByText('Live Auto-Sync').first()).toBeVisible({ timeout: 25_000 });
      await expect(page.getByLabel('Stale Monitoring Data Warning')).not.toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('owner-monitoring-live.png') });

      // Delayed offline order review visibility matches the database.
      const pendingRes = await pg!.query(
        `SELECT count(*)::int AS c FROM delayed_offline_orders WHERE review_status = 'PENDING_REVIEW'`
      );
      const pendingCount: number = pendingRes.rows[0].c;
      await expect(page.getByText('Delayed Offline Order Review')).toBeVisible();
      await expect(page.getByLabel('Pending delayed review count')).toContainText(
        `${pendingCount} Pending Review`
      );
      if (pendingCount > 0) {
        const pendingCards = page.locator('article[aria-label^="Delayed Order "]');
        expect(await pendingCards.count()).toBeGreaterThanOrEqual(1);
        await expect(
          page.getByRole('button', { name: /^Approve delayed order / }).first()
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: /^Reject delayed order / }).first()
        ).toBeVisible();
      }

      // Existing reporting / Daily Closure / Z-Report navigation (no closure action).
      await page.getByRole('button', { name: /^Reports & Z-Report$/i }).click();
      await expect(page.getByText('Sales & Business Reports')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole('tablist', { name: 'Owner reporting sections' })).toBeVisible();
      await page.getByRole('tab', { name: 'Daily Closure & Z-Report' }).click();
      const closureRegion = page.getByLabel('Owner Daily Closure and Z-Report');
      await expect(closureRegion).toBeVisible({ timeout: 30_000 });
      await expect(closureRegion.getByText(/Immutable Z-Reports/i)).toBeVisible();
      await expect(closureRegion.getByText(/Authorized Daily Closure/i).first()).toBeVisible();

      // Tablet-landscape-sized check on Owner portal.
      await page.setViewportSize({ width: 1180, height: 820 });
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath('owner-closure-tablet.png') });
      await page.setViewportSize({ width: 1280, height: 720 });
    } finally {
      await session.context.close();
    }
  });

  test('Responsive layouts: Staff and Owner portals fit desktop and tablet-landscape viewports', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(240_000);
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    const baseURL = testInfo.project.use.baseURL;

    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 1180, height: 820 },
    ]) {
      const staffSession = await newPageFrom(browser, baseURL, viewport);
      try {
        await loginAsStaff(staffSession.page, staff!);
        await expect(staffSession.page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });
        await expectNoHorizontalOverflow(staffSession.page);
        await staffSession.page.getByRole('button', { name: 'Order History' }).click();
        const history = staffSession.page.getByRole('dialog', { name: 'Order History' });
        await expect(history).toBeVisible();
        const box = await history.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1);
        await expectNoHorizontalOverflow(staffSession.page);
      } finally {
        await staffSession.context.close();
      }

      const ownerSession = await newPageFrom(browser, baseURL, viewport);
      try {
        await loginAsOwner(ownerSession.page, owner!);
        await expectNoHorizontalOverflow(ownerSession.page);
        await ownerSession.page.getByRole('button', { name: /^Billing Sessions$/i }).click();
        await expect(
          ownerSession.page.getByText('Current Status by Store & Terminal')
        ).toBeVisible({ timeout: 30_000 });
        await expectNoHorizontalOverflow(ownerSession.page);
      } finally {
        await ownerSession.context.close();
      }

      // Each loop iteration signs in as the same Staff account; stop only our owned session.
      if (pg && staff) {
        await stopOwnedActiveBillingSession(pg, staff, baseURL);
      }
    }
  });
});
