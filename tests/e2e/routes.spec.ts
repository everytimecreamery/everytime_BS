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
 * Route guard and portal layout availability.
 *
 * The authenticated layout checks use the shared local fixture instead of the
 * old `PLAYWRIGHT_TEST_STAFF_EMAIL` / `PLAYWRIGHT_TEST_STAFF_PASSWORD` opt-in,
 * so they always run against the local stack. The full ordering journey lives
 * in `owner-staff-acceptance.spec.ts`.
 */

const OWNER_EMAIL = 'e2e-routes-owner@everytime.local';
const STAFF_CODE = 'E2EROUTE1';

let pg: Client | null = null;
let actors: LocalActors | null = null;
let owner: TestOwner | null = null;
let staff: TestStaff | null = null;
let skipReason = '';

test.describe('Portal Navigation & Layout Availability', () => {
  test.beforeAll(async () => {
    if (!(await isLocalSupabaseAvailable())) {
      skipReason =
        'Local Supabase (http://127.0.0.1:54321) is not running; the authenticated layout checks need the local stack.';
      return;
    }

    pg = await connectLocalDb();
    actors = await resolveStoreAndTerminal(pg);
    owner = await ensureTestOwner(pg, actors, {
      email: OWNER_EMAIL,
      fullName: 'E2E Routes Owner',
    });
    staff = await ensureTestStaff(pg, actors, {
      employeeCode: STAFF_CODE,
      fullName: 'E2E Routes Cashier',
    });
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

  test('landing page loads and presents portal options', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/Everytime Creamery/);
    await expect(page.locator('h1')).toContainText('Everytime Creamery');

    await expect(page.getByRole('link', { name: /Launch Staff Portal/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /Enter Owner Portal/i })).toBeVisible();
  });

  test('unauthenticated requests to /staff and /owner redirect to login', async ({ page }) => {
    await page.goto('/staff');
    await expect(page).toHaveURL(/\/owner\/login\?redirect=%2Fstaff/);

    await page.goto('/owner');
    await expect(page).toHaveURL(/\/owner\/login$/);
  });

  test('staff portal renders the single-screen three-panel layout without Dine-in/Parcel', async ({
    page,
  }, testInfo) => {
    test.skip(Boolean(skipReason), skipReason);
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    await loginAsStaff(page, staff!);
    await expect(page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });
    const session = await getActiveBillingSession(pg!, staff!.terminalId);
    expect(isOwnedActiveBillingSession(session, staff!)).toBe(true);
    const ownedSessionId = session!.id;

    await expect(page.getByText('Staff Counter Terminal')).toBeVisible();
    await expect(page.getByRole('button', { name: /\+ New Order/i })).toBeVisible();

    await expect(page.getByRole('region', { name: 'Categories Sidebar' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Direct Menu Catalog' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Order Cart Sidebar' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Active Customer Orders Queue' })).toBeVisible();

    // Dine-in / Parcel is completely absent per Requirement 2
    await expect(page.getByRole('button', { name: /Dine-in/i })).not.toBeVisible();
    await expect(page.getByRole('button', { name: /Parcel/i })).not.toBeVisible();

    await logoutStaff(page);
    await expect
      .poll(() => isBillingSessionActive(pg!, ownedSessionId), { timeout: 20_000 })
      .toBe(false);
  });

  test('owner portal renders the sidebar and management sections', async ({ page }, testInfo) => {
    test.skip(Boolean(skipReason), skipReason);
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');

    await loginAsOwner(page, owner!);

    for (const label of [
      /^Dashboard$/i,
      /^Billing Sessions$/i,
      /^Sales$/i,
      /^Reports & Z-Report$/i,
      /^Menu Management$/i,
      /^Staff Management$/i,
      /^Settings$/i,
    ]) {
      await expect(page.getByRole('button', { name: label })).toBeVisible();
    }

    await page.getByRole('button', { name: /^Menu Management$/i }).click();
    await expect(page.getByText('Master Menu Management')).toBeVisible();
  });
});
