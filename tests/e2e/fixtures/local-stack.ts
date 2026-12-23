/**
 * Shared local E2E authentication and database fixtures.
 *
 * Everything here talks to the local development stack only:
 * - Supabase Auth / REST on http://127.0.0.1:54321
 * - Postgres on 127.0.0.1:54322
 *
 * No production system is referenced, and no `.env.local` value is read. The
 * service-role key below is the well-known local Supabase CLI demo key.
 *
 * Isolation rules (see tests/e2e/README.md):
 * - Every spec gets its own Staff employee code and its own Owner user.
 * - The app always binds Staff billing to the deterministic primary terminal
 *   (`created_at ASC, id ASC`), so a test owns a billing session only when the
 *   ACTIVE session's `staff_member_id` is its own Staff row.
 * - Cleanup deactivates only the rows this spec created / reactivated.
 * - Cleanup stops only an ACTIVE session that is proven to belong to this
 *   spec's Staff row, and does so through the real app login/logout workflow.
 *   It never stops another Staff account's session and never mutates billing
 *   rows directly.
 */

import { chromium, type Browser, type Page } from '@playwright/test';
import { Client } from 'pg';
import { hashPin } from '../../../lib/auth/pin';

// Defaults point at the shared local stack. An isolated local Supabase instance
// (for example one started on shifted ports for a single spec) can be selected
// with explicit E2E_* environment variables.
export const LOCAL_SUPABASE_URL =
  process.env.E2E_SUPABASE_URL?.trim() || 'http://127.0.0.1:54321';
export const LOCAL_DB_URL =
  process.env.E2E_DB_URL?.trim() || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
export const LOCAL_SERVICE_ROLE_KEY =
  process.env.E2E_SUPABASE_SERVICE_ROLE_KEY?.trim() ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

export const DEFAULT_TEST_PIN = '2468';
export const DEFAULT_OWNER_PASSWORD = 'OwnerE2E!2026';
export const DEFAULT_BASE_URL = 'http://127.0.0.1:3000';

/**
 * Staff and Owner session cookies are `Secure` in a production build. WebKit
 * stores them but never sends them over plain http://localhost, so any spec that
 * signs in must be skipped in the tablet project unless that project runs over
 * local HTTPS.
 *
 * Returns a skip reason, or null when the project can authenticate normally.
 */
export function secureCookieTransportSkip(testInfo: {
  project: { name: string; use: { baseURL?: string } };
}): string | null {
  const baseURL = testInfo.project.use.baseURL || '';
  if (testInfo.project.name !== 'tablet' || baseURL.startsWith('https://')) return null;
  return (
    'Skipped in the tablet (WebKit) project on plain HTTP: the production session cookie is ' +
    'Secure, and WebKit does not send Secure cookies over http://localhost. Run with ' +
    'E2E_TABLET_BASE_URL=https://127.0.0.1:3443 (bundled HTTPS proxy) to enable WebKit sign-in.'
  );
}

export async function isLocalSupabaseAvailable(): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`${LOCAL_SUPABASE_URL}/rest/v1/`, {
        headers: { apikey: LOCAL_SERVICE_ROLE_KEY },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.status < 500) return true;
    } catch {
      // Retry a transient connection or timeout error.
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

export async function connectLocalDb(): Promise<Client> {
  const client = new Client({ connectionString: LOCAL_DB_URL });
  await client.connect();
  return client;
}

export interface LocalActors {
  storeId: string;
  terminalId: string;
}

/**
 * Resolve the store and its deterministic primary terminal exactly the way the
 * application does (oldest terminal: `created_at ASC, id ASC`).
 */
export async function resolveStoreAndTerminal(pg: Client): Promise<LocalActors> {
  const storeRes = await pg.query('SELECT id FROM stores ORDER BY created_at ASC LIMIT 1');
  if (storeRes.rows.length === 0) {
    throw new Error('Local database has no store seeded.');
  }
  const storeId: string = storeRes.rows[0].id;

  const termRes = await pg.query(
    'SELECT id FROM terminals WHERE store_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1',
    [storeId]
  );
  if (termRes.rows.length === 0) {
    throw new Error('Local database has no terminal seeded for the store.');
  }

  return { storeId, terminalId: termRes.rows[0].id };
}

export interface TestStaff {
  staffMemberId: string;
  employeeCode: string;
  pin: string;
  fullName: string;
  storeId: string;
  terminalId: string;
}

/**
 * Create or reactivate one Staff row for this spec. Never touches another
 * spec's cashier code.
 */
export async function ensureTestStaff(
  pg: Client,
  actors: LocalActors,
  options: { employeeCode: string; fullName: string; pin?: string }
): Promise<TestStaff> {
  const pin = options.pin ?? DEFAULT_TEST_PIN;
  const pinHash = hashPin(pin);

  const existing = await pg.query(
    'SELECT id FROM staff_members WHERE store_id = $1 AND cashier_code = $2 LIMIT 1',
    [actors.storeId, options.employeeCode]
  );

  let staffMemberId: string;
  if (existing.rows.length > 0) {
    staffMemberId = existing.rows[0].id;
    await pg.query(
      'UPDATE staff_members SET full_name = $1, pin_hash = $2, is_active = true WHERE id = $3',
      [options.fullName, pinHash, staffMemberId]
    );
  } else {
    const inserted = await pg.query(
      `INSERT INTO staff_members (store_id, full_name, cashier_code, pin_hash, is_active)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id`,
      [actors.storeId, options.fullName, options.employeeCode, pinHash]
    );
    staffMemberId = inserted.rows[0].id;
  }

  return {
    staffMemberId,
    employeeCode: options.employeeCode,
    pin,
    fullName: options.fullName,
    storeId: actors.storeId,
    terminalId: actors.terminalId,
  };
}

/**
 * Deactivate only this spec's Staff row. Callers should stop an owned ACTIVE
 * session first via `stopOwnedActiveBillingSession`; if an ACTIVE session is
 * still present on the shared terminal we warn rather than stopping a session
 * that may belong to another Staff account.
 */
export async function deactivateTestStaff(
  pg: Client,
  staff: TestStaff | null
): Promise<void> {
  if (!staff) return;

  await pg.query('UPDATE staff_members SET is_active = false WHERE id = $1', [
    staff.staffMemberId,
  ]);

  const active = await pg.query(
    "SELECT count(*)::int AS cnt FROM billing_sessions WHERE terminal_id = $1 AND status = 'ACTIVE'",
    [staff.terminalId]
  );
  if (active.rows[0]?.cnt > 0) {
    console.warn(
      `[e2e] ${active.rows[0].cnt} ACTIVE billing session(s) remain on terminal ${staff.terminalId} after deactivating ${staff.employeeCode}.`
    );
  }
}

export interface TestOwner {
  userId: string;
  email: string;
  password: string;
}

async function listLocalAuthUsers(): Promise<Array<{ id: string; email?: string }>> {
  const res = await fetch(`${LOCAL_SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=200`, {
    headers: {
      apikey: LOCAL_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}`,
    },
  });
  if (!res.ok) {
    throw new Error(`Local Auth admin user listing failed: ${res.status}`);
  }
  const json = (await res.json()) as { users?: Array<{ id: string; email?: string }> };
  return json.users ?? [];
}

/** Create or update one Owner auth user + `profiles` row for this spec. */
export async function ensureTestOwner(
  pg: Client,
  actors: LocalActors,
  options: { email: string; fullName: string; password?: string }
): Promise<TestOwner> {
  const password = options.password ?? DEFAULT_OWNER_PASSWORD;

  const users = await listLocalAuthUsers();
  const found = users.find((u) => u.email?.toLowerCase() === options.email.toLowerCase());

  let userId: string;
  if (found) {
    userId = found.id;
    const res = await fetch(`${LOCAL_SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
      method: 'PUT',
      headers: {
        apikey: LOCAL_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password, email_confirm: true }),
    });
    if (!res.ok) {
      throw new Error(`Failed to reset local E2E owner password: ${res.status}`);
    }
  } else {
    const res = await fetch(`${LOCAL_SUPABASE_URL}/auth/v1/admin/users`, {
      method: 'POST',
      headers: {
        apikey: LOCAL_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: options.email,
        password,
        email_confirm: true,
      }),
    });
    if (!res.ok) {
      throw new Error(`Failed to create local E2E owner user: ${res.status}`);
    }
    userId = ((await res.json()) as { id: string }).id;
  }

  await pg.query(
    `INSERT INTO profiles (id, store_id, role, full_name, is_active)
     VALUES ($1, $2, 'owner', $3, true)
     ON CONFLICT (id) DO UPDATE
     SET store_id = EXCLUDED.store_id, role = 'owner', full_name = EXCLUDED.full_name, is_active = true`,
    [userId, actors.storeId, options.fullName]
  );

  return { userId, email: options.email, password };
}

/** Sign in through the real Staff Employee Code + PIN form. */
export async function loginAsStaff(page: Page, staff: TestStaff): Promise<void> {
  // networkidle: the login form is a client component, and typing before
  // hydration is silently dropped.
  await page.goto('/login?mode=staff', { waitUntil: 'networkidle' });

  const codeInput = page.getByLabel(/Employee Code/i);
  const pinInput = page.getByLabel(/Personal PIN/i);

  // Real key events: WebKit does not always push a scripted `fill` value into
  // the React-controlled inputs.
  await codeInput.click();
  await codeInput.pressSequentially(staff.employeeCode, { delay: 20 });
  await codeInput.blur();
  await pinInput.click();
  await pinInput.pressSequentially(staff.pin, { delay: 20 });
  await pinInput.blur();

  await page.getByRole('button', { name: /Sign In to POS/i }).click();

  await page.waitForURL(/\/staff(\?|$)/, { timeout: 45_000 });
  await page.getByRole('region', { name: 'Order Cart Sidebar' }).waitFor({
    state: 'visible',
    timeout: 45_000,
  });
}

/** Sign in through the real Owner email + password form. */
export async function loginAsOwner(page: Page, owner: TestOwner): Promise<void> {
  await page.goto('/owner/login', { waitUntil: 'networkidle' });

  await page.getByLabel(/Owner Email Address/i).fill(owner.email);
  await page.getByLabel(/^Password/i).fill(owner.password);
  await page.getByRole('button', { name: /Sign In as Owner/i }).click();

  await page.waitForURL(/\/owner$/, { timeout: 45_000 });
  await page.getByRole('button', { name: /Dashboard/i }).first().waitFor({
    state: 'visible',
    timeout: 45_000,
  });
}

/** Sign out through the real Staff logout control and wait for the login page. */
export async function logoutStaff(page: Page): Promise<void> {
  await Promise.all([
    page.waitForURL(/\/(owner\/)?login/, { timeout: 45_000 }),
    page.getByRole('button', { name: 'Sign out of Staff POS' }).click(),
  ]);
}

export interface ActiveBillingSession {
  id: string;
  staffMemberId: string | null;
  terminalId: string;
}

export async function getActiveBillingSession(
  pg: Client,
  terminalId: string
): Promise<ActiveBillingSession | null> {
  const res = await pg.query(
    `SELECT id, staff_member_id, terminal_id FROM billing_sessions
     WHERE terminal_id = $1 AND status = 'ACTIVE'
     ORDER BY started_at DESC NULLS LAST LIMIT 1`,
    [terminalId]
  );
  if (res.rows.length === 0) return null;
  return {
    id: res.rows[0].id,
    staffMemberId: res.rows[0].staff_member_id ?? null,
    terminalId: res.rows[0].terminal_id,
  };
}

export async function isBillingSessionActive(pg: Client, sessionId: string): Promise<boolean> {
  const res = await pg.query('SELECT status FROM billing_sessions WHERE id = $1', [sessionId]);
  return res.rows[0]?.status === 'ACTIVE';
}

/** True only when the ACTIVE session is on this Staff account's terminal and owned by it. */
export function isOwnedActiveBillingSession(
  active: Pick<ActiveBillingSession, 'id' | 'terminalId' | 'staffMemberId'> | null,
  staff: Pick<TestStaff, 'staffMemberId' | 'terminalId'> | null
): boolean {
  if (!active || !staff) return false;
  return (
    active.terminalId === staff.terminalId && active.staffMemberId === staff.staffMemberId
  );
}

export type OwnedSessionCleanupAction = 'none' | 'stopped' | 'skipped-other-owner';

export interface OwnedSessionCleanupResult {
  action: OwnedSessionCleanupAction;
  sessionId: string | null;
  ownerStaffMemberId: string | null;
}

export interface CleanupLogoutResponse {
  ok: boolean;
  status: number;
  body: { success?: unknown };
}

export interface OwnedBillingCleanupDeps {
  launchBrowser?: () => Promise<Browser>;
  login?: (page: Page, staff: TestStaff) => Promise<void>;
  logoutRequest?: (page: Page) => Promise<CleanupLogoutResponse>;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  pollAttempts?: number;
  pollIntervalMs?: number;
  retryDelayMs?: number;
  requestTimeoutMs?: number;
}

const CLEANUP_MAX_ATTEMPTS = 3;
const CLEANUP_POLL_ATTEMPTS = 50;
const CLEANUP_POLL_INTERVAL_MS = 100;
const CLEANUP_RETRY_DELAY_MS = 250;
const CLEANUP_LOGOUT_TIMEOUT_MS = 15_000;

function cleanupErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function defaultCleanupLogoutRequest(
  page: Page,
  timeoutMs: number
): Promise<CleanupLogoutResponse> {
  const res = await page.request.post('/api/auth/staff/logout', { timeout: timeoutMs });
  let body: { success?: unknown } = {};
  try {
    body = (await res.json()) as { success?: unknown };
  } catch {
    // Non-JSON error response is handled by the caller.
  }
  return { ok: res.ok(), status: res.status(), body };
}

async function waitForBillingSessionStopped(
  pg: Client,
  sessionId: string,
  pollAttempts: number,
  pollIntervalMs: number,
  sleep: (ms: number) => Promise<void>
): Promise<boolean> {
  for (let attempt = 0; attempt < pollAttempts; attempt += 1) {
    if (!(await isBillingSessionActive(pg, sessionId))) return true;
    if (attempt < pollAttempts - 1) await sleep(pollIntervalMs);
  }
  return !(await isBillingSessionActive(pg, sessionId));
}

/**
 * Stop the ACTIVE billing session only when this spec's Staff account owns it.
 * Uses the real Staff login + logout route (the app's atomic logout workflow),
 * re-verifies exact ownership before every attempt and after login, and refuses
 * to touch another Staff account's session.
 *
 * Login/logout failures and timeouts are retried a bounded number of times
 * because the logout workflow is idempotent and every retry re-checks the exact
 * session. If cleanup still cannot be proven, teardown fails visibly with the
 * exact unresolved owned session identity.
 */
export async function stopOwnedActiveBillingSession(
  pg: Client,
  staff: TestStaff | null,
  baseURL: string = DEFAULT_BASE_URL,
  deps: OwnedBillingCleanupDeps = {}
): Promise<OwnedSessionCleanupResult> {
  if (!staff) {
    return { action: 'none', sessionId: null, ownerStaffMemberId: null };
  }

  const active = await getActiveBillingSession(pg, staff.terminalId);
  if (!active) {
    return { action: 'none', sessionId: null, ownerStaffMemberId: null };
  }

  if (!isOwnedActiveBillingSession(active, staff)) {
    console.warn(
      `[e2e] Refusing to stop ACTIVE billing session ${active.id} on terminal ${active.terminalId}: ` +
        `owned by staff ${active.staffMemberId ?? 'unknown'}, not ${staff.employeeCode} (${staff.staffMemberId}).`
    );
    return {
      action: 'skipped-other-owner',
      sessionId: active.id,
      ownerStaffMemberId: active.staffMemberId,
    };
  }

  const ownedSessionId = active.id;
  const describeOwned =
    `session ${ownedSessionId} (staff ${staff.employeeCode}/${staff.staffMemberId}, terminal ${staff.terminalId})`;
  const launchBrowser = deps.launchBrowser ?? (() => chromium.launch());
  const login = deps.login ?? loginAsStaff;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = Math.max(1, deps.maxAttempts ?? CLEANUP_MAX_ATTEMPTS);
  const pollAttempts = Math.max(1, deps.pollAttempts ?? CLEANUP_POLL_ATTEMPTS);
  const pollIntervalMs = deps.pollIntervalMs ?? CLEANUP_POLL_INTERVAL_MS;
  const retryDelayMs = deps.retryDelayMs ?? CLEANUP_RETRY_DELAY_MS;
  const requestTimeoutMs = deps.requestTimeoutMs ?? CLEANUP_LOGOUT_TIMEOUT_MS;
  const logoutRequest =
    deps.logoutRequest ?? ((page: Page) => defaultCleanupLogoutRequest(page, requestTimeoutMs));
  const stoppedResult: OwnedSessionCleanupResult = {
    action: 'stopped',
    sessionId: ownedSessionId,
    ownerStaffMemberId: staff.staffMemberId,
  };

  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // Re-check ownership and exact session identity before every cleanup attempt.
    const current = await getActiveBillingSession(pg, staff.terminalId);
    if (!current || current.id !== ownedSessionId) {
      if (!(await isBillingSessionActive(pg, ownedSessionId))) {
        return stoppedResult;
      }
      const found = current
        ? `session ${current.id} owned by ${current.staffMemberId ?? 'unknown'}`
        : 'none';
      throw new Error(
        `[e2e] Owned ACTIVE billing ${describeOwned} could not be re-verified before cleanup attempt ${attempt}: ` +
          `expected session ${ownedSessionId}, found ${found}. Refusing to stop another session.`
      );
    }
    if (!isOwnedActiveBillingSession(current, staff)) {
      console.warn(
        `[e2e] Refusing to stop ACTIVE billing session ${current.id} on terminal ${current.terminalId}: ` +
          `owned by staff ${current.staffMemberId ?? 'unknown'}, not ${staff.employeeCode} (${staff.staffMemberId}).`
      );
      throw new Error(
        `[e2e] Refusing cleanup for ${describeOwned}: ownership changed to staff ` +
          `${current.staffMemberId ?? 'unknown'}.`
      );
    }

    try {
      const browser = await launchBrowser();
      try {
        const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
        try {
          const page = await context.newPage();
          try {
            // Logging in as the same Staff reuses its own ACTIVE session; it does
            // not start a second session or take ownership of another account's session.
            await login(page, staff);
          } catch (err) {
            throw new Error(
              `[e2e] Cleanup Staff login failed for ${describeOwned}: ${cleanupErrorMessage(err)}`,
              { cause: err }
            );
          }

          const afterLogin = await getActiveBillingSession(pg, staff.terminalId);
          if (
            !afterLogin ||
            afterLogin.id !== ownedSessionId ||
            !isOwnedActiveBillingSession(afterLogin, staff)
          ) {
            const found = afterLogin
              ? `session ${afterLogin.id} owned by ${afterLogin.staffMemberId ?? 'unknown'}`
              : 'none';
            throw new Error(
              `[e2e] Ownership of ACTIVE billing ${describeOwned} changed before cleanup logout; ` +
                `refusing to stop it. Expected ${ownedSessionId}, found ${found}.`
            );
          }

          let logout: CleanupLogoutResponse;
          try {
            logout = await logoutRequest(page);
          } catch (err) {
            throw new Error(
              `[e2e] Cleanup Staff logout request failed for ${describeOwned}: ${cleanupErrorMessage(err)}`,
              { cause: err }
            );
          }
          if (!logout.ok || logout.body.success !== true) {
            throw new Error(
              `[e2e] Cleanup Staff logout failed for ${describeOwned} ` +
                `(status ${logout.status}, success=${String(logout.body.success)}).`
            );
          }
        } finally {
          await context.close().catch(() => undefined);
        }
      } finally {
        await browser.close().catch(() => undefined);
      }

      if (
        await waitForBillingSessionStopped(
          pg,
          ownedSessionId,
          pollAttempts,
          pollIntervalMs,
          sleep
        )
      ) {
        return stoppedResult;
      }
      lastError = new Error(
        `[e2e] Owned billing ${describeOwned} was still ACTIVE after cleanup Staff logout.`
      );
    } catch (err) {
      lastError = err;
      // A timeout or network failure can happen after the server committed the
      // idempotent logout. Re-check the exact session before any retry.
      if (!(await isBillingSessionActive(pg, ownedSessionId))) {
        return stoppedResult;
      }
    }

    if (attempt < maxAttempts) {
      await sleep(retryDelayMs);
    }
  }

  if (!(await isBillingSessionActive(pg, ownedSessionId))) {
    return stoppedResult;
  }

  const remaining = await getActiveBillingSession(pg, staff.terminalId);
  if (remaining && !isOwnedActiveBillingSession(remaining, staff)) {
    throw new Error(
      `[e2e] Cleanup could not verify owned billing ${describeOwned}: terminal ${staff.terminalId} ` +
        `now has ACTIVE session ${remaining.id} owned by ${remaining.staffMemberId ?? 'unknown'}. ` +
        `The owned session is still ACTIVE; refusing to stop another Staff session. ` +
        `Last error: ${cleanupErrorMessage(lastError)}`
    );
  }

  throw new Error(
    `[e2e] Unresolved owned ACTIVE billing ${describeOwned} remained ACTIVE after ` +
      `${maxAttempts} cleanup attempt(s). Last error: ${cleanupErrorMessage(lastError)}`
  );
}

/**
 * Ownership-aware teardown for specs that manage their own browser process
 * (for example the cold-offline PWA recovery test). Always attempts owned
 * billing cleanup first, then deactivates only that spec's Staff row. A failed
 * cleanup still propagates so teardown fails visibly.
 */
export async function cleanupTestStaffSession(
  pg: Client,
  staff: TestStaff | null,
  baseURL: string = DEFAULT_BASE_URL,
  deps: OwnedBillingCleanupDeps = {}
): Promise<OwnedSessionCleanupResult> {
  try {
    return await stopOwnedActiveBillingSession(pg, staff, baseURL, deps);
  } finally {
    await deactivateTestStaff(pg, staff);
  }
}

export interface MenuItemRow {
  id: string;
  name: string;
  pricePaise: number;
  categoryId: string;
}

/** Read one seeded menu item so assertions stay valid when prices change. */
export async function getMenuItem(pg: Client, name: string): Promise<MenuItemRow> {
  const res = await pg.query(
    `SELECT id, name, base_price_paise, category_id FROM menu_items
     WHERE name = $1 AND is_archived = false LIMIT 1`,
    [name]
  );
  if (res.rows.length === 0) {
    throw new Error(`Seeded menu item "${name}" not found in the local database.`);
  }
  return {
    id: res.rows[0].id,
    name: res.rows[0].name,
    pricePaise: Number(res.rows[0].base_price_paise),
    categoryId: res.rows[0].category_id,
  };
}

/** Format integer paise the way the POS does (e.g. 9900 -> "₹99"). */
export function formatPaise(paise: number): string {
  const rupees = paise / 100;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: rupees % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(rupees);
}

export interface LatestOrderRow {
  id: string;
  status: string;
  totalPaise: number;
  storeId: string;
  terminalId: string;
  billingSessionId: string | null;
  staffMemberId: string | null;
  businessDate: string | null;
  token: string;
}

/** Read the most recently server-received order (workers: 1 keeps this deterministic). */
export async function getLatestOrder(pg: Client): Promise<LatestOrderRow | null> {
  const res = await pg.query(
    `SELECT id, status, total_paise, store_id, terminal_id, billing_session_id,
            staff_member_id, business_date, token_terminal, token_seq
     FROM orders ORDER BY server_received_at DESC LIMIT 1`
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0];
  return {
    id: row.id,
    status: row.status,
    totalPaise: Number(row.total_paise),
    storeId: row.store_id,
    terminalId: row.terminal_id,
    billingSessionId: row.billing_session_id ?? null,
    staffMemberId: row.staff_member_id ?? null,
    businessDate: row.business_date ? new Date(row.business_date).toISOString() : null,
    token: row.token_terminal
      ? `${row.token_terminal}-${String(row.token_seq).padStart(3, '0')}`
      : `#${String(row.token_seq).padStart(3, '0')}`,
  };
}

export interface PaymentRow {
  method: string;
  amountPaise: number;
}

export async function getOrderPayments(pg: Client, orderId: string): Promise<PaymentRow[]> {
  const res = await pg.query(
    'SELECT method, amount_paise FROM payments WHERE order_id = $1 ORDER BY created_at ASC',
    [orderId]
  );
  return res.rows.map((r) => ({ method: r.method, amountPaise: Number(r.amount_paise) }));
}
