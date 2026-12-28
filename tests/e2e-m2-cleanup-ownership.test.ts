import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Browser, Page } from '@playwright/test';
import type { Client } from 'pg';
import {
  cleanupTestStaffSession,
  stopOwnedActiveBillingSession,
  type TestStaff,
} from './e2e/fixtures/local-stack';

afterEach(() => {
  vi.restoreAllMocks();
});

const STAFF: TestStaff = {
  staffMemberId: 'staff-1',
  employeeCode: 'E2EOWN1',
  pin: '2468',
  fullName: 'E2E Owner Test Cashier',
  storeId: 'store-1',
  terminalId: 'terminal-1',
};

interface CleanupDbState {
  activeSessionId: string | null;
  activeOwnerStaffId: string | null;
  sessionStatusById: Record<string, 'ACTIVE' | 'STOPPED'>;
}

function makeState(overrides: Partial<CleanupDbState> = {}): CleanupDbState {
  return {
    activeSessionId: 'session-1',
    activeOwnerStaffId: STAFF.staffMemberId,
    sessionStatusById: { 'session-1': 'ACTIVE' },
    ...overrides,
  };
}

function stopSession(state: CleanupDbState, sessionId: string): void {
  state.sessionStatusById[sessionId] = 'STOPPED';
  if (state.activeSessionId === sessionId) {
    state.activeSessionId = null;
  }
}

function createMockPg(state: CleanupDbState) {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    const text = String(sql);
    if (text.includes('UPDATE staff_members SET is_active = false')) {
      return { rows: [] };
    }
    if (text.includes('SELECT count(*)::int AS cnt FROM billing_sessions')) {
      return { rows: [{ cnt: state.activeSessionId ? 1 : 0 }] };
    }
    if (text.startsWith('SELECT status FROM billing_sessions WHERE id = $1')) {
      const id = String(params?.[0]);
      return { rows: [{ status: state.sessionStatusById[id] ?? 'STOPPED' }] };
    }
    if (
      text.includes('FROM billing_sessions') &&
      text.includes("status = 'ACTIVE'")
    ) {
      if (!state.activeSessionId) return { rows: [] };
      return {
        rows: [
          {
            id: state.activeSessionId,
            staff_member_id: state.activeOwnerStaffId,
            terminal_id: STAFF.terminalId,
          },
        ],
      };
    }
    throw new Error(`Unexpected cleanup SQL in test: ${text}`);
  });
  return { pg: { query } as unknown as Client, query };
}

function createFakeBrowser(page: Page) {
  const context = {
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => undefined),
  };
  const browser = {
    newContext: vi.fn(async () => context),
    close: vi.fn(async () => undefined),
  };
  return {
    browser: browser as unknown as Browser,
    rawBrowser: browser,
    context,
  };
}

function assertNoBillingMutation(query: ReturnType<typeof vi.fn>): void {
  for (const call of query.mock.calls) {
    const sql = String(call[0]);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE|INSERT)\s+billing_sessions/i);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE|INSERT)\s+orders/i);
  }
}

describe('M2 ownership-safe billing cleanup', () => {
  it('stops an owned ACTIVE session through the real logout route with a bounded request timeout', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const page = {
      request: {
        post: vi.fn(async () => {
          stopSession(state, 'session-1');
          return {
            ok: () => true,
            status: () => 200,
            json: async () => ({ success: true, billingStopped: true }),
          };
        }),
      },
    } as unknown as Page;
    const { browser, rawBrowser } = createFakeBrowser(page);
    const login = vi.fn(async () => undefined);
    const sleep = vi.fn(async () => undefined);

    const result = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      sleep,
      requestTimeoutMs: 4321,
      pollIntervalMs: 0,
    });

    expect(result).toEqual({
      action: 'stopped',
      sessionId: 'session-1',
      ownerStaffMemberId: STAFF.staffMemberId,
    });
    expect(page.request.post).toHaveBeenCalledTimes(1);
    expect(page.request.post).toHaveBeenCalledWith('/api/auth/staff/logout', {
      timeout: 4321,
    });
    expect(login).toHaveBeenCalledTimes(1);
    expect(rawBrowser.close).toHaveBeenCalledTimes(1);
    assertNoBillingMutation(query);
  });

  it("never stops an ACTIVE session owned by another Staff account and does not launch a browser", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const state = makeState({ activeOwnerStaffId: 'staff-other' });
    const { pg, query } = createMockPg(state);
    const launchBrowser = vi.fn();

    const result = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser,
    });

    expect(result).toEqual({
      action: 'skipped-other-owner',
      sessionId: 'session-1',
      ownerStaffMemberId: 'staff-other',
    });
    expect(launchBrowser).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Refusing to stop'));
    assertNoBillingMutation(query);
  });

  it('fails teardown visibly with the exact owned session identity when cleanup login keeps failing', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser, rawBrowser } = createFakeBrowser(fakePage);
    const login = vi.fn(async () => {
      throw new Error('Staff sign-in failed');
    });
    const logoutRequest = vi.fn();
    const sleep = vi.fn(async () => undefined);

    const error = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 2,
      retryDelayMs: 0,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('Unresolved owned ACTIVE billing session session-1');
    expect(message).toContain('E2EOWN1/staff-1');
    expect(message).toContain('terminal-1');
    expect(message).toContain('Staff sign-in failed');
    expect(login).toHaveBeenCalledTimes(2);
    expect(logoutRequest).not.toHaveBeenCalled();
    expect(rawBrowser.close).toHaveBeenCalledTimes(2);
    expect(state.sessionStatusById['session-1']).toBe('ACTIVE');
    assertNoBillingMutation(query);
  });

  it('retries a transient cleanup login failure after re-verifying the owned session', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser } = createFakeBrowser(fakePage);
    const login = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary sign-in error'))
      .mockResolvedValueOnce(undefined);
    const logoutRequest = vi.fn(async () => {
      stopSession(state, 'session-1');
      return { ok: true, status: 200, body: { success: true } };
    });
    const sleep = vi.fn(async () => undefined);

    const result = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 2,
      retryDelayMs: 7,
      pollIntervalMs: 0,
    });

    expect(result.action).toBe('stopped');
    expect(login).toHaveBeenCalledTimes(2);
    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(7);
    // Initial inspection, ownership re-checks, failed-login state check, and
    // the final exact-session stop verification (all read-only).
    expect(query).toHaveBeenCalledTimes(6);
    assertNoBillingMutation(query);
  });

  it('retries an idempotent logout route error and stops once ownership is re-verified', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser } = createFakeBrowser(fakePage);
    const login = vi.fn(async () => undefined);
    const logoutRequest = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        body: { success: false },
      })
      .mockImplementationOnce(async () => {
        stopSession(state, 'session-1');
        return { ok: true, status: 200, body: { success: true } };
      });
    const sleep = vi.fn(async () => undefined);

    const result = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 2,
      retryDelayMs: 0,
      pollIntervalMs: 0,
    });

    expect(result.action).toBe('stopped');
    expect(logoutRequest).toHaveBeenCalledTimes(2);
    expect(login).toHaveBeenCalledTimes(2);
    assertNoBillingMutation(query);
  });

  it('reports an unresolved owned session when the logout route keeps returning an error', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser } = createFakeBrowser(fakePage);
    const login = vi.fn(async () => undefined);
    const logoutRequest = vi.fn(async () => ({
      ok: false,
      status: 500,
      body: { success: false },
    }));
    const sleep = vi.fn(async () => undefined);

    const error = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 2,
      retryDelayMs: 0,
      pollIntervalMs: 0,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'Unresolved owned ACTIVE billing session session-1'
    );
    expect((error as Error).message).toContain('status 500');
    expect(logoutRequest).toHaveBeenCalledTimes(2);
    expect(state.activeSessionId).toBe('session-1');
    assertNoBillingMutation(query);
  });

  it('does not retry a logout timeout when the server already committed the stop', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser } = createFakeBrowser(fakePage);
    const login = vi.fn(async () => undefined);
    const logoutRequest = vi.fn(async () => {
      stopSession(state, 'session-1');
      throw new Error('Timeout 15000ms exceeded');
    });
    const sleep = vi.fn(async () => undefined);

    const result = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 3,
      retryDelayMs: 0,
      pollIntervalMs: 0,
    });

    expect(result.action).toBe('stopped');
    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    assertNoBillingMutation(query);
  });

  it('retries a logout timeout with bounded attempts and reports unresolved when the session stays ACTIVE', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser } = createFakeBrowser(fakePage);
    const login = vi.fn(async () => undefined);
    const logoutRequest = vi.fn(async () => {
      throw new Error('Timeout 15000ms exceeded');
    });
    const sleep = vi.fn(async () => undefined);

    const error = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 2,
      retryDelayMs: 0,
      pollIntervalMs: 0,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'Unresolved owned ACTIVE billing session session-1'
    );
    expect((error as Error).message).toContain('Timeout 15000ms exceeded');
    expect(logoutRequest).toHaveBeenCalledTimes(2);
    expect(login).toHaveBeenCalledTimes(2);
    assertNoBillingMutation(query);
  });

  it('fails final cleanup verification when logout reports success but the owned session stays ACTIVE', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser } = createFakeBrowser(fakePage);
    const login = vi.fn(async () => undefined);
    const logoutRequest = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: { success: true },
    }));
    const sleep = vi.fn(async () => undefined);

    const error = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 1,
      pollAttempts: 2,
      pollIntervalMs: 0,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('Unresolved owned ACTIVE billing session session-1');
    expect(message).toContain('still ACTIVE after cleanup Staff logout');
    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledTimes(1);
    expect(state.activeSessionId).toBe('session-1');
    assertNoBillingMutation(query);
  });

  it('re-verifies the exact owned session before each attempt and refuses if another Staff owns the active session', async () => {
    let activeLookupCount = 0;
    const query = vi.fn(async (sql: string) => {
      const text = String(sql);
      if (
        text.includes('FROM billing_sessions') &&
        text.includes("status = 'ACTIVE'")
      ) {
        activeLookupCount += 1;
        if (activeLookupCount === 1) {
          return {
            rows: [
              {
                id: 'session-1',
                staff_member_id: STAFF.staffMemberId,
                terminal_id: STAFF.terminalId,
              },
            ],
          };
        }
        return {
          rows: [
            {
              id: 'session-2',
              staff_member_id: 'staff-other',
              terminal_id: STAFF.terminalId,
            },
          ],
        };
      }
      if (text.startsWith('SELECT status FROM billing_sessions WHERE id = $1')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      throw new Error(`Unexpected SQL in test: ${text}`);
    });
    const pg = { query } as unknown as Client;
    const launchBrowser = vi.fn();

    const error = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'could not be re-verified before cleanup attempt 1'
    );
    expect((error as Error).message).toContain('session session-2 owned by staff-other');
    expect(launchBrowser).not.toHaveBeenCalled();
    assertNoBillingMutation(query);
  });
});

describe('M2 PWA cold-offline teardown cleanup', () => {
  it('successful PWA flow with no active billing session cleans up Staff without launching a browser', async () => {
    const state = makeState({ activeSessionId: null, sessionStatusById: {} });
    const { pg, query } = createMockPg(state);
    const launchBrowser = vi.fn();

    const result = await cleanupTestStaffSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser,
    });

    expect(result).toEqual({
      action: 'none',
      sessionId: null,
      ownerStaffMemberId: null,
    });
    expect(launchBrowser).not.toHaveBeenCalled();
    expect(
      query.mock.calls.some(([sql]) =>
        String(sql).includes('UPDATE staff_members SET is_active = false')
      )
    ).toBe(true);
    assertNoBillingMutation(query);
  });

  it('failed PWA flow with an owned ACTIVE session stops it through the real logout route and deactivates Staff', async () => {
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser } = createFakeBrowser(fakePage);
    const login = vi.fn(async () => undefined);
    const logoutRequest = vi.fn(async () => {
      stopSession(state, 'session-1');
      return { ok: true, status: 200, body: { success: true } };
    });
    const sleep = vi.fn(async () => undefined);

    const result = await cleanupTestStaffSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 2,
      retryDelayMs: 0,
      pollIntervalMs: 0,
    });

    expect(result.action).toBe('stopped');
    expect(result.sessionId).toBe('session-1');
    expect(state.sessionStatusById['session-1']).toBe('STOPPED');
    expect(
      query.mock.calls.some(([sql]) =>
        String(sql).includes('UPDATE staff_members SET is_active = false')
      )
    ).toBe(true);
    assertNoBillingMutation(query);
  });

  it('failed PWA cleanup with an unresolvable owned session fails visibly and still deactivates Staff', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const state = makeState();
    const { pg, query } = createMockPg(state);
    const fakePage = {} as Page;
    const { browser } = createFakeBrowser(fakePage);
    const login = vi.fn(async () => undefined);
    const logoutRequest = vi.fn(async () => ({
      ok: false,
      status: 500,
      body: { success: false },
    }));
    const sleep = vi.fn(async () => undefined);

    const error = await cleanupTestStaffSession(pg, STAFF, 'http://127.0.0.1:3000', {
      launchBrowser: async () => browser,
      login,
      logoutRequest,
      sleep,
      maxAttempts: 2,
      retryDelayMs: 0,
      pollIntervalMs: 0,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'Unresolved owned ACTIVE billing session session-1'
    );
    expect(state.activeSessionId).toBe('session-1');
    expect(
      query.mock.calls.some(([sql]) =>
        String(sql).includes('UPDATE staff_members SET is_active = false')
      )
    ).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 ACTIVE billing session'));
    assertNoBillingMutation(query);
  });
});
