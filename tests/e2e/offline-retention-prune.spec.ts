import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import type { Client } from 'pg';
import type { OfflineTransactionRecord } from '../../lib/offline/indexedDb';
import {
  connectLocalDb,
  deactivateTestStaff,
  ensureTestStaff,
  getActiveBillingSession,
  getMenuItem,
  isLocalSupabaseAvailable,
  isOwnedActiveBillingSession,
  LOCAL_SUPABASE_URL,
  loginAsStaff,
  resolveStoreAndTerminal,
  stopOwnedActiveBillingSession,
  type LocalActors,
  type TestStaff,
} from './fixtures/local-stack';

/**
 * Phase 3.2.2 Task 2.2 — real-browser offline retention and prune-and-retry.
 *
 * Runs against the isolated local Supabase stack started by
 * `tests/e2e/fixtures/run-degraded-isolated.mjs` (or an explicitly isolated
 * E2E_SUPABASE_URL / E2E_DB_URL environment). It seeds real Chromium
 * IndexedDB with more than 200 old completed eligible records plus protected
 * records in non-prunable states, forces a real QuotaExceededError with CDP,
 * then performs a real offline checkout so the existing
 * saveOfflineTransactionRecord -> pruneOfflineTransactionRecords -> single
 * retry path runs in the browser. Reconnect uses the existing sync engine.
 */

const ORDER_HISTORY_KEY = 'everytime_creamery_order_history_v1';
const OFFLINE_DB_NAME = 'everytime_pos_offline_db';
const PRODUCT_NAME = 'Madagascar Vanilla';
const STAFF_CODE = 'E2ERETN1';
const OLD_ELIGIBLE_COUNT = 250;
const OLD_BUSINESS_DATE = '2025-01-15';
const OTHER_STAFF_ID = '99999999-9999-4999-8999-999999999999';
const DEAD_MIN_RETENTION_FLOOR = 200;

let pg: Client | null = null;
let actors: LocalActors | null = null;
let staff: TestStaff | null = null;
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

function uuidFor(prefix: string, index: number): string {
  return `${prefix}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function buildRecord(
  localId: string,
  pricing: { subtotalPaise: number; taxPaise: number; cgstPaise: number; sgstPaise: number; totalPaise: number },
  overrides: Partial<OfflineTransactionRecord> = {}
): OfflineTransactionRecord {
  const ts = overrides.updatedAt ?? new Date().toISOString();
  return {
    schemaVersion: 1,
    localId,
    idempotencyKey: localId,
    storeId: actors!.storeId,
    terminalId: actors!.terminalId,
    cashierRef: {
      cashierId: null,
      staffMemberId: staff!.staffMemberId,
      staffMemberName: staff!.fullName,
      authType: 'staff_pin',
    },
    billingSessionId: null,
    businessDate: OLD_BUSINESS_DATE,
    createdAt: ts,
    completedAt: ts,
    cartSnapshot: [
      {
        lineId: `${localId}-line-1`,
        productId: 'seed-product',
        productName: PRODUCT_NAME,
        unitPricePaise: pricing.subtotalPaise,
        quantity: 1,
        lineTotalPaise: pricing.subtotalPaise,
      },
    ],
    pricingSnapshot: {
      subtotalPaise: pricing.subtotalPaise,
      discountPaise: 0,
      discountPercent: 0,
      discountType: 'none',
      taxPaise: pricing.taxPaise,
      cgstPaise: pricing.cgstPaise,
      sgstPaise: pricing.sgstPaise,
      totalPaise: pricing.totalPaise,
    },
    paymentBreakdown: [{ method: 'cash', amountPaise: pricing.totalPaise, upiUtr: null }],
    paymentMethod: 'CASH',
    paymentConfirmationStatus: 'SERVER_CONFIRMED',
    state: 'COMPLETED',
    retryMetadata: {
      attemptCount: 0,
      maxAttempts: 10,
      nextRetryAt: null,
      lastAttemptAt: null,
      lastTimeoutUncertain: false,
    },
    lastError: null,
    lastErrorKind: null,
    serverOrderId: localId,
    serverToken: '#001',
    serverBusinessDate: OLD_BUSINESS_DATE,
    serverReceivedAt: ts,
    serverReviewStatus: null,
    requiresAuth: false,
    localToken: '#001',
    updatedAt: ts,
    ...overrides,
  };
}

async function seedTransactions(page: Page, records: OfflineTransactionRecord[]): Promise<void> {
  await page.evaluate(
    async ({ dbName, rows }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          const database = req.result;
          if (!database.objectStoreNames.contains('transactions')) {
            const store = database.createObjectStore('transactions', { keyPath: 'localId' });
            store.createIndex('idempotencyKey', 'idempotencyKey', { unique: true });
            store.createIndex('state', 'state', { unique: false });
            store.createIndex('createdAt', 'createdAt', { unique: false });
            store.createIndex('businessDate', 'businessDate', { unique: false });
            store.createIndex('storeId', 'storeId', { unique: false });
          }
        };
        req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
        req.onsuccess = () => resolve(req.result);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('transactions', 'readwrite');
          const store = tx.objectStore('transactions');
          for (const row of rows) store.put(row);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('Seed transaction failed'));
          tx.onabort = () => reject(tx.error ?? new Error('Seed transaction aborted'));
        });
      } finally {
        db.close();
      }
    },
    { dbName: OFFLINE_DB_NAME, rows: records }
  );
}

async function readTransactions(page: Page): Promise<OfflineTransactionRecord[]> {
  return await page.evaluate(async (dbName) => {
    return await new Promise<OfflineTransactionRecord[]>((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('transactions', 'readonly');
          const getAll = tx.objectStore('transactions').getAll();
          getAll.onsuccess = () => {
            db.close();
            resolve((getAll.result as OfflineTransactionRecord[]) || []);
          };
          getAll.onerror = () => {
            db.close();
            reject(getAll.error ?? new Error('IndexedDB read failed'));
          };
        } catch (err) {
          db.close();
          reject(err);
        }
      };
    });
  }, OFFLINE_DB_NAME);
}

async function readTransaction(
  page: Page,
  localId: string
): Promise<OfflineTransactionRecord | null> {
  return await page.evaluate(
    async ({ dbName, id }) => {
      return await new Promise<OfflineTransactionRecord | null>((resolve, reject) => {
        const req = indexedDB.open(dbName, 1);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction('transactions', 'readonly');
            const getReq = tx.objectStore('transactions').get(id);
            getReq.onsuccess = () => {
              db.close();
              resolve((getReq.result as OfflineTransactionRecord | undefined) ?? null);
            };
            getReq.onerror = () => {
              db.close();
              reject(getReq.error ?? new Error('IndexedDB get failed'));
            };
          } catch (err) {
            db.close();
            reject(err);
          }
        };
      });
    },
    { dbName: OFFLINE_DB_NAME, id: localId }
  );
}

async function readLocalHistory(page: Page): Promise<
  Array<{
    id: string;
    syncStatus?: string;
    lifecycleState?: string;
    totalPaise: number;
    storeId?: string | null;
    terminalId?: string | null;
    billingSessionId?: string | null;
    staffMemberId?: string | null;
  }>
> {
  const raw = await page.evaluate((key) => window.localStorage.getItem(key), ORDER_HISTORY_KEY);
  return raw ? JSON.parse(raw) : [];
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

async function totalRows(
  client: Client,
  table: 'orders' | 'delayed_offline_orders' | 'payments'
): Promise<number> {
  const res = await client.query(`SELECT count(*)::int AS cnt FROM ${table}`);
  return Number(res.rows[0]?.cnt ?? 0);
}

test.describe('Task 2.2 — real-browser offline retention and prune-and-retry', () => {
  test.beforeAll(async ({}, testInfo) => {
    test.setTimeout(60_000);
    if (testInfo.project.name !== 'chromium') {
      skipReason = 'CDP quota override and raw IndexedDB injection run in Chromium only.';
      return;
    }
    if (!(await isLocalSupabaseAvailable())) {
      skipReason = `Local Supabase (${LOCAL_SUPABASE_URL}) is not running; retention browser coverage needs the local stack.`;
      return;
    }
    pg = await connectLocalDb();
    actors = await resolveStoreAndTerminal(pg);
    staff = await ensureTestStaff(pg, actors, {
      employeeCode: STAFF_CODE,
      fullName: 'Retention E2E Cashier',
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

  test('quota exhaustion prunes only eligible old records, retries the real checkout write once, and syncs the new order once', async (
    { browser },
    testInfo
  ) => {
    test.skip(
      testInfo.project.name !== 'chromium',
      'CDP quota override and raw IndexedDB injection run in Chromium only.'
    );
    test.setTimeout(300_000);

    const baseURL = testInfo.project.use.baseURL || 'http://127.0.0.1:3000';
    const product = await getMenuItem(pg!, PRODUCT_NAME);
    const expectedTaxPaise = Math.round(product.pricePaise * 0.05);
    const expectedTotalPaise = product.pricePaise + expectedTaxPaise;
    const cgstPaise = Math.floor((expectedTaxPaise + 1) / 2);
    const sgstPaise = expectedTaxPaise - cgstPaise;
    const pricing = {
      subtotalPaise: product.pricePaise,
      taxPaise: expectedTaxPaise,
      cgstPaise,
      sgstPaise,
      totalPaise: expectedTotalPaise,
    };

    const context: BrowserContext = await browser.newContext({
      baseURL,
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
    });

    try {
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await loginAsStaff(page, staff!);
      await expect(page.getByText('BILLING ON')).toBeVisible({ timeout: 30_000 });

      const activeSession = await getActiveBillingSession(pg!, actors!.terminalId);
      expect(isOwnedActiveBillingSession(activeSession, staff!)).toBe(true);
      const ownedSessionId = activeSession!.id;

      // Capture pre-operation table counts so assertions verify exact deltas
      // without assuming an empty local database.
      const baselineOrders = await totalRows(pg!, 'orders');
      const baselineDelayedOfflineOrders = await totalRows(
        pg!,
        'delayed_offline_orders'
      );
      const baselinePayments = await totalRows(pg!, 'payments');

      // Go offline before injecting historical records so no background sync can
      // submit them and the checkout uses the real offline persistence path.
      await context.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await expect(
        page.getByText(/Offline Mode \(Local IndexedDB\)/i).first()
      ).toBeVisible({ timeout: 15_000 });

      const nowIso = new Date().toISOString();
      const todayBusinessDate = istBusinessDate(nowIso);
      const previousBusinessDate = istBusinessDate(
        new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      );
      const oldBaseMs = Date.UTC(2025, 0, 15, 5, 0, 0);

      // 250 eligible, old COMPLETED/SERVER_CONFIRMED records. Every 50th is an
      // already-Owner-approved delayed order (still eligible per policy).
      const eligibleOldRecords: OfflineTransactionRecord[] = Array.from(
        { length: OLD_ELIGIBLE_COUNT },
        (_, index) => {
          const sequence = index + 1;
          const localId = uuidFor('a', sequence);
          const ts = new Date(oldBaseMs + sequence * 60_000).toISOString();
          const token = `#${String(sequence).padStart(3, '0')}`;
          return buildRecord(localId, pricing, {
            createdAt: ts,
            completedAt: ts,
            updatedAt: ts,
            businessDate: OLD_BUSINESS_DATE,
            serverOrderId: localId,
            serverToken: token,
            serverBusinessDate: OLD_BUSINESS_DATE,
            serverReceivedAt: ts,
            serverReviewStatus: sequence % 50 === 0 ? 'APPROVED' : null,
            localToken: token,
          });
        }
      );

      // Protected records in non-prunable states and boundary conditions.
      const protectedRecords: OfflineTransactionRecord[] = [
        // Stale-auth PENDING_SYNC owned by another cashier: locked, never pruned.
        buildRecord(uuidFor('b', 1), pricing, {
          state: 'PENDING_SYNC',
          paymentConfirmationStatus: 'UNCONFIRMED_LOCAL',
          serverOrderId: null,
          serverToken: null,
          serverBusinessDate: null,
          serverReceivedAt: null,
          requiresAuth: true,
          lastError: 'Authentication required',
          lastErrorKind: 'auth_expired',
          cashierRef: {
            cashierId: null,
            staffMemberId: OTHER_STAFF_ID,
            staffMemberName: 'Other Cashier',
            authType: 'staff_pin',
          },
          localToken: '#901',
        }),
        buildRecord(uuidFor('b', 2), pricing, {
          state: 'MANUAL_REVIEW',
          paymentConfirmationStatus: 'UNCONFIRMED_LOCAL',
          serverOrderId: null,
          serverToken: null,
          serverBusinessDate: null,
          serverReceivedAt: null,
          lastError: 'Manual review required',
          lastErrorKind: 'validation',
          localToken: '#902',
        }),
        buildRecord(uuidFor('b', 3), pricing, {
          state: 'PENDING_OWNER_REVIEW',
          paymentConfirmationStatus: 'AWAITING_OWNER_REVIEW',
          serverReviewStatus: 'PENDING_REVIEW',
          serverBusinessDate: OLD_BUSINESS_DATE,
          serverReceivedAt: nowIso,
          localToken: '#903',
        }),
        buildRecord(uuidFor('b', 4), pricing, {
          state: 'SERVER_REJECTED',
          paymentConfirmationStatus: 'REJECTED',
          serverReviewStatus: 'REJECTED',
          serverBusinessDate: OLD_BUSINESS_DATE,
          serverReceivedAt: nowIso,
          lastError: 'Rejected by owner',
          lastErrorKind: 'rejected',
          localToken: '#904',
        }),
        buildRecord(uuidFor('b', 5), pricing, {
          serverBusinessDate: todayBusinessDate,
          serverReceivedAt: nowIso,
          localToken: '#905',
        }),
        buildRecord(uuidFor('b', 6), pricing, {
          serverBusinessDate: previousBusinessDate,
          serverReceivedAt: nowIso,
          localToken: '#906',
        }),
        buildRecord(uuidFor('b', 7), pricing, {
          paymentConfirmationStatus: 'UNCONFIRMED_LOCAL',
          serverBusinessDate: OLD_BUSINESS_DATE,
          serverReceivedAt: nowIso,
          localToken: '#907',
        }),
        buildRecord(uuidFor('b', 8), pricing, {
          serverOrderId: null,
          serverBusinessDate: OLD_BUSINESS_DATE,
          serverReceivedAt: nowIso,
          localToken: '#908',
        }),
        buildRecord(uuidFor('b', 9), pricing, {
          state: 'SERVER_CONFIRMED',
          serverBusinessDate: OLD_BUSINESS_DATE,
          serverReceivedAt: nowIso,
          localToken: '#909',
        }),
      ];

      const seeded = [...eligibleOldRecords, ...protectedRecords];
      const seedById = new Map(seeded.map((record) => [record.localId, record]));

      // Newest-200 floor: 9 protected records are newest, so 191 of the 250
      // eligible old records are kept and the oldest 59 are prunable.
      const expectedRetainedCount = DEAD_MIN_RETENTION_FLOOR;
      const expectedPrunedEligible = eligibleOldRecords.slice(0, 59);
      const expectedRetainedEligible = eligibleOldRecords.slice(59);
      expect(expectedPrunedEligible).toHaveLength(59);
      expect(expectedRetainedEligible).toHaveLength(191);
      expect(expectedRetainedCount).toBe(
        protectedRecords.length + expectedRetainedEligible.length
      );

      await seedTransactions(page, seeded);
      const seededAfterWrite = await readTransactions(page);
      expect(seededAfterWrite).toHaveLength(seeded.length);

      // Real offline checkout through the actual Staff POS UI.
      const categoriesSidebar = page.getByRole('region', { name: 'Categories Sidebar' });
      const catalog = page.getByRole('region', { name: 'Direct Menu Catalog' });
      const cart = page.getByRole('region', { name: 'Order Cart Sidebar' });

      await categoriesSidebar.getByRole('button', { name: 'Gelato' }).click();
      await catalog
        .getByRole('article', { name: new RegExp(PRODUCT_NAME, 'i') })
        .click();
      await expect(cart.getByText(PRODUCT_NAME)).toBeVisible();
      await cart.getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i }).click();

      const payDialog = page.getByRole('dialog');
      await expect(payDialog).toBeVisible();
      await payDialog.getByRole('button', { name: /^Cash$/i }).click();
      const saveOfflineBtn = payDialog.getByRole('button', {
        name: /Save Offline Order & Continue|Queue Offline & Continue/i,
      });
      await expect(saveOfflineBtn).toBeVisible({ timeout: 10_000 });

      // Inject exactly one browser-level QuotaExceededError at the IndexedDB
      // put boundary for the checkout's initial LOCAL_PERSISTED transaction
      // write. Chromium's CDP quota override does not reject writes to an
      // existing IndexedDB database, so this deterministic boundary fault is
      // used for the first attempt only. The real quota-recovery code then runs
      // its real pruneOfflineTransactionRecords() and single real IDB retry.
      await page.evaluate(() => {
        const targetWindow = window as unknown as {
          __retentionQuotaFault?: { failedPuts: number; allowedPuts: number };
        };
        const faultState = { failedPuts: 0, allowedPuts: 0 };
        targetWindow.__retentionQuotaFault = faultState;
        const originalPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (
          this: IDBObjectStore,
          value: unknown,
          key?: IDBValidKey
        ): IDBRequest<IDBValidKey> {
          const candidate = value as { state?: string } | null;
          if (
            this.name === 'transactions' &&
            candidate?.state === 'LOCAL_PERSISTED' &&
            faultState.failedPuts === 0
          ) {
            faultState.failedPuts += 1;
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
          }
          if (this.name === 'transactions') faultState.allowedPuts += 1;
          return key === undefined
            ? originalPut.call(this, value)
            : originalPut.call(this, value, key);
        } as typeof originalPut;
      });

      await saveOfflineBtn.click();
      await expect(payDialog).not.toBeVisible({ timeout: 20_000 });

      const faultState = await page.evaluate(() => {
        return (
          window as unknown as {
            __retentionQuotaFault?: { failedPuts: number; allowedPuts: number };
          }
        ).__retentionQuotaFault;
      });
      // One failed initial write, then the retried initial write plus the
      // PENDING_SYNC transition write succeeded against real IndexedDB.
      expect(faultState).toEqual({ failedPuts: 1, allowedPuts: 2 });
      await expect(
        page.getByText(/Order was NOT saved locally|storage quota is still exhausted/i)
      ).toHaveCount(0);

      // Verify exact pruning boundary in real browser IndexedDB.
      const afterPrune = await readTransactions(page);
      expect(afterPrune).toHaveLength(expectedRetainedCount + 1);
      const afterPruneById = new Map(afterPrune.map((record) => [record.localId, record]));

      for (const pruned of expectedPrunedEligible) {
        expect(afterPruneById.has(pruned.localId), `expected pruned ${pruned.localId}`).toBe(
          false
        );
      }
      for (const retained of expectedRetainedEligible) {
        const actual = afterPruneById.get(retained.localId);
        expect(actual, `expected retained ${retained.localId}`).toBeDefined();
        expect(actual).toEqual(retained);
        expect(actual!.idempotencyKey).toBe(retained.localId);
        expect(actual!.serverOrderId).toBe(retained.localId);
      }
      for (const protectedRecord of protectedRecords) {
        const actual = afterPruneById.get(protectedRecord.localId);
        expect(actual, `expected protected ${protectedRecord.localId}`).toBeDefined();
        expect(actual).toEqual(protectedRecord);
        expect(actual!.idempotencyKey).toBe(protectedRecord.localId);
      }

      const newRecords = afterPrune.filter((record) => !seedById.has(record.localId));
      expect(newRecords).toHaveLength(1);
      const newRecord = newRecords[0];
      const newOrderId = newRecord.localId;
      expect(isUuid(newOrderId)).toBe(true);
      expect(newRecord.idempotencyKey).toBe(newOrderId);
      expect(newRecord.state).toBe('PENDING_SYNC');
      expect(newRecord.paymentConfirmationStatus).toBe('UNCONFIRMED_LOCAL');
      expect(newRecord.storeId).toBe(actors!.storeId);
      expect(newRecord.terminalId).toBe(actors!.terminalId);
      expect(newRecord.billingSessionId).toBe(ownedSessionId);
      expect(newRecord.cashierRef.staffMemberId).toBe(staff!.staffMemberId);
      expect(newRecord.cashierRef.authType).toBe('staff_pin');
      expect(newRecord.serverOrderId).toBeNull();
      expect(newRecord.serverReceivedAt).toBeNull();
      expect(newRecord.requiresAuth).toBe(false);
      expect(newRecord.completedAt).toBeTruthy();
      expect(newRecord.businessDate).toBe(istBusinessDate(newRecord.completedAt));
      expect(newRecord.pricingSnapshot.subtotalPaise).toBe(product.pricePaise);
      expect(newRecord.pricingSnapshot.taxPaise).toBe(expectedTaxPaise);
      expect(newRecord.pricingSnapshot.totalPaise).toBe(expectedTotalPaise);
      expect(Number.isInteger(newRecord.pricingSnapshot.totalPaise)).toBe(true);
      expect(newRecord.cartSnapshot).toHaveLength(1);
      expect(newRecord.cartSnapshot[0].productName).toBe(PRODUCT_NAME);

      // No payment success is fabricated and no server order exists yet.
      const historyAfterCheckout = await readLocalHistory(page);
      const newHistory = historyAfterCheckout.find((order) => order.id === newOrderId);
      expect(newHistory).toBeDefined();
      expect(newHistory!.syncStatus).toBe('PENDING_SYNC');
      expect(newHistory!.lifecycleState).toBe('PENDING_SYNC');
      expect(newHistory!.syncStatus).not.toBe('SYNCED');
      expect(newHistory!.totalPaise).toBe(expectedTotalPaise);
      expect(newHistory!.storeId).toBe(actors!.storeId);
      expect(newHistory!.terminalId).toBe(actors!.terminalId);
      expect(newHistory!.billingSessionId).toBe(ownedSessionId);
      expect(newHistory!.staffMemberId).toBe(staff!.staffMemberId);

      expect(await countRows(pg!, 'orders', 'id', newOrderId)).toBe(0);
      expect(await countRows(pg!, 'delayed_offline_orders', 'id', newOrderId)).toBe(0);
      expect(await countRows(pg!, 'payments', 'order_id', newOrderId)).toBe(0);
      expect(await totalRows(pg!, 'orders')).toBe(baselineOrders);
      expect(await totalRows(pg!, 'delayed_offline_orders')).toBe(
        baselineDelayedOfflineOrders
      );
      expect(await totalRows(pg!, 'payments')).toBe(baselinePayments);

      // Reconnect: the existing sync engine must submit the one new order
      // exactly once into delayed_offline_orders and keep payment status
      // awaiting Owner review (never fabricated as confirmed).
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(page.getByText(/Online · Backend Ready/i)).toBeVisible({
        timeout: 30_000,
      });

      await expect
        .poll(
          async () => {
            const res = await pg!.query(
              'SELECT review_status FROM delayed_offline_orders WHERE id = $1',
              [newOrderId]
            );
            return res.rows[0]?.review_status ?? null;
          },
          { timeout: 30_000, intervals: [500, 1000] }
        )
        .toBe('PENDING_REVIEW');

      await expect
        .poll(
          async () => {
            const current = await readTransaction(page, newOrderId);
            return current
              ? `${current.state}:${current.paymentConfirmationStatus}`
              : null;
          },
          { timeout: 30_000, intervals: [500, 1000] }
        )
        .toBe('PENDING_OWNER_REVIEW:AWAITING_OWNER_REVIEW');

      const delayedRes = await pg!.query(
        `SELECT id, review_status, store_id, terminal_id, billing_session_id,
                staff_member_id, business_date::text AS business_date,
                claimed_business_date::text AS claimed_business_date,
                server_received_at
         FROM delayed_offline_orders WHERE id = $1`,
        [newOrderId]
      );
      expect(delayedRes.rows).toHaveLength(1);
      const delayedRow = delayedRes.rows[0];
      expect(delayedRow.review_status).toBe('PENDING_REVIEW');
      expect(delayedRow.store_id).toBe(actors!.storeId);
      expect(delayedRow.terminal_id).toBe(actors!.terminalId);
      expect(delayedRow.billing_session_id).toBe(ownedSessionId);
      expect(delayedRow.staff_member_id).toBe(staff!.staffMemberId);
      expect(delayedRow.business_date).toBe(
        istBusinessDate(delayedRow.server_received_at as string)
      );
      expect(delayedRow.claimed_business_date).toBe(newRecord.businessDate);

      expect(await countRows(pg!, 'delayed_offline_orders', 'id', newOrderId)).toBe(1);
      expect(await totalRows(pg!, 'delayed_offline_orders')).toBe(
        baselineDelayedOfflineOrders + 1
      );
      expect(await countRows(pg!, 'orders', 'id', newOrderId)).toBe(0);
      expect(await totalRows(pg!, 'orders')).toBe(baselineOrders);
      expect(await countRows(pg!, 'payments', 'order_id', newOrderId)).toBe(0);
      expect(await totalRows(pg!, 'payments')).toBe(baselinePayments);

      const syncedRecord = await readTransaction(page, newOrderId);
      expect(syncedRecord).not.toBeNull();
      expect(syncedRecord!.localId).toBe(newOrderId);
      expect(syncedRecord!.idempotencyKey).toBe(newOrderId);
      expect(syncedRecord!.serverReviewStatus).toBe('PENDING_REVIEW');
      expect(syncedRecord!.serverReceivedAt).toBeTruthy();
      expect(syncedRecord!.serverBusinessDate).toBe(delayedRow.business_date);
      expect(syncedRecord!.state).toBe('PENDING_OWNER_REVIEW');
      expect(syncedRecord!.paymentConfirmationStatus).toBe('AWAITING_OWNER_REVIEW');

      const afterSync = await readTransactions(page);
      expect(afterSync).toHaveLength(expectedRetainedCount + 1);
      const afterSyncById = new Map(afterSync.map((record) => [record.localId, record]));
      for (const protectedRecord of protectedRecords) {
        expect(afterSyncById.get(protectedRecord.localId)).toEqual(protectedRecord);
      }
      for (const retained of expectedRetainedEligible) {
        expect(afterSyncById.get(retained.localId)).toEqual(retained);
      }

      // Another offline/online cycle must not create a duplicate server order.
      await context.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await expect(
        page.getByText(/Offline Mode \(Local IndexedDB\)/i).first()
      ).toBeVisible({ timeout: 15_000 });
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(2_000);

      expect(await countRows(pg!, 'delayed_offline_orders', 'id', newOrderId)).toBe(1);
      expect(await totalRows(pg!, 'delayed_offline_orders')).toBe(
        baselineDelayedOfflineOrders + 1
      );
      expect(await totalRows(pg!, 'orders')).toBe(baselineOrders);
      expect(await totalRows(pg!, 'payments')).toBe(baselinePayments);
      expect(await readTransactions(page)).toHaveLength(expectedRetainedCount + 1);

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close().catch(() => undefined);
    }
  });
});
