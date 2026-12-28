import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { Client } from 'pg';
import {
  connectLocalDb,
  deactivateTestStaff,
  ensureTestOwner,
  ensureTestStaff,
  formatPaise,
  getActiveBillingSession,
  getLatestOrder,
  getMenuItem,
  getOrderPayments,
  isBillingSessionActive,
  isLocalSupabaseAvailable,
  loginAsOwner,
  loginAsStaff,
  logoutStaff,
  resolveStoreAndTerminal,
  secureCookieTransportSkip,
  stopOwnedActiveBillingSession,
  type LocalActors,
  type TestOwner,
  type TestStaff,
} from './fixtures/local-stack';

/**
 * Maintained Owner + Staff acceptance journey (the Task 4.1 live evidence).
 *
 * Sequence preserved from the verified manual run:
 *   Owner login -> dashboard -> seven sections -> refresh -> Staff PIN login ->
 *   billing ON -> product selection -> CASH checkout -> server confirmation ->
 *   order history -> Owner view stays read-only -> Staff logout -> billing OFF.
 *
 * Every check is deterministic local data, and the test cleans up its own
 * billing session through the real Staff logout route.
 */

const OWNER_EMAIL = 'e2e-acceptance-owner@everytime.local';
const STAFF_CODE = 'E2EACPT1';
const PRODUCT_NAME = 'Madagascar Vanilla';

let pg: Client | null = null;
let actors: LocalActors | null = null;
let owner: TestOwner | null = null;
let staff: TestStaff | null = null;
let skipReason = '';

async function newPageFrom(browser: Browser, baseURL: string | undefined): Promise<{
  context: BrowserContext;
  page: Page;
}> {
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  return { context, page };
}

test.describe('Owner + Staff acceptance journey', () => {
  test.beforeAll(async () => {
    if (!(await isLocalSupabaseAvailable())) {
      skipReason =
        'Local Supabase (http://127.0.0.1:54321) is not running; the acceptance journey needs the local stack.';
      return;
    }

    pg = await connectLocalDb();
    actors = await resolveStoreAndTerminal(pg);
    owner = await ensureTestOwner(pg, actors, {
      email: OWNER_EMAIL,
      fullName: 'E2E Acceptance Owner',
    });
    staff = await ensureTestStaff(pg, actors, {
      employeeCode: STAFF_CODE,
      fullName: 'E2E Acceptance Cashier',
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

  test('Owner monitoring, Staff PIN billing, CASH checkout, history and billing stop', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);

    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    const baseURL = testInfo.project.use.baseURL;
    const product = await getMenuItem(pg!, PRODUCT_NAME);
    const expectedTotal = product.pricePaise + Math.round(product.pricePaise * 0.05);

    const billingBefore = await getActiveBillingSession(pg!, actors!.terminalId);

    // ---------------- Owner portal (read-only monitoring) ----------------
    const ownerSession = await newPageFrom(browser, baseURL);
    try {
      await loginAsOwner(ownerSession.page, owner!);

      for (const label of [
        /^Dashboard$/i,
        /^Billing Sessions$/i,
        /^Sales$/i,
        /^Reports & Z-Report$/i,
        /^Menu Management$/i,
        /^Staff Management$/i,
        /^Settings$/i,
      ]) {
        await expect(ownerSession.page.getByRole('button', { name: label })).toBeVisible();
      }

      // Refresh must not create or stop a billing session.
      await ownerSession.page.reload({ waitUntil: 'networkidle' });
      await expect(ownerSession.page.getByRole('button', { name: /^Dashboard$/i })).toBeVisible();

      const billingAfterOwner = await getActiveBillingSession(pg!, actors!.terminalId);
      expect(billingAfterOwner?.id ?? null).toBe(billingBefore?.id ?? null);

      // ---------------- Staff portal: PIN login starts billing ----------------
      const staffSession = await newPageFrom(browser, baseURL);
      try {
        await loginAsStaff(staffSession.page, staff!);
        await expect(staffSession.page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });

        const billingAfterLogin = await getActiveBillingSession(pg!, actors!.terminalId);
        expect(billingAfterLogin).not.toBeNull();
        expect(billingAfterLogin!.terminalId).toBe(actors!.terminalId);
        expect(billingAfterLogin!.staffMemberId).toBe(staff!.staffMemberId);

        // ---------------- Product selection ----------------
        await staffSession.page
          .getByRole('region', { name: 'Categories Sidebar' })
          .getByRole('button', { name: new RegExp(`^${product.categoryId}$`, 'i') })
          .click();

        const catalog = staffSession.page.getByRole('region', { name: 'Direct Menu Catalog' });
        await catalog.getByRole('article', { name: new RegExp(PRODUCT_NAME, 'i') }).click();

        const cart = staffSession.page.getByRole('region', { name: 'Order Cart Sidebar' });
        await expect(cart.getByText(PRODUCT_NAME)).toBeVisible();
        await expect(cart.getByText(formatPaise(product.pricePaise)).first()).toBeVisible();

        // ---------------- CASH checkout ----------------
        await cart.getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i }).click();
        const payDialog = staffSession.page.getByRole('dialog');
        await expect(payDialog).toBeVisible();
        await expect(payDialog.getByText(/Payment Preview — Order/i)).toBeVisible();

        await payDialog.getByRole('button', { name: /^Cash$/i }).click();
        await expect(payDialog.getByRole('button', { name: /Confirm Payment Received/i })).toBeVisible();
        await payDialog.getByRole('button', { name: /Confirm Payment Received/i }).click();
        await expect(payDialog).not.toBeVisible({ timeout: 30_000 });

        // The cart is cleared only after the server acknowledged the order.
        await expect(cart.getByText('Your cart is empty')).toBeVisible({ timeout: 30_000 });

        // ---------------- Server-confirmed order ----------------
        await expect
          .poll(async () => (await getLatestOrder(pg!))?.status ?? null, { timeout: 20_000 })
          .toBe('COMPLETED');

        const order = await getLatestOrder(pg!);
        expect(order).not.toBeNull();
        expect(order!.storeId).toBe(actors!.storeId);
        expect(order!.terminalId).toBe(actors!.terminalId);
        expect(order!.staffMemberId).toBe(staff!.staffMemberId);
        expect(order!.billingSessionId).toBe(billingAfterLogin!.id);
        expect(order!.totalPaise).toBe(expectedTotal);
        expect(order!.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}T/);

        const payments = await getOrderPayments(pg!, order!.id);
        expect(payments).toHaveLength(1);
        expect(payments[0].method).toBe('cash');
        expect(payments[0].amountPaise).toBe(expectedTotal);

        const items = await pg!.query(
          'SELECT product_name, quantity, unit_price_paise FROM order_items WHERE order_id = $1',
          [order!.id]
        );
        expect(items.rows).toHaveLength(1);
        expect(items.rows[0].product_name).toBe(PRODUCT_NAME);
        expect(items.rows[0].quantity).toBe(1);
        expect(Number(items.rows[0].unit_price_paise)).toBe(product.pricePaise);

        // ---------------- Order history and read-only receipt ----------------
        await staffSession.page.getByRole('button', { name: 'Order History' }).click();
        const history = staffSession.page.getByRole('dialog', { name: 'Order History' });
        await expect(history).toBeVisible();
        await expect(history.getByLabel(/Search orders/i)).toBeVisible();

        const orderRow = history.locator(`[data-order-id="${order!.id}"]`);
        await expect(orderRow).toHaveCount(1);
        await orderRow
          .getByRole('button', { name: `View receipt for order ${order!.token}` })
          .click();
        await expect(
          staffSession.page.locator(
            `[aria-label="Historical Receipt Order ${order!.token}"][data-order-id="${order!.id}"]`
          )
        ).toBeVisible();
        await expect(
          staffSession.page.getByText('Official Receipt Preview (Read-Only)')
        ).toBeVisible();
        // Finalized receipts stay read-only: no post-completion editing.
        await expect(staffSession.page.getByRole('button', { name: /Edit Order/i })).toHaveCount(0);
        await expect(staffSession.page.getByText(/Amount Requiring Refund/i)).toHaveCount(0);

        await staffSession.page.getByRole('button', { name: 'Back to Order History' }).click();
        await staffSession.page.getByRole('button', { name: 'Close Order History' }).click();
        await expect(history).not.toBeVisible();

        // ---------------- Owner monitoring stays read-only ----------------
        await ownerSession.page.reload({ waitUntil: 'networkidle' });
        await ownerSession.page.getByRole('button', { name: /^Billing Sessions$/i }).click();
        expect(await isBillingSessionActive(pg!, billingAfterLogin!.id)).toBe(true);

        // ---------------- Staff logout stops billing ----------------
        await logoutStaff(staffSession.page);
        await expect
          .poll(() => isBillingSessionActive(pg!, billingAfterLogin!.id), { timeout: 20_000 })
          .toBe(false);

        const billingAfterStaffLogout = await getActiveBillingSession(pg!, actors!.terminalId);
        expect(billingAfterStaffLogout).toBeNull();

        // ---------------- Owner logout never touches billing ----------------
        await ownerSession.page
          .getByRole('button', { name: /Sign out of Owner Portal/i })
          .click();
        await ownerSession.page.waitForURL(/\/(owner\/)?login/, { timeout: 20_000 });
        expect(await getActiveBillingSession(pg!, actors!.terminalId)).toBeNull();
      } finally {
        await staffSession.context.close();
      }
    } finally {
      await ownerSession.context.close();
    }
  });

  test('Owner logout leaves the active Staff billing session running; Staff logout then stops it', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);

    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    const baseURL = testInfo.project.use.baseURL;
    const billingBefore = await getActiveBillingSession(pg!, actors!.terminalId);
    expect(billingBefore, 'billing must be OFF before this test starts').toBeNull();

    const staffSession = await newPageFrom(browser, baseURL);
    try {
      // 1-3. Staff logs in, starts billing and the session is ACTIVE in the DB.
      await loginAsStaff(staffSession.page, staff!);
      await expect(staffSession.page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });

      const activeAfterStaffLogin = await getActiveBillingSession(pg!, actors!.terminalId);
      expect(activeAfterStaffLogin).not.toBeNull();
      expect(activeAfterStaffLogin!.terminalId).toBe(actors!.terminalId);
      expect(activeAfterStaffLogin!.staffMemberId).toBe(staff!.staffMemberId);
      expect(await isBillingSessionActive(pg!, activeAfterStaffLogin!.id)).toBe(true);
      const ownedSessionId = activeAfterStaffLogin!.id;

      // 4. Owner logs in through the normal Owner interface.
      const ownerSession = await newPageFrom(browser, baseURL);
      try {
        await loginAsOwner(ownerSession.page, owner!);

        // 5. Owner navigates, refreshes and monitors billing.
        for (const label of [
          /^Dashboard$/i,
          /^Billing Sessions$/i,
          /^Sales$/i,
          /^Reports & Z-Report$/i,
          /^Menu Management$/i,
          /^Staff Management$/i,
          /^Settings$/i,
        ]) {
          await expect(ownerSession.page.getByRole('button', { name: label })).toBeVisible();
        }

        await ownerSession.page.reload({ waitUntil: 'networkidle' });
        await expect(
          ownerSession.page.getByRole('button', { name: /^Dashboard$/i }).first()
        ).toBeVisible();
        await ownerSession.page.getByRole('button', { name: /^Billing Sessions$/i }).click();

        const activeAfterOwnerMonitoring = await getActiveBillingSession(
          pg!,
          actors!.terminalId
        );
        expect(activeAfterOwnerMonitoring?.id).toBe(ownedSessionId);
        expect(activeAfterOwnerMonitoring?.staffMemberId).toBe(staff!.staffMemberId);
        expect(await isBillingSessionActive(pg!, ownedSessionId)).toBe(true);

        // 6. Owner logs out while the Staff billing session remains ACTIVE.
        await ownerSession.page
          .getByRole('button', { name: /Sign out of Owner Portal/i })
          .click();
        await ownerSession.page.waitForURL(/\/(owner\/)?login/, { timeout: 20_000 });

        // 7. The same Staff billing session is still ACTIVE in the database.
        const activeAfterOwnerLogout = await getActiveBillingSession(pg!, actors!.terminalId);
        expect(activeAfterOwnerLogout).not.toBeNull();
        expect(activeAfterOwnerLogout!.id).toBe(ownedSessionId);
        expect(activeAfterOwnerLogout!.terminalId).toBe(actors!.terminalId);
        expect(activeAfterOwnerLogout!.staffMemberId).toBe(staff!.staffMemberId);
        expect(await isBillingSessionActive(pg!, ownedSessionId)).toBe(true);

        // 8-9. Staff logs out normally and the same session becomes STOPPED.
        await logoutStaff(staffSession.page);
        await expect
          .poll(() => isBillingSessionActive(pg!, ownedSessionId), { timeout: 20_000 })
          .toBe(false);

        const stopped = await pg!.query(
          'SELECT status, stopped_by_staff_member_id FROM billing_sessions WHERE id = $1',
          [ownedSessionId]
        );
        expect(stopped.rows).toHaveLength(1);
        expect(stopped.rows[0].status).toBe('STOPPED');
        expect(stopped.rows[0].stopped_by_staff_member_id).toBe(staff!.staffMemberId);
        expect(await getActiveBillingSession(pg!, actors!.terminalId)).toBeNull();
      } finally {
        await ownerSession.context.close();
      }
    } finally {
      await staffSession.context.close();
    }
  });
});
