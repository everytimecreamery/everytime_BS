import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { Client } from 'pg';
import {
  connectLocalDb,
  deactivateTestStaff,
  ensureTestStaff,
  getActiveBillingSession,
  isBillingSessionActive,
  isLocalSupabaseAvailable,
  isOwnedActiveBillingSession,
  loginAsStaff,
  logoutStaff,
  resolveStoreAndTerminal,
  secureCookieTransportSkip,
  stopOwnedActiveBillingSession,
  type LocalActors,
  type TestStaff,
} from './fixtures/local-stack';
import {
  assertScreenshotTargetsAvailable,
  resolveScreenshotDir,
} from './fixtures/screenshot-paths';

/**
 * Visual capture of the Staff POS states.
 *
 * This is a screenshot tool, not a regression gate: it is skipped unless
 * `E2E_CAPTURE_SCREENSHOTS=1` is set. Images go to `test-results/screenshots`
 * (gitignored) or to a subdirectory inside it via `E2E_SCREENSHOT_DIR`. It
 * refuses to overwrite existing screenshot files. Authentication uses the
 * shared local fixture, and the test signs the cashier out afterwards so it
 * leaves no active billing session behind.
 */

const CAPTURE_ENABLED = process.env.E2E_CAPTURE_SCREENSHOTS === '1';
const ARTIFACT_DIR = resolveScreenshotDir(process.env.E2E_SCREENSHOT_DIR);

const SHOT_NAMES = [
  'pos-single-screen-layout',
  'sidebar-and-center-menu',
  'cart-with-item',
  'waffle-variant-dialog',
  'multiple-orders-processing',
  'payment-preview',
  'order-history',
] as const;

const STAFF_CODE = 'E2ESHOT1';

let pg: Client | null = null;
let actors: LocalActors | null = null;
let staff: TestStaff | null = null;
let skipReason = '';

test.describe('Staff POS visual capture', () => {
  test.beforeAll(async () => {
    if (!CAPTURE_ENABLED) return;
    if (!(await isLocalSupabaseAvailable())) {
      skipReason =
        'Local Supabase (http://127.0.0.1:54321) is not running; the authenticated POS capture needs the local stack.';
      return;
    }

    pg = await connectLocalDb();
    actors = await resolveStoreAndTerminal(pg);
    staff = await ensureTestStaff(pg, actors, {
      employeeCode: STAFF_CODE,
      fullName: 'E2E Screenshot Cashier',
    });
    assertScreenshotTargetsAvailable(ARTIFACT_DIR, SHOT_NAMES);
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  });

  test.afterEach(async ({}, testInfo) => {
    if (!pg || !staff) return;
    await stopOwnedActiveBillingSession(
      pg,
      staff,
      testInfo.project.use.baseURL
    );
  });

  test.afterAll(async ({}, testInfo) => {
    if (!pg) return;
    try {
      if (staff) {
        await stopOwnedActiveBillingSession(
          pg,
          staff,
          testInfo.project.use.baseURL
        );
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

  test('capture the table-landscape POS states', async ({ page }, testInfo) => {
    test.skip(!CAPTURE_ENABLED, 'Set E2E_CAPTURE_SCREENSHOTS=1 to capture POS screenshots.');
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');
    test.skip(Boolean(skipReason), skipReason);
    test.setTimeout(180_000);

    const shot = (name: (typeof SHOT_NAMES)[number]) =>
      page.screenshot({ path: path.join(ARTIFACT_DIR, `${name}.png`), fullPage: false });

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginAsStaff(page, staff!);
    await expect(page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });

    const session = await getActiveBillingSession(pg!, staff!.terminalId);
    expect(isOwnedActiveBillingSession(session, staff!)).toBe(true);
    const ownedSessionId = session!.id;

    await page.waitForLoadState('networkidle');

    // Single-screen three-panel layout
    await shot('pos-single-screen-layout');

    const categoriesSidebar = page.getByRole('region', { name: 'Categories Sidebar' });
    const menuCatalog = page.getByRole('region', { name: 'Direct Menu Catalog' });
    const cart = page.getByRole('region', { name: 'Order Cart Sidebar' });

    // Category sidebar and center catalog
    await categoriesSidebar.getByRole('button', { name: /^Gelato$/i }).click();
    await shot('sidebar-and-center-menu');

    // Cart with one gelato item (no size dialog for gelato)
    await menuCatalog.getByRole('article', { name: /Madagascar Vanilla/i }).click();
    await expect(cart.getByText(/Madagascar Vanilla/i)).toBeVisible();
    await shot('cart-with-item');

    // A second order in the Processing queue
    await page.getByRole('button', { name: /\+ New Order/i }).click();
    await categoriesSidebar.getByRole('button', { name: /^Waffle$/i }).click();
    await menuCatalog.getByRole('article', { name: /Nutella Bliss Waffle/i }).click();
    const waffleDialog = page.getByRole('dialog');
    await expect(waffleDialog).toBeVisible();
    await shot('waffle-variant-dialog');
    await waffleDialog.getByRole('button', { name: /Vanilla Scoop/i }).click();
    await expect(waffleDialog).not.toBeVisible();
    await shot('multiple-orders-processing');

    // Payment preview for the first order
    await page
      .getByRole('region', { name: 'Active Customer Orders Queue' })
      .getByRole('button')
      .first()
      .click();
    await cart.getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i }).click();
    const payDialog = page.getByRole('dialog');
    await expect(payDialog).toBeVisible();
    await payDialog.getByRole('button', { name: /^Cash$/i }).click();
    await shot('payment-preview');

    // Order history (read-only finalized orders, if any exist locally)
    await payDialog.getByRole('button', { name: /Close Payment Dialog/i }).click();
    await expect(payDialog).not.toBeVisible();
    await page.getByRole('button', { name: 'Order History' }).click();
    const history = page.getByRole('dialog', { name: 'Order History' });
    await expect(history).toBeVisible();
    await shot('order-history');
    await page.getByRole('button', { name: 'Close Order History' }).click();

    // Clean exit: the real logout stops the billing session this test started.
    await logoutStaff(page);
    await expect
      .poll(() => isBillingSessionActive(pg!, ownedSessionId), { timeout: 20_000 })
      .toBe(false);
  });
});
