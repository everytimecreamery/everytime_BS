import { test, expect } from '@playwright/test';
import type { Client } from 'pg';
import {
  connectLocalDb,
  ensureTestOwner,
  formatPaise,
  isLocalSupabaseAvailable,
  loginAsOwner,
  resolveStoreAndTerminal,
  secureCookieTransportSkip,
  type LocalActors,
  type TestOwner,
} from './fixtures/local-stack';

/**
 * Phase 2 — Owner Sales & Business Reporting browser acceptance.
 *
 * Runs against the real production build and the local Supabase stack with real
 * finalized order rows. Expected figures are read from the local database, never
 * hardcoded. UI smoke and state checks are separated from database-backed report
 * figure checks by assertion intent inside each step.
 */

const OWNER_EMAIL = 'e2e-reports-owner@everytime.local';

interface DailyFixture {
  date: string;
  orderCount: number;
  gross: number;
  discount: number;
  taxable: number;
  cgst: number;
  sgst: number;
  tax: number;
  net: number;
  average: number;
  cash: number;
  upi: number;
  card: number;
  totalCollected: number;
  productName: string;
}

let pg: Client | null = null;
let actors: LocalActors | null = null;
let owner: TestOwner | null = null;
let skipReason = '';
let currentBusinessDate = '';
let thisWeekStart = '';
let thisWeekOrderCount = 0;
let thisWeekNet = 0;
let fixture: DailyFixture | null = null;
let secondaryFixtureDate: string | null = null;
let secondaryFixtureNet: number | null = null;

async function loadDailyFixture(businessDate: string): Promise<DailyFixture> {
  const orderRes = await pg!.query(
    `SELECT COUNT(*)::int AS order_count,
            COALESCE(SUM(subtotal_paise), 0)::bigint AS gross,
            COALESCE(SUM(discount_paise), 0)::bigint AS discount,
            COALESCE(SUM(cgst_paise), 0)::bigint AS cgst,
            COALESCE(SUM(sgst_paise), 0)::bigint AS sgst,
            COALESCE(SUM(tax_paise), 0)::bigint AS tax,
            COALESCE(SUM(total_paise), 0)::bigint AS net
     FROM orders
     WHERE store_id = $1 AND status = 'COMPLETED' AND business_date = $2`,
    [actors!.storeId, businessDate]
  );
  const payRes = await pg!.query(
    `SELECT COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'cash'), 0)::bigint AS cash,
            COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'upi'), 0)::bigint AS upi,
            COALESCE(SUM(p.amount_paise) FILTER (WHERE p.method = 'card'), 0)::bigint AS card,
            COALESCE(SUM(p.amount_paise), 0)::bigint AS total_collected
     FROM payments p
     JOIN orders o ON o.id = p.order_id
     WHERE o.store_id = $1 AND o.status = 'COMPLETED' AND o.business_date = $2`,
    [actors!.storeId, businessDate]
  );
  const productRes = await pg!.query(
    `SELECT oi.product_name
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE o.store_id = $1 AND o.status = 'COMPLETED' AND o.business_date = $2
     GROUP BY oi.product_name
     ORDER BY SUM(oi.total_price_paise) DESC, oi.product_name ASC
     LIMIT 1`,
    [actors!.storeId, businessDate]
  );

  const o = orderRes.rows[0];
  const p = payRes.rows[0];
  const orderCount = Number(o.order_count);
  const net = Number(o.net);
  return {
    date: businessDate,
    orderCount,
    gross: Number(o.gross),
    discount: Number(o.discount),
    taxable: Number(o.gross) - Number(o.discount),
    cgst: Number(o.cgst),
    sgst: Number(o.sgst),
    tax: Number(o.tax),
    net,
    average: orderCount > 0 ? Math.floor((2 * net + orderCount) / (2 * orderCount)) : 0,
    cash: Number(p.cash),
    upi: Number(p.upi),
    card: Number(p.card),
    totalCollected: Number(p.total_collected),
    productName: productRes.rows[0]?.product_name ?? '',
  };
}

async function openReports(page: import('@playwright/test').Page): Promise<void> {
  await page.getByRole('button', { name: /^Reports & Z-Report$/i }).click();
  await expect(page.getByText('Sales & Business Reports')).toBeVisible();
  await expect(page.getByRole('tablist', { name: 'Owner reporting sections' })).toBeVisible();
}

test.describe('Phase 2 Owner Sales & Business Reporting acceptance', () => {
  test.beforeAll(async () => {
    if (!(await isLocalSupabaseAvailable())) {
      skipReason =
        'Local Supabase (http://127.0.0.1:54321) is not running; reporting acceptance needs the local stack.';
      return;
    }

    pg = await connectLocalDb();
    actors = await resolveStoreAndTerminal(pg);
    owner = await ensureTestOwner(pg, actors, {
      email: OWNER_EMAIL,
      fullName: 'E2E Reports Owner',
    });

    const currentRes = await pg.query(
      `SELECT public.resolve_business_date($1::uuid, clock_timestamp())::text AS d`,
      [actors.storeId]
    );
    currentBusinessDate = currentRes.rows[0].d;
    const weekRes = await pg.query(
      `SELECT date_trunc('week', $1::date)::date::text AS monday`,
      [currentBusinessDate]
    );
    thisWeekStart = weekRes.rows[0].monday;

    const thisWeekRes = await pg.query(
      `SELECT COUNT(*)::int AS order_count,
              COALESCE(SUM(total_paise), 0)::bigint AS net
       FROM orders
       WHERE store_id = $1 AND status = 'COMPLETED'
         AND business_date BETWEEN $2::date AND ($2::date + 6)`,
      [actors.storeId, thisWeekStart]
    );
    thisWeekOrderCount = Number(thisWeekRes.rows[0]?.order_count ?? 0);
    thisWeekNet = Number(thisWeekRes.rows[0]?.net ?? 0);

    const fixtureDateRes = await pg.query(
      `SELECT business_date::text AS d
       FROM orders
       WHERE store_id = $1 AND status = 'COMPLETED'
         AND business_date NOT BETWEEN $2::date AND ($2::date + 6)
       GROUP BY business_date
       ORDER BY (SUM(total_paise) <> $3::bigint) DESC, business_date DESC
       LIMIT 1`,
      [actors.storeId, thisWeekStart, thisWeekNet]
    );
    if (fixtureDateRes.rows.length > 0) {
      fixture = await loadDailyFixture(fixtureDateRes.rows[0].d);
    }

    const otherDates = await pg.query(
      `SELECT business_date::text AS d, SUM(total_paise)::bigint AS net
       FROM orders
       WHERE store_id = $1 AND status = 'COMPLETED'
       GROUP BY business_date
       ORDER BY business_date DESC`,
      [actors.storeId]
    );
    if (fixture) {
      const other = otherDates.rows.find(
        (row) => row.d !== fixture!.date && Number(row.net) !== fixture!.net
      );
      if (other) {
        secondaryFixtureDate = other.d;
        secondaryFixtureNet = Number(other.net);
      }
    }
  });

  test.afterAll(async () => {
    if (pg) {
      await pg.end();
      pg = null;
    }
  });

  test.beforeEach(({}, testInfo) => {
    test.skip(Boolean(skipReason), skipReason);
    const projectSkip = secureCookieTransportSkip(testInfo);
    test.skip(Boolean(projectSkip), projectSkip ?? '');
    test.skip(!fixture, 'Local database has no finalized orders outside the current week for reporting checks.');
  });

  test('Owner navigates to Reports and all tabs plus Daily Closure/Z-Report render', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginAsOwner(page, owner!);
    await openReports(page);

    for (const label of [
      'Daily Sales',
      'Sales Trends',
      'Product Performance',
      'Category Performance',
      'Payment Summary',
      'GST Summary',
      'Daily Closure & Z-Report',
    ]) {
      await expect(page.getByRole('tab', { name: label })).toBeVisible();
    }

    await expect(page.getByRole('tab', { name: 'Daily Sales' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    // Initial business date is resolved by the server, not the browser clock.
    await expect(page.getByLabel('Business Date (IST):')).toHaveValue(currentBusinessDate);
    await expect(page.locator('#owner-report-panel')).toBeVisible();

    // Keyboard navigation between tabs.
    await page.getByRole('tab', { name: 'Daily Sales' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Sales Trends' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.getByRole('tab', { name: 'Sales Trends' })).toBeFocused();

    // Existing Daily Closure and Z-Report workflow remains reachable and read-only here.
    await page.getByRole('tab', { name: 'Daily Closure & Z-Report' }).click();
    const closure = page.getByLabel('Owner Daily Closure and Z-Report');
    await expect(closure).toBeVisible();
    await expect(
      closure.getByText('Reports, Z-Report & Authorized Daily Closure')
    ).toBeVisible();
    await expect(closure.getByText('Business Day Status')).toBeVisible({ timeout: 30_000 });
    await expect(closure.getByText(/Immutable Z-Reports \(/)).toBeVisible();
  });

  test('Daily Sales date selection updates figures using DB-authoritative INR values', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginAsOwner(page, owner!);
    await openReports(page);

    const panel = page.locator('#owner-report-panel');
    const dailyDate = page.getByLabel('Business Date (IST):');

    await dailyDate.fill(fixture!.date);
    await expect(panel.getByText(formatPaise(fixture!.net), { exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(panel.getByText('Total Finalized Sales')).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.gross), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.taxable), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.cgst), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.sgst), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.tax), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.average), { exact: true }).first()).toBeVisible();
    await expect(
      panel.getByText(String(fixture!.orderCount), { exact: true }).first()
    ).toBeVisible();

    // All currency metric values render with INR formatting.
    const metricValues = panel.locator('div.text-xl');
    const count = await metricValues.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i += 1) {
      const text = (await metricValues.nth(i).innerText()).trim();
      if (text.startsWith('₹')) {
        expect(text).toMatch(/^₹[\d,]+(\.\d{2})?$/);
      }
    }

    if (secondaryFixtureDate && secondaryFixtureNet !== null) {
      await dailyDate.fill(secondaryFixtureDate);
      await expect(
        panel.getByText(formatPaise(secondaryFixtureNet), { exact: true }).first()
      ).toBeVisible({ timeout: 30_000 });
      await expect(
        panel.getByText(formatPaise(fixture!.net), { exact: true })
      ).toHaveCount(0);
    }
  });

  test('Weekly/monthly trends reconcile, products/payments/GST summaries reconcile, and category is honestly unavailable', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginAsOwner(page, owner!);
    await openReports(page);

    const panel = page.locator('#owner-report-panel');
    await page.getByRole('tab', { name: 'Sales Trends' }).click();
    await expect(panel.getByText('Daily Finalized Net Sales Trend')).toBeVisible();

    await page.getByLabel('From:').fill(fixture!.date);
    await page.getByLabel('To:').fill(fixture!.date);
    await expect(
      panel.getByText('Weekly totals reconcile exactly with the period totals.')
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      panel.getByText('Product Performance', { exact: true })
    ).not.toBeVisible();

    await panel.getByRole('button', { name: 'Monthly', exact: true }).click();
    await expect(
      panel.getByText('Monthly totals reconcile exactly with the period totals.')
    ).toBeVisible();

    // Product Performance (same date range, no refetch expected).
    await page.getByRole('tab', { name: 'Product Performance' }).click();
    await expect(
      panel.getByText('Product discounted sales reconcile with finalized taxable sales', {
        exact: false,
      })
    ).toBeVisible({ timeout: 30_000 });
    if (fixture!.productName) {
      await expect(panel.getByText(fixture!.productName, { exact: true }).first()).toBeVisible();
    }

    // Payment Summary reconciles with finalized order totals and DB payment rows.
    await page.getByRole('tab', { name: 'Payment Summary' }).click();
    await expect(
      panel.getByText('Persisted payments reconcile with finalized order totals', {
        exact: false,
      })
    ).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByText(formatPaise(fixture!.cash), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.upi), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.card), { exact: true }).first()).toBeVisible();
    await expect(
      panel.getByText(formatPaise(fixture!.totalCollected), { exact: true }).first()
    ).toBeVisible();

    // GST Summary uses stored server-calculated tax fields.
    await page.getByRole('tab', { name: 'GST Summary' }).click();
    await expect(
      panel.getByText('GST totals reconcile with persisted order records', { exact: false })
    ).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByText(formatPaise(fixture!.taxable), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.cgst), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.sgst), { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(formatPaise(fixture!.tax), { exact: true }).first()).toBeVisible();
    await expect(
      panel.getByText(/not a statutory GST filing or compliance report/i)
    ).toBeVisible();

    // Category Performance is intentionally unavailable.
    await page.getByRole('tab', { name: 'Category Performance' }).click();
    await expect(
      panel.getByText('Category attribution is not available for historical sales')
    ).toBeVisible();
    await expect(
      panel.getByText(/Historical order items do not store the product category/i)
    ).toBeVisible();
  });

  test('Validation, empty data, loading, error and retry states behave correctly', async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await loginAsOwner(page, owner!);
    await openReports(page);

    const panel = page.locator('#owner-report-panel');

    // Empty data: a date with no finalized orders is honest and zero-valued.
    await page.getByLabel('Business Date (IST):').fill('2020-01-01');
    await expect(panel.getByText(/No finalized sales recorded for/i)).toBeVisible({
      timeout: 30_000,
    });

    // Loading state: delay the server action POST and observe the loading status.
    await page.route(/\/owner(\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      await route.continue();
    });
    await page.getByLabel('Business Date (IST):').fill('2020-01-02');
    await expect(panel.getByLabel('Loading sales report')).toBeVisible();
    await expect(panel.getByText(/No finalized sales recorded for/i)).toBeVisible({
      timeout: 30_000,
    });
    await page.unroute(/\/owner(\?.*)?$/);

    // Error state: abort the server action POST, then recover through Retry.
    await page.route(/\/owner(\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        await route.abort();
        return;
      }
      await route.continue();
    });
    await page.getByLabel('Business Date (IST):').fill('2020-01-03');
    const errorAlert = panel.getByRole('alert');
    await expect(errorAlert).toBeVisible({ timeout: 30_000 });
    await expect(errorAlert).toContainText(/Unable to load report/i);
    await expect(panel.getByRole('button', { name: 'Retry' })).toBeVisible();
    await page.unroute(/\/owner(\?.*)?$/);

    await panel.getByRole('button', { name: 'Retry' }).click();
    await expect(panel.getByText(/No finalized sales recorded for/i)).toBeVisible({
      timeout: 30_000,
    });
    await expect(panel.getByRole('alert')).toHaveCount(0);

    // Invalid range validation on a range tab.
    await page.getByRole('tab', { name: 'Sales Trends' }).click();
    await expect(panel.getByText('Daily Finalized Net Sales Trend')).toBeVisible({
      timeout: 30_000,
    });
    await page.getByLabel('From:').fill('2026-12-31');
    await page.getByLabel('To:').fill('2026-12-01');
    await expect(panel.getByRole('alert')).toContainText(
      'End date cannot be earlier than start date.'
    );
  });

  test('Rapid tab switching never shows a previous range report as the new selection', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginAsOwner(page, owner!);
    await openReports(page);

    const panel = page.locator('#owner-report-panel');
    await page.getByLabel('Business Date (IST):').fill(fixture!.date);
    await expect(
      panel.getByText(formatPaise(fixture!.net), { exact: true }).first()
    ).toBeVisible({ timeout: 30_000 });

    // Delay server action responses so the transition state is observable.
    await page.route(/\/owner(\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await route.continue();
    });

    // The daily fixture date is outside the current week. While loading
    // this_week, the previous daily figure must never be shown as the new
    // selection's result, and once loaded the panel must match the DB-backed
    // this_week totals (empty or populated).
    await page.getByRole('tab', { name: 'Sales Trends' }).click();
    await expect(panel.getByLabel('Loading sales report')).toBeVisible();
    await expect(
      panel.getByText(formatPaise(fixture!.net), { exact: true })
    ).toHaveCount(0);
    if (thisWeekOrderCount === 0) {
      await expect(
        panel.getByText('No finalized sales recorded in this date range.')
      ).toBeVisible({ timeout: 30_000 });
    } else {
      await expect(
        panel.getByText(formatPaise(thisWeekNet), { exact: true }).first()
      ).toBeVisible({ timeout: 30_000 });
      await expect(
        panel.getByText('Weekly totals reconcile exactly with the period totals.')
      ).toBeVisible();
      if (thisWeekNet !== fixture!.net) {
        await expect(
          panel.getByText(formatPaise(fixture!.net), { exact: true })
        ).toHaveCount(0);
      }
    }

    // Rapidly switch among tabs that share the loaded range.
    await page.getByRole('tab', { name: 'Product Performance' }).click();
    await page.getByRole('tab', { name: 'Payment Summary' }).click();
    await page.getByRole('tab', { name: 'GST Summary' }).click();
    await page.getByRole('tab', { name: 'Daily Sales' }).click();

    // Returning to Daily Sales reloads its own date range (same fixture date).
    await expect(
      panel.getByText(formatPaise(fixture!.net), { exact: true }).first()
    ).toBeVisible({ timeout: 30_000 });
    await page.unroute(/\/owner(\?.*)?$/);
  });

  test('Server business date is used even when the browser timezone differs from IST', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(120_000);
    const baseURL = testInfo.project.use.baseURL;
    // Kiritimati (UTC+14) can already be on the next calendar day while IST is not.
    const context = await browser.newContext({
      baseURL,
      timezoneId: 'Pacific/Kiritimati',
    });
    try {
      const page = await context.newPage();
      await loginAsOwner(page, owner!);
      await openReports(page);
      const dailyDate = page.getByLabel('Business Date (IST):');
      await expect(dailyDate).toHaveValue(currentBusinessDate);
      const panel = page.locator('#owner-report-panel');
      await expect(
        panel.getByText('Total Finalized Sales').first()
      ).toBeVisible({ timeout: 30_000 });
      // Re-selecting the server business date keeps the same reported date.
      await dailyDate.fill(currentBusinessDate);
      await expect(page.locator('#owner-report-panel')).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('Desktop and tablet-landscape layouts render without page overflow', async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    await loginAsOwner(page, owner!);
    await openReports(page);

    const panel = page.locator('#owner-report-panel');
    await page.getByLabel('Business Date (IST):').fill(fixture!.date);
    await expect(
      panel.getByText(formatPaise(fixture!.net), { exact: true }).first()
    ).toBeVisible({ timeout: 30_000 });

    await page.setViewportSize({ width: 1440, height: 900 });
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(desktopOverflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('owner-reports-desktop.png') });

    // iPad gen 7 landscape CSS viewport is 1180x820; no hardware is used.
    await page.setViewportSize({ width: 1180, height: 820 });
    const tabletOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(tabletOverflow).toBeLessThanOrEqual(1);
    await expect(page.getByRole('tab', { name: 'GST Summary' })).toBeVisible();
    await expect(page.getByLabel('Business Date (IST):')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('owner-reports-tablet.png') });
  });
});
