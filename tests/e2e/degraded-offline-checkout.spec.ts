import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import type { Client } from 'pg';
import {
  connectLocalDb,
  deactivateTestStaff,
  ensureTestOwner,
  ensureTestStaff,
  getActiveBillingSession,
  getMenuItem,
  isLocalSupabaseAvailable,
  isOwnedActiveBillingSession,
  LOCAL_SUPABASE_URL,
  loginAsOwner,
  loginAsStaff,
  resolveStoreAndTerminal,
  stopOwnedActiveBillingSession,
  type LocalActors,
  type TestOwner,
  type TestStaff,
} from './fixtures/local-stack';

/**
 * Phase 3.2.2 — Task 2.1 / D-16 real-browser coverage.
 *
 * Verifies the explicit degraded localStorage-only checkout mode in a real
 * Chromium browser against a production build and local Supabase:
 * 1. IndexedDB unavailable (window.indexedDB is undefined in the document).
 * 2. Existing degraded checkout persists the order in localStorage only.
 * 3. Honest local-only warning is shown.
 * 4. Original order UUID and integer-paise financial details are preserved.
 * 5. Store, cashier, terminal, billing-session and IST business-date attribution
 *    are preserved.
 * 6. Reload keeps the warning and the unrecovered order.
 * 7. Failed recovery (real Chromium IndexedDB QuotaExceededError via CDP quota
 *    override) keeps localStorage data and reports failure.
 * 8. Later successful recovery preserves the original UUID and idempotency key.
 * 9. Sync goes through the existing delayed_offline_orders Owner-review UI.
 * 10. No duplicate orders and no false synchronization/payment claims.
 */

const ORDER_HISTORY_KEY = 'everytime_creamery_order_history_v1';
const IDB_MODE_KEY = '__e2e_idb_mode';
const OFFLINE_DB_NAME = 'everytime_pos_offline_db';
const PRODUCT_NAME = 'Madagascar Vanilla';
const STAFF_CODE = 'E2EDEGR1';
const OWNER_EMAIL = 'degraded-e2e-owner@everytime.local';
const DEGRADED_WARNING =
  'Order saved locally only (IndexedDB unavailable). Automatic synchronization is not confirmed until local storage recovery succeeds.';

interface StoredOrder {
  id: string;
  token: string;
  status: string;
  syncStatus?: string;
  lifecycleState?: string;
  subtotalPaise: number;
  taxPreviewPaise: number;
  totalPaise: number;
  storeId?: string | null;
  terminalId?: string | null;
  billingSessionId?: string | null;
  staffMemberId?: string | null;
  staffMemberName?: string | null;
  cashierAuthType?: string | null;
  businessDate?: string | null;
  completedAt?: string | null;
  paymentMethod?: string;
  items: Array<{
    productName: string;
    unitPricePaise: number;
    quantity: number;
  }>;
  originalPayment?: {
    totalPaise: number;
    method: string;
  };
}

interface IdbRecord {
  localId: string;
  idempotencyKey: string;
  state: string;
  paymentConfirmationStatus: string;
  storeId: string | null;
  terminalId: string | null;
  billingSessionId: string | null;
  businessDate: string;
  completedAt: string;
  cashierRef: {
    staffMemberId: string | null;
    authType: string | null;
  };
  pricingSnapshot: {
    subtotalPaise: number;
    taxPaise: number;
    totalPaise: number;
  };
}

let pg: Client | null = null;
let actors: LocalActors | null = null;
let staff: TestStaff | null = null;
let owner: TestOwner | null = null;
let skipReason = '';

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value
  );
}

function istBusinessDate(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

async function readLocalHistory(page: Page): Promise<StoredOrder[]> {
  const raw = await page.evaluate(
    (key) => window.localStorage.getItem(key),
    ORDER_HISTORY_KEY
  );
  return raw ? (JSON.parse(raw) as StoredOrder[]) : [];
}

async function setIdbMode(page: Page, mode: 'blocked' | 'available'): Promise<void> {
  await page.evaluate(
    ({ key, value }) => window.localStorage.setItem(key, value),
    { key: IDB_MODE_KEY, value: mode }
  );
}

async function readIdbTransactions(page: Page): Promise<IdbRecord[]> {
  return await page.evaluate(async (dbName) => {
    return await new Promise<IdbRecord[]>((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('transactions', 'readonly');
          const getAll = tx.objectStore('transactions').getAll();
          getAll.onsuccess = () => {
            db.close();
            resolve((getAll.result as IdbRecord[]) || []);
          };
          getAll.onerror = () => {
            db.close();
            reject(getAll.error ?? new Error('IndexedDB getAll failed'));
          };
        } catch (err) {
          db.close();
          reject(err);
        }
      };
    });
  }, OFFLINE_DB_NAME);
}

async function countRows(
  client: Client,
  table: 'orders' | 'delayed_offline_orders' | 'payments',
  idColumn: string,
  id: string
): Promise<number> {
  const res = await client.query(
    `SELECT count(*)::int AS cnt FROM ${table} WHERE ${idColumn} = $1`,
    [id]
  );
  return Number(res.rows[0]?.cnt ?? 0);
}

test.describe('Degraded localStorage-only offline checkout and recovery', () => {
  test.beforeAll(async () => {
    if (!(await isLocalSupabaseAvailable())) {
      skipReason = `Local Supabase (${LOCAL_SUPABASE_URL}) is not running; the degraded offline browser flow needs the local stack.`;
      return;
    }

    pg = await connectLocalDb();
    actors = await resolveStoreAndTerminal(pg);
    staff = await ensureTestStaff(pg, actors, {
      employeeCode: STAFF_CODE,
      fullName: 'Degraded E2E Cashier',
    });
    owner = await ensureTestOwner(pg, actors, {
      email: OWNER_EMAIL,
      fullName: 'Degraded E2E Owner',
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

  test('degraded checkout, retained warning across reload, real quota failure, recovery and Owner review', async (
    { browser },
    testInfo
  ) => {
    test.skip(
      testInfo.project.name !== 'chromium',
      'Degraded IndexedDB fault injection and CDP quota override run in Chromium only.'
    );
    test.setTimeout(300_000);

    const baseURL = testInfo.project.use.baseURL || 'http://127.0.0.1:3000';
    const origin = new URL(baseURL).origin;
    const product = await getMenuItem(pg!, PRODUCT_NAME);
    const expectedTaxPaise = Math.round(product.pricePaise * 0.05);
    const expectedTotalPaise = product.pricePaise + expectedTaxPaise;

    const context: BrowserContext = await browser.newContext({
      baseURL,
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
    });

    // By default IndexedDB is removed from the document. Once this spec sets
    // `__e2e_idb_mode=available`, later reloads get the native browser IDB.
    await context.addInitScript((modeKey: string) => {
      let mode = 'blocked';
      try {
        mode = window.localStorage.getItem(modeKey) || 'blocked';
      } catch {
        mode = 'blocked';
      }
      if (mode === 'blocked') {
        try {
          Object.defineProperty(window, 'indexedDB', {
            configurable: true,
            get: () => undefined,
          });
        } catch {
          // Ignore: test immediately asserts the capability below.
        }
      }
    }, IDB_MODE_KEY);

    // Keep the backend health probe unreachable while we inspect retained local
    // state, so the automatic online sync cannot move the order forward before
    // the recovery assertions.
    await context.route('**/api/pos/health', (route) => route.abort());

    let originalOrderId = '';
    let originalBusinessDate = '';

    try {
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      // 1. IndexedDB unavailable in a real browser document.
      await loginAsStaff(page, staff!);
      await expect(page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });
      expect(await page.evaluate(() => typeof indexedDB)).toBe('undefined');

      const activeSession = await getActiveBillingSession(pg!, actors!.terminalId);
      expect(isOwnedActiveBillingSession(activeSession, staff!)).toBe(true);
      const ownedSessionId = activeSession!.id;

      // 2-3. Degraded offline checkout.
      await context.setOffline(true);
      await page.evaluate(() => {
        window.dispatchEvent(new Event('offline'));
      });
      await expect(page.getByText(/Offline Mode \(Local IndexedDB\)/i).first()).toBeVisible({
        timeout: 15_000,
      });

      await page
        .getByRole('region', { name: 'Categories Sidebar' })
        .getByRole('button', { name: 'Gelato' })
        .click();
      const catalog = page.getByRole('region', { name: 'Direct Menu Catalog' });
      await catalog
        .getByRole('article', { name: new RegExp(PRODUCT_NAME, 'i') })
        .click();
      const cart = page.getByRole('region', { name: 'Order Cart Sidebar' });
      await expect(cart.getByText(PRODUCT_NAME)).toBeVisible();

      await cart.getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i }).click();
      const payDialog = page.getByRole('dialog');
      await expect(payDialog).toBeVisible();
      await payDialog.getByRole('button', { name: /^Cash$/i }).click();
      await payDialog.getByRole('button', { name: /Save Offline Order & Continue/i }).click();
      await expect(payDialog).not.toBeVisible({ timeout: 15_000 });

      // Honest local-only warning.
      const warningAlert = page
        .getByRole('alert')
        .filter({ hasText: /Order saved locally only \(IndexedDB unavailable\)/i });
      await expect(warningAlert).toBeVisible({ timeout: 15_000 });
      await expect(warningAlert).toContainText(DEGRADED_WARNING);
      await expect(
        page.getByText(/Offline Mode \(Degraded Local Storage\)/i).first()
      ).toBeVisible();

      // 4-5. localStorage order preserves UUID, integer paise and attribution.
      const historyAfterCheckout = await readLocalHistory(page);
      expect(historyAfterCheckout).toHaveLength(1);
      const storedOrder = historyAfterCheckout[0];
      originalOrderId = storedOrder.id;
      expect(isUuid(storedOrder.id)).toBe(true);
      expect(storedOrder.status).toBe('COMPLETED');
      expect(storedOrder.syncStatus).toBe('PENDING_SYNC');
      expect(storedOrder.syncStatus).not.toBe('SYNCED');
      expect(storedOrder.lifecycleState).toBe('PENDING_SYNC');
      expect(storedOrder.subtotalPaise).toBe(product.pricePaise);
      expect(storedOrder.taxPreviewPaise).toBe(expectedTaxPaise);
      expect(storedOrder.totalPaise).toBe(expectedTotalPaise);
      expect(Number.isInteger(storedOrder.totalPaise)).toBe(true);
      expect(storedOrder.items).toHaveLength(1);
      expect(storedOrder.items[0].productName).toBe(PRODUCT_NAME);
      expect(storedOrder.items[0].quantity).toBe(1);
      expect(storedOrder.items[0].unitPricePaise).toBe(product.pricePaise);
      expect(Number.isInteger(storedOrder.items[0].unitPricePaise)).toBe(true);
      expect(storedOrder.originalPayment?.totalPaise).toBe(expectedTotalPaise);
      expect(storedOrder.paymentMethod).toBe('CASH');

      expect(storedOrder.storeId).toBe(actors!.storeId);
      expect(storedOrder.terminalId).toBe(actors!.terminalId);
      expect(storedOrder.billingSessionId).toBe(ownedSessionId);
      expect(storedOrder.staffMemberId).toBe(staff!.staffMemberId);
      expect(storedOrder.staffMemberName).toBe(staff!.fullName);
      expect(storedOrder.cashierAuthType).toBe('staff_pin');
      expect(storedOrder.completedAt).toBeTruthy();
      originalBusinessDate = istBusinessDate(storedOrder.completedAt!);
      expect(storedOrder.businessDate).toBe(originalBusinessDate);

      // No finalized order, delayed order or payment exists yet.
      expect(await countRows(pg!, 'orders', 'id', originalOrderId)).toBe(0);
      expect(
        await countRows(pg!, 'delayed_offline_orders', 'id', originalOrderId)
      ).toBe(0);
      expect(await countRows(pg!, 'payments', 'order_id', originalOrderId)).toBe(0);

      // 6. Reload: warning and unrecovered order remain; IndexedDB still absent.
      await context.setOffline(false);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(
        page.getByRole('alert').filter({ hasText: /Order saved locally only/i })
      ).toBeVisible({ timeout: 30_000 });
      expect(await page.evaluate(() => typeof indexedDB)).toBe('undefined');
      const historyAfterReload = await readLocalHistory(page);
      expect(historyAfterReload).toHaveLength(1);
      expect(historyAfterReload[0].id).toBe(originalOrderId);
      expect(historyAfterReload[0].totalPaise).toBe(expectedTotalPaise);
      expect(historyAfterReload[0].syncStatus).toBe('PENDING_SYNC');
      await expect(page.getByText('1 Pending Sync')).toBeVisible();

      await page.getByRole('button', { name: 'Order History' }).click();
      const historyDialog = page.getByRole('dialog', { name: 'Order History' });
      await expect(historyDialog).toBeVisible();
      const pendingRow = historyDialog.locator(`[data-order-id="${originalOrderId}"]`);
      await expect(pendingRow).toHaveCount(1);
      await expect(pendingRow.getByText(/Pending Sync/i)).toBeVisible();
      await expect(pendingRow.getByText(/^Database$/)).toHaveCount(0);
      await page.getByRole('button', { name: 'Close Order History' }).click();
      await expect(historyDialog).not.toBeVisible();

      // 7. Failed recovery under real Chromium IndexedDB quota exhaustion.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Storage.overrideQuotaForOrigin', {
        origin,
        quotaSize: 1024,
      });
      await setIdbMode(page, 'available');
      await page.reload({ waitUntil: 'domcontentloaded' });

      await expect(
        page.getByRole('alert').filter({ hasText: /Failed to recover 1 locally saved order/i })
      ).toBeVisible({ timeout: 30_000 });
      expect(await page.evaluate(() => typeof indexedDB)).toBe('object');

      const localStorageAfterFailedRecovery = await readLocalHistory(page);
      expect(localStorageAfterFailedRecovery).toHaveLength(1);
      expect(localStorageAfterFailedRecovery[0].id).toBe(originalOrderId);
      expect(localStorageAfterFailedRecovery[0].totalPaise).toBe(expectedTotalPaise);
      expect(localStorageAfterFailedRecovery[0].syncStatus).toBe('PENDING_SYNC');
      const idbAfterFailedRecovery = await readIdbTransactions(page);
      expect(idbAfterFailedRecovery).toHaveLength(0);
      expect(await countRows(pg!, 'orders', 'id', originalOrderId)).toBe(0);
      expect(
        await countRows(pg!, 'delayed_offline_orders', 'id', originalOrderId)
      ).toBe(0);
      await expect(page.getByText('Outbox Clear')).toHaveCount(0);

      // 8. Later successful recovery with original UUID + idempotency key.
      await cdp.send('Storage.overrideQuotaForOrigin', { origin });
      await context.unroute('**/api/pos/health');
      await page.reload({ waitUntil: 'domcontentloaded' });

      await expect
        .poll(
          async () => {
            const records = await readIdbTransactions(page);
            return records.some((r) => r.localId === originalOrderId);
          },
          { timeout: 30_000 }
        )
        .toBe(true);

      const recoveredRecords = await readIdbTransactions(page);
      expect(recoveredRecords).toHaveLength(1);
      const recovered = recoveredRecords[0];
      expect(recovered.localId).toBe(originalOrderId);
      expect(recovered.idempotencyKey).toBe(originalOrderId);
      expect(isUuid(recovered.idempotencyKey)).toBe(true);
      expect(recovered.storeId).toBe(actors!.storeId);
      expect(recovered.terminalId).toBe(actors!.terminalId);
      expect(recovered.billingSessionId).toBe(ownedSessionId);
      expect(recovered.cashierRef.staffMemberId).toBe(staff!.staffMemberId);
      expect(recovered.cashierRef.authType).toBe('staff_pin');
      expect(recovered.businessDate).toBe(originalBusinessDate);
      expect(recovered.completedAt).toBe(storedOrder.completedAt);
      expect(recovered.pricingSnapshot.subtotalPaise).toBe(product.pricePaise);
      expect(recovered.pricingSnapshot.taxPaise).toBe(expectedTaxPaise);
      expect(recovered.pricingSnapshot.totalPaise).toBe(expectedTotalPaise);
      expect(['PENDING_SYNC', 'SYNCING', 'PENDING_OWNER_REVIEW']).toContain(
        recovered.state
      );
      expect(['UNCONFIRMED_LOCAL', 'AWAITING_OWNER_REVIEW']).toContain(
        recovered.paymentConfirmationStatus
      );

      // 9. Existing delayed-offline Owner review workflow.
      await expect
        .poll(
          async () => {
            const res = await pg!.query(
              'SELECT review_status FROM delayed_offline_orders WHERE id = $1',
              [originalOrderId]
            );
            return res.rows[0]?.review_status ?? null;
          },
          { timeout: 30_000, intervals: [500, 1000] }
        )
        .toBe('PENDING_REVIEW');

      const delayedRes = await pg!.query(
        `SELECT id, review_status, store_id, terminal_id, billing_session_id,
                staff_member_id, subtotal_paise, tax_paise, total_paise,
                business_date::text AS business_date,
                server_received_date::text AS server_received_date,
                claimed_business_date::text AS claimed_business_date,
                server_received_at, client_completed_at
         FROM delayed_offline_orders WHERE id = $1`,
        [originalOrderId]
      );
      expect(delayedRes.rows).toHaveLength(1);
      const delayed = delayedRes.rows[0];
      expect(delayed.store_id).toBe(actors!.storeId);
      expect(delayed.terminal_id).toBe(actors!.terminalId);
      expect(delayed.billing_session_id).toBe(ownedSessionId);
      expect(delayed.staff_member_id).toBe(staff!.staffMemberId);
      expect(Number(delayed.subtotal_paise)).toBe(product.pricePaise);
      expect(Number(delayed.tax_paise)).toBe(expectedTaxPaise);
      expect(Number(delayed.total_paise)).toBe(expectedTotalPaise);
      // delayed_offline_orders stores the authoritative server-received IST
      // business date. The order's original completion date is preserved in the
      // validated claimed business date (Asia/Kolkata).
      expect(delayed.business_date).toBe(delayed.server_received_date);
      expect(delayed.business_date).toBe(
        istBusinessDate(delayed.server_received_at as string)
      );
      expect(delayed.claimed_business_date).toBe(originalBusinessDate);
      expect(istBusinessDate(delayed.client_completed_at as string)).toBe(
        originalBusinessDate
      );
      expect(delayed.client_completed_at).toBeTruthy();

      // Not finalized before Owner approval and no false SYNCED claim.
      expect(await countRows(pg!, 'orders', 'id', originalOrderId)).toBe(0);
      expect(await countRows(pg!, 'payments', 'order_id', originalOrderId)).toBe(0);
      const historyAfterSync = await readLocalHistory(page);
      expect(historyAfterSync).toHaveLength(1);
      expect(historyAfterSync[0].syncStatus).not.toBe('SYNCED');

      // Owner review UI approval in a separate browser context.
      const ownerContext = await browser.newContext({
        baseURL,
        viewport: { width: 1280, height: 800 },
        serviceWorkers: 'block',
      });
      try {
        const ownerPage = await ownerContext.newPage();
        await loginAsOwner(ownerPage, owner!);
        await ownerPage.getByRole('button', { name: /Billing Sessions/i }).click();
        const approveButton = ownerPage.getByRole('button', {
          name: `Approve delayed order ${originalOrderId}`,
        });
        await expect(approveButton).toBeVisible({ timeout: 20_000 });
        // Preserve the original order completion business date (Asia/Kolkata)
        // instead of the default server-received date.
        const claimedDateChoice = ownerPage
          .locator(
            `fieldset[aria-label="Approval business date choice for ${originalOrderId}"]`
          )
          .getByRole('radio', { name: /Validated Claimed Date/i });
        await expect(claimedDateChoice).toBeEnabled({ timeout: 10_000 });
        await claimedDateChoice.check();
        await expect(claimedDateChoice).toBeChecked();
        await approveButton.click();

        await expect
          .poll(
            async () => {
              const res = await pg!.query(
                'SELECT review_status FROM delayed_offline_orders WHERE id = $1',
                [originalOrderId]
              );
              return res.rows[0]?.review_status ?? null;
            },
            { timeout: 20_000 }
          )
          .toBe('APPROVED');
      } finally {
        await ownerContext.close();
      }

      // 10. Finalized order preserves identity/attribution/financials; no duplicates.
      const finalizedRes = await pg!.query(
        `SELECT id, status, store_id, terminal_id, billing_session_id,
                staff_member_id, subtotal_paise, tax_paise, total_paise,
                business_date::text AS business_date, client_completed_at
         FROM orders WHERE id = $1`,
        [originalOrderId]
      );
      expect(finalizedRes.rows).toHaveLength(1);
      const finalized = finalizedRes.rows[0];
      expect(finalized.status).toBe('COMPLETED');
      expect(finalized.store_id).toBe(actors!.storeId);
      expect(finalized.terminal_id).toBe(actors!.terminalId);
      expect(finalized.billing_session_id).toBe(ownedSessionId);
      expect(finalized.staff_member_id).toBe(staff!.staffMemberId);
      expect(Number(finalized.subtotal_paise)).toBe(product.pricePaise);
      expect(Number(finalized.tax_paise)).toBe(expectedTaxPaise);
      expect(Number(finalized.total_paise)).toBe(expectedTotalPaise);
      expect(finalized.business_date).toBe(originalBusinessDate);
      expect(finalized.business_date).toBe(
        istBusinessDate(finalized.client_completed_at as string)
      );
      expect(finalized.client_completed_at).toBeTruthy();

      const paymentRes = await pg!.query(
        'SELECT method, amount_paise FROM payments WHERE order_id = $1',
        [originalOrderId]
      );
      expect(paymentRes.rows).toHaveLength(1);
      expect(paymentRes.rows[0].method).toBe('cash');
      expect(Number(paymentRes.rows[0].amount_paise)).toBe(expectedTotalPaise);

      expect(
        await countRows(pg!, 'delayed_offline_orders', 'id', originalOrderId)
      ).toBe(1);
      expect(await countRows(pg!, 'orders', 'id', originalOrderId)).toBe(1);
      expect(await countRows(pg!, 'payments', 'order_id', originalOrderId)).toBe(1);
      expect(await readIdbTransactions(page)).toHaveLength(1);

      // Staff billing remains ACTIVE through Owner login/approval.
      const billingAfterOwner = await getActiveBillingSession(pg!, actors!.terminalId);
      expect(billingAfterOwner?.id).toBe(ownedSessionId);

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close().catch(() => undefined);
    }
  });
});
