import { test, expect } from '@playwright/test';
import type { Client } from 'pg';
import {
  connectLocalDb,
  deactivateTestStaff,
  ensureTestOwner,
  ensureTestStaff,
  getActiveBillingSession,
  isBillingSessionActive,
  isLocalSupabaseAvailable,
  isOwnedActiveBillingSession,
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
 * Owner Menu Management & Staff catalog E2E.
 *
 * Authentication comes from the shared local fixture (`./fixtures/local-stack`):
 * a dedicated Owner user and a dedicated Staff cashier are created in the local
 * Supabase stack, and both sign in through the real application forms. Nothing
 * here depends on hand-configured credentials.
 */

const OWNER_EMAIL = 'e2e-menu-owner@everytime.local';
const STAFF_CODE = 'E2EMENU1';

let pg: Client | null = null;
let actors: LocalActors | null = null;
let owner: TestOwner | null = null;
let staff: TestStaff | null = null;
let skipReason = '';

test.describe('Owner Menu Management & Staff Catalog Live E2E', () => {
  test.beforeAll(async () => {
    if (!(await isLocalSupabaseAvailable())) {
      skipReason =
        'Local Supabase (http://127.0.0.1:54321) is not running; the authenticated menu E2E needs the local stack.';
      return;
    }

    pg = await connectLocalDb();
    actors = await resolveStoreAndTerminal(pg);
    owner = await ensureTestOwner(pg, actors, {
      email: OWNER_EMAIL,
      fullName: 'E2E Menu Owner',
    });
    staff = await ensureTestStaff(pg, actors, {
      employeeCode: STAFF_CODE,
      fullName: 'E2E Menu Cashier',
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

  test('Owner can navigate to Menu Management and see catalog tables', async ({
    page,
  }, testInfo) => {
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    await loginAsOwner(page, owner!);

    // Owner sidebar -> Menu Management
    await page.getByRole('button', { name: /^Menu Management$/i }).click();

    await expect(page.getByText('Master Menu Management')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Menu Items \(\d+\)$/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Categories \(\d+\)$/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Add Menu Item/i })).toBeVisible();

    // Categories tab lists the seeded system identifiers.
    await page.getByRole('button', { name: /^Categories \(\d+\)$/i }).click();
    await expect(page.getByText('System Identifier')).toBeVisible();
    await expect(page.getByRole('cell', { name: 'gelato', exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'tubs', exact: true })).toBeVisible();
  });

  test('Staff POS loads the catalog, sells a gelato item directly, and records it in the cart', async ({
    page,
  }, testInfo) => {
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    await loginAsStaff(page, staff!);

    await expect(page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });
    const session = await getActiveBillingSession(pg!, staff!.terminalId);
    expect(isOwnedActiveBillingSession(session, staff!)).toBe(true);
    const ownedSessionId = session!.id;

    await expect(page.getByText('Everytime Creamery').first()).toBeVisible();

    // Switch to Gelato category
    await page
      .getByRole('region', { name: 'Categories Sidebar' })
      .getByRole('button', { name: /^Gelato$/i })
      .click();

    const catalog = page.getByRole('region', { name: 'Direct Menu Catalog' });
    const productCard = catalog.getByRole('article').first();
    await expect(productCard).toBeVisible();

    // Invariant: a gelato item is added directly, with no size dialog.
    await productCard.click();
    await expect(page.locator('#gelato-size-title')).toHaveCount(0);
    await expect(page.getByText('Choose your size')).toHaveCount(0);

    const cart = page.getByRole('region', { name: 'Order Cart Sidebar' });
    await expect(cart).toBeVisible();
    await expect(cart.getByText(/item|Total/i).first()).toBeVisible();

    // Real Staff logout stops the billing session this test started.
    await logoutStaff(page);
    await expect
      .poll(() => isBillingSessionActive(pg!, ownedSessionId), { timeout: 20_000 })
      .toBe(false);
  });
});
