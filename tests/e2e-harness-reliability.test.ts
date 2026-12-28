import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from 'pg';
import { resolvePlaywrightWorkers } from './e2e/fixtures/worker-policy';
import {
  assertScreenshotTargetsAvailable,
  findExistingScreenshotTargets,
  resolveScreenshotDir,
} from './e2e/fixtures/screenshot-paths';
import {
  isOwnedActiveBillingSession,
  stopOwnedActiveBillingSession,
  type TestStaff,
} from './e2e/fixtures/local-stack';
import {
  buildClientResponseHeaders,
  buildUpstreamRequestHeaders,
} from './e2e/fixtures/https-proxy.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const STAFF: TestStaff = {
  staffMemberId: 'staff-1',
  employeeCode: 'E2EOWN1',
  pin: '2468',
  fullName: 'E2E Owner Test Cashier',
  storeId: 'store-1',
  terminalId: 'terminal-1',
};

describe('Playwright worker policy', () => {
  it('defaults to one worker', () => {
    expect(resolvePlaywrightWorkers(undefined)).toBe(1);
    expect(resolvePlaywrightWorkers('')).toBe(1);
  });

  it('accepts an explicit one worker', () => {
    expect(resolvePlaywrightWorkers('1')).toBe(1);
    expect(resolvePlaywrightWorkers(' 1 ')).toBe(1);
  });

  it('rejects unsafe worker counts instead of silently allowing concurrency', () => {
    for (const value of ['0', '2', '4', '1.5', 'abc', '-1']) {
      expect(() => resolvePlaywrightWorkers(value), value).toThrow(/only 1 worker is supported/);
    }
  });
});

describe('Screenshot output safety', () => {
  it('defaults to the designated test-results/screenshots directory', () => {
    const root = path.join(makeTempDir('e2e-shot-root-'), 'screenshots');
    expect(resolveScreenshotDir(undefined, root)).toBe(root);
  });

  it('accepts a subdirectory inside the designated root', () => {
    const root = makeTempDir('e2e-shot-root-');
    const inside = path.join(root, 'run-1');
    expect(resolveScreenshotDir(inside, root)).toBe(inside);
  });

  it('rejects paths outside the designated root', () => {
    const root = path.join(makeTempDir('e2e-shot-root-'), 'screenshots');
    expect(() => resolveScreenshotDir(path.join(root, '..', 'elsewhere'), root)).toThrow(
      /must stay inside/
    );
    expect(() => resolveScreenshotDir(makeTempDir('e2e-shot-outside-'), root)).toThrow(
      /must stay inside/
    );
  });

  it('detects existing screenshot targets and refuses to overwrite them', () => {
    const dir = makeTempDir('e2e-shot-dir-');
    fs.writeFileSync(path.join(dir, 'existing.png'), 'keep me');

    expect(findExistingScreenshotTargets(dir, ['new-shot', 'existing'])).toEqual([
      path.join(dir, 'existing.png'),
    ]);
    expect(() => assertScreenshotTargetsAvailable(dir, ['new-shot', 'existing'])).toThrow(
      /Refusing to overwrite existing screenshot/
    );
    expect(fs.readFileSync(path.join(dir, 'existing.png'), 'utf8')).toBe('keep me');
    expect(() => assertScreenshotTargetsAvailable(dir, ['new-shot'])).not.toThrow();
  });
});

describe('Billing session ownership', () => {
  it('recognizes only a session owned by this Staff on its terminal', () => {
    const active = { id: 'session-1', terminalId: 'terminal-1', staffMemberId: 'staff-1' };

    expect(isOwnedActiveBillingSession(active, STAFF)).toBe(true);
    expect(isOwnedActiveBillingSession(active, { ...STAFF, staffMemberId: 'other' })).toBe(false);
    expect(isOwnedActiveBillingSession(active, { ...STAFF, terminalId: 'other' })).toBe(false);
    expect(isOwnedActiveBillingSession({ ...active, staffMemberId: null }, STAFF)).toBe(false);
    expect(isOwnedActiveBillingSession(null, STAFF)).toBe(false);
    expect(isOwnedActiveBillingSession(active, null)).toBe(false);
  });

  it('never stops an ACTIVE session owned by another Staff account', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const query = vi.fn(async (...args: unknown[]) => {
      void args;
      return {
        rows: [{ id: 'session-other', staff_member_id: 'staff-other', terminal_id: 'terminal-1' }],
      };
    });
    const pg = { query } as unknown as Client;

    const result = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000');

    expect(result).toEqual({
      action: 'skipped-other-owner',
      sessionId: 'session-other',
      ownerStaffMemberId: 'staff-other',
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(String(query.mock.calls[0][0])).toContain('SELECT');
    expect(String(query.mock.calls[0][0])).toContain('ACTIVE');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Refusing to stop'));
  });

  it('does nothing when there is no ACTIVE session', async () => {
    const query = vi.fn(async (...args: unknown[]) => {
      void args;
      return { rows: [] };
    });
    const pg = { query } as unknown as Client;

    const result = await stopOwnedActiveBillingSession(pg, STAFF, 'http://127.0.0.1:3000');

    expect(result).toEqual({ action: 'none', sessionId: null, ownerStaffMemberId: null });
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('HTTPS proxy header hygiene', () => {
  const incoming = {
    host: '127.0.0.1:3443',
    origin: 'https://127.0.0.1:3443',
    cookie: 'everytime_staff_session=abc',
    'content-type': 'application/json',
    'next-action': 'action-id',
    'accept-encoding': 'gzip, br',
    connection: 'keep-alive',
    'proxy-connection': 'keep-alive',
    'proxy-authorization': 'Basic secret',
    authorization: 'Bearer should-not-forward',
    'x-forwarded-proto': 'http',
    'x-forwarded-host': 'evil.example',
    'x-forwarded-for': '203.0.113.10',
    upgrade: 'websocket',
    'transfer-encoding': 'chunked',
    'x-custom-unlisted': 'drop-me',
    'sec-fetch-site': 'same-origin',
  };

  it('forwards only allowlisted request headers, preserving Host and Origin', () => {
    const headers = buildUpstreamRequestHeaders(incoming, {
      remoteAddress: '127.0.0.1',
    }) as unknown as Record<string, unknown>;

    expect(headers.host).toBe('127.0.0.1:3443');
    expect(headers.origin).toBe('https://127.0.0.1:3443');
    expect(headers.cookie).toBe('everytime_staff_session=abc');
    expect(headers['content-type']).toBe('application/json');
    expect(headers['next-action']).toBe('action-id');
    expect(headers['accept-encoding']).toBe('gzip, br');
    expect(headers['sec-fetch-site']).toBe('same-origin');

    expect(headers.connection).toBeUndefined();
    expect(headers['proxy-connection']).toBeUndefined();
    expect(headers['proxy-authorization']).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
    expect(headers.upgrade).toBeUndefined();
    expect(headers['transfer-encoding']).toBeUndefined();
    expect(headers['x-custom-unlisted']).toBeUndefined();
  });

  it('sets trusted forwarded headers and overwrites client-supplied values', () => {
    const headers = buildUpstreamRequestHeaders(incoming, {
      remoteAddress: '127.0.0.1',
    }) as unknown as Record<string, unknown>;

    expect(headers['x-forwarded-proto']).toBe('https');
    expect(headers['x-forwarded-host']).toBe('127.0.0.1:3443');
    expect(headers['x-forwarded-for']).toBe('127.0.0.1');
  });

  it('strips hop-by-hop response headers but preserves Set-Cookie arrays', () => {
    const cookies = ['a=1; Path=/; HttpOnly; Secure', 'b=2; Path=/; HttpOnly; Secure'];
    const headers = buildClientResponseHeaders({
      'content-type': 'text/html; charset=utf-8',
      location: '/owner/login',
      'set-cookie': cookies,
      connection: 'keep-alive',
      'keep-alive': 'timeout=5',
      'transfer-encoding': 'chunked',
      upgrade: 'h2c',
      'x-frame-options': 'DENY',
    }) as Record<string, unknown>;

    expect(headers['content-type']).toBe('text/html; charset=utf-8');
    expect(headers.location).toBe('/owner/login');
    expect(headers['set-cookie']).toEqual(cookies);
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers.connection).toBeUndefined();
    expect(headers['keep-alive']).toBeUndefined();
    expect(headers['transfer-encoding']).toBeUndefined();
    expect(headers.upgrade).toBeUndefined();
  });
});
