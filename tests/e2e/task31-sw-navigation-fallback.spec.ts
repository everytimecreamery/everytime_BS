import { test, expect, type Page } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Task 3.1 — Real-Browser Service Worker Staff Navigation Fallback Acceptance
 *
 * Architecture:
 * - Connects a test-only Node `node:http` reverse proxy to the real Next.js
 *   production server (`PLAYWRIGHT_BASE_URL` / `http://127.0.0.1:3000`).
 * - Opens the browser against the proxy origin (`http://127.0.0.1:<ephemeral>`)
 *   with `serviceWorkers: 'allow'` so Chromium registers and activates the real
 *   `public/sw.js` without `page.route()` bypassing the Service Worker.
 * - Injects deterministic, test-only upstream HTTP responses at the proxy layer
 *   so the actual registered Service Worker receives genuine HTTP 502/503/504,
 *   500/404/401/403, and 302/303/307/308 responses from `fetch(request)`.
 * - Also starts a second local `node:http` server on a distinct ephemeral port
 *   to test genuine cross-origin requests without touching external networks.
 * - Never exposes a test endpoint in the production application and cleanly
 *   closes both test servers in `afterAll`.
 */

const UPSTREAM_BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3000';
const OFFLINE_SHELL_HEADER = 'x-everytime-offline-shell';
const OFFLINE_SHELL_TITLE = 'Staff Offline Recovery Shell — Everytime Creamery';
const OFFLINE_SHELL_HEADING = 'Recovered Local Transactions (IndexedDB)';

interface FaultResponseRule {
  pathname: string;
  status: number;
  statusText: string;
  headers?: Record<string, string>;
  body: string;
}

interface RecordedRequest {
  method: string;
  url: string;
  pathname: string;
  injectedStatus: number | null;
}

interface SwStatusSnapshot {
  version: string;
  shellCached: boolean;
  staticAssetCount: number;
  cacheNames: string[];
}

interface ControlledSwInfo {
  hasController: boolean;
  controllerScriptUrl: string | null;
  activeScriptUrl: string | null;
  status: SwStatusSnapshot;
}

class LocalFaultInjectionProxy {
  private server: http.Server | null = null;
  private faults = new Map<string, FaultResponseRule>();
  private readonly upstreamUrl: URL;
  private allowedTestConnectOrigin: string | null = null;
  readonly history: RecordedRequest[] = [];
  origin = '';

  constructor(upstreamBaseUrl: string) {
    this.upstreamUrl = new URL(upstreamBaseUrl);
  }

  setAllowedTestConnectOrigin(origin: string | null): void {
    this.allowedTestConnectOrigin = origin;
  }

  setFault(rule: FaultResponseRule): void {
    this.faults.set(rule.pathname, rule);
  }

  clearFaults(): void {
    this.faults.clear();
  }

  clearHistory(): void {
    this.history.length = 0;
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      const rawUrl = req.url || '/';
      const parsed = new URL(rawUrl, `http://${req.headers.host || '127.0.0.1'}`);
      const rule = this.faults.get(parsed.pathname);

      if (rule) {
        this.history.push({
          method: req.method || 'GET',
          url: rawUrl,
          pathname: parsed.pathname,
          injectedStatus: rule.status,
        });

        const headers: Record<string, string> = {
          'cache-control': 'no-store',
          ...rule.headers,
        };
        res.writeHead(rule.status, rule.statusText, headers);
        res.end(rule.body);
        return;
      }

      this.history.push({
        method: req.method || 'GET',
        url: rawUrl,
        pathname: parsed.pathname,
        injectedStatus: null,
      });

      this.forwardToUpstream(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });

    const address = this.server.address() as AddressInfo;
    this.origin = `http://127.0.0.1:${address.port}`;
    return this.origin;
  }

  private forwardToUpstream(req: http.IncomingMessage, res: http.ServerResponse): void {
    const forwardedHeaders: http.OutgoingHttpHeaders = { ...req.headers };
    forwardedHeaders.host = this.upstreamUrl.host;
    // Avoid upstream hop-by-hop connection mismatches on Windows localhost.
    delete forwardedHeaders.connection;

    const upstreamReq = http.request(
      {
        protocol: this.upstreamUrl.protocol,
        hostname: this.upstreamUrl.hostname,
        port: this.upstreamUrl.port || 80,
        method: req.method || 'GET',
        path: req.url || '/',
        headers: forwardedHeaders,
      },
      (upstreamRes) => {
        const responseHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
        if (typeof responseHeaders.location === 'string') {
          responseHeaders.location = responseHeaders.location.replace(
            this.upstreamUrl.origin,
            this.origin
          );
        }
        // In test mode only, allow the page to fetch the local ephemeral cross-origin
        // test server so the active Service Worker's cross-origin exclusion is exercised
        // without altering the production application's strict CSP.
        if (
          this.allowedTestConnectOrigin &&
          typeof responseHeaders['content-security-policy'] === 'string'
        ) {
          responseHeaders['content-security-policy'] = responseHeaders[
            'content-security-policy'
          ].replace(
            /(connect-src\s[^;]*)/i,
            `$1 ${this.allowedTestConnectOrigin}`
          );
        }
        res.writeHead(
          upstreamRes.statusCode || 502,
          upstreamRes.statusMessage,
          responseHeaders
        );
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, 'Proxy Upstream Error', {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        });
      }
      res.end(`Test proxy upstream error: ${err.message}`);
    });

    req.pipe(upstreamReq);
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}

class LocalCrossOriginFaultServer {
  private server: http.Server | null = null;
  readonly hits: Array<{ pathname: string; status: number }> = [];
  origin = '';

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const requestedStatus = Number(parsed.searchParams.get('status') || '502');
      const status = [502, 503, 504].includes(requestedStatus) ? requestedStatus : 502;
      this.hits.push({ pathname: parsed.pathname, status });

      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      });
      res.end(
        JSON.stringify({
          source: 'cross-origin-upstream',
          pathname: parsed.pathname,
          status,
        })
      );
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });

    const address = this.server.address() as AddressInfo;
    this.origin = `http://127.0.0.1:${address.port}`;
    return this.origin;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}

async function waitForControllingServiceWorker(
  page: Page,
  proxyOrigin: string
): Promise<ControlledSwInfo> {
  // Navigate to the anonymous production offline shell through the proxy.
  // `StaffOfflineRecoveryShell` automatically calls `usePwaLifecycle()` ->
  // `navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })`.
  await page.goto(`${proxyOrigin}/offline/staff`, { waitUntil: 'networkidle' });

  await page.waitForFunction(
    () =>
      'serviceWorker' in navigator &&
      navigator.serviceWorker.controller !== null,
    undefined,
    { timeout: 20_000 }
  );

  const info = await page.evaluate(async (): Promise<ControlledSwInfo> => {
    const reg = await navigator.serviceWorker.ready;
    const controller = navigator.serviceWorker.controller;
    const worker = controller || reg.active;
    if (!worker) {
      throw new Error('Service worker registered but no active/controlling worker exists.');
    }

    const askStatus = () =>
      new Promise<SwStatusSnapshot>((resolve, reject) => {
        const channel = new MessageChannel();
        const timer = setTimeout(
          () => reject(new Error('SW GET_STATUS timed out')),
          5_000
        );
        channel.port1.onmessage = (event) => {
          clearTimeout(timer);
          resolve(event.data as SwStatusSnapshot);
        };
        worker.postMessage({ type: 'GET_STATUS' }, [channel.port2]);
      });

    let status = await askStatus();
    for (let i = 0; i < 16 && (!status.shellCached || status.staticAssetCount < 5); i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      status = await askStatus();
    }

    return {
      hasController: navigator.serviceWorker.controller !== null,
      controllerScriptUrl: navigator.serviceWorker.controller?.scriptURL ?? null,
      activeScriptUrl: reg.active?.scriptURL ?? null,
      status,
    };
  });

  expect(info.hasController).toBe(true);
  expect(info.controllerScriptUrl).toBe(`${proxyOrigin}/sw.js`);
  expect(info.activeScriptUrl).toBe(`${proxyOrigin}/sw.js`);
  expect(info.status.shellCached).toBe(true);
  expect(info.status.staticAssetCount).toBeGreaterThanOrEqual(5);

  return info;
}

test.describe.configure({ mode: 'serial' });

test.describe('Task 3.1 — Real-Browser Service Worker Staff Navigation Fallback', () => {
  // Never block service workers — the actual registered `/sw.js` must control the page.
  test.use({ serviceWorkers: 'allow' });

  let proxy: LocalFaultInjectionProxy;
  let crossOriginServer: LocalCrossOriginFaultServer;
  let proxyOrigin = '';
  let crossOrigin = '';

  test.beforeAll(async () => {
    proxy = new LocalFaultInjectionProxy(UPSTREAM_BASE_URL);
    crossOriginServer = new LocalCrossOriginFaultServer();
    proxyOrigin = await proxy.start();
    crossOrigin = await crossOriginServer.start();
    proxy.setAllowedTestConnectOrigin(crossOrigin);
  });

  test.afterEach(() => {
    proxy.clearFaults();
  });

  test.afterAll(async () => {
    await Promise.all([proxy.stop(), crossOriginServer.stop()]);
  });

  test('Staff navigations fall back to cached offline shell for 502/503/504 and preserve 500/404/401/403 and 302/303/307/308', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    // 1. Register and activate the real `/sw.js` and prove it controls the page.
    await waitForControllingServiceWorker(page, proxyOrigin);

    // Confirm the proxy actually served `/sw.js` and `/offline/staff` from Next.js.
    expect(proxy.history.some((r) => r.pathname === '/sw.js' && r.injectedStatus === null)).toBe(
      true
    );
    expect(
      proxy.history.some((r) => r.pathname === '/offline/staff' && r.injectedStatus === null)
    ).toBe(true);

    // 2. Staff + 502 / 503 / 504 -> cached offline Staff fallback with X-Everytime-Offline-Shell: 1
    for (const status of [502, 503, 504] as const) {
      proxy.clearFaults();
      proxy.clearHistory();
      const marker = `UPSTREAM_STAFF_${status}_SENTINEL`;
      proxy.setFault({
        pathname: '/staff',
        status,
        statusText:
          status === 502
            ? 'Bad Gateway'
            : status === 503
              ? 'Service Unavailable'
              : 'Gateway Timeout',
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!DOCTYPE html><html><body><h1>${marker}</h1></body></html>`,
      });

      const response = await page.goto(`${proxyOrigin}/staff`, {
        waitUntil: 'domcontentloaded',
      });

      expect(response, `/staff + ${status} should yield a document response`).not.toBeNull();
      expect(response!.status()).toBe(200);
      expect(response!.headers()[OFFLINE_SHELL_HEADER]).toBe('1');
      expect(new URL(page.url()).pathname).toBe('/staff');
      await expect(page).toHaveTitle(OFFLINE_SHELL_TITLE);
      await expect(page.getByText(OFFLINE_SHELL_HEADING)).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('body')).not.toContainText(marker);

      // Confirm the Service Worker genuinely hit the proxy and received the simulated status.
      expect(
        proxy.history.some((r) => r.pathname === '/staff' && r.injectedStatus === status)
      ).toBe(true);
      expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    }

    // 2b. Staff subroute `/staff/settings` + 502 -> offline fallback also applies
    proxy.clearFaults();
    proxy.clearHistory();
    proxy.setFault({
      pathname: '/staff/settings',
      status: 502,
      statusText: 'Bad Gateway',
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<!DOCTYPE html><html><body>UPSTREAM_STAFF_SUBROUTE_502</body></html>',
    });
    const subrouteRes = await page.goto(`${proxyOrigin}/staff/settings`, {
      waitUntil: 'domcontentloaded',
    });
    expect(subrouteRes?.status()).toBe(200);
    expect(subrouteRes?.headers()[OFFLINE_SHELL_HEADER]).toBe('1');
    expect(new URL(page.url()).pathname).toBe('/staff/settings');
    await expect(page.getByText(OFFLINE_SHELL_HEADING)).toBeVisible({ timeout: 15_000 });
    expect(
      proxy.history.some((r) => r.pathname === '/staff/settings' && r.injectedStatus === 502)
    ).toBe(true);

    // 3. Staff + 500 / 404 / 401 / 403 -> original response preserved, NO offline shell fallback
    for (const { status, statusText } of [
      { status: 500, statusText: 'Internal Server Error' },
      { status: 404, statusText: 'Not Found' },
      { status: 401, statusText: 'Unauthorized' },
      { status: 403, statusText: 'Forbidden' },
    ]) {
      proxy.clearFaults();
      proxy.clearHistory();
      const marker = `UPSTREAM_STAFF_${status}_PRESERVED`;
      proxy.setFault({
        pathname: '/staff',
        status,
        statusText,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!DOCTYPE html><html><head><title>Upstream ${status}</title></head><body><main>${marker}</main></body></html>`,
      });

      const response = await page.goto(`${proxyOrigin}/staff`, {
        waitUntil: 'domcontentloaded',
      });

      expect(response, `/staff + ${status} should preserve response`).not.toBeNull();
      expect(response!.status()).toBe(status);
      expect(response!.headers()[OFFLINE_SHELL_HEADER]).toBeUndefined();
      await expect(page.locator('body')).toContainText(marker);
      await expect(page.locator('body')).not.toContainText(OFFLINE_SHELL_HEADING);
      expect(
        proxy.history.some((r) => r.pathname === '/staff' && r.injectedStatus === status)
      ).toBe(true);
    }

    // 4. Staff + 302 / 303 / 307 / 308 -> original redirect preserved (opaque-redirect followed by browser)
    for (const { status, statusText } of [
      { status: 302, statusText: 'Found' },
      { status: 303, statusText: 'See Other' },
      { status: 307, statusText: 'Temporary Redirect' },
      { status: 308, statusText: 'Permanent Redirect' },
    ]) {
      proxy.clearFaults();
      proxy.clearHistory();
      const targetLocation = `/login?redirect=%2Fstaff&faultRedirect=${status}`;
      proxy.setFault({
        pathname: '/staff',
        status,
        statusText,
        headers: {
          location: targetLocation,
          'content-type': 'text/plain; charset=utf-8',
        },
        body: `Redirecting (${status})`,
      });

      const finalResponse = await page.goto(`${proxyOrigin}/staff`, {
        waitUntil: 'domcontentloaded',
      });

      expect(finalResponse, `/staff + ${status} redirect should resolve destination`).not.toBeNull();
      expect(finalResponse!.headers()[OFFLINE_SHELL_HEADER]).toBeUndefined();
      const finalUrl = new URL(page.url());
      expect(finalUrl.pathname).toBe('/login');
      expect(finalUrl.searchParams.get('faultRedirect')).toBe(String(status));
      expect(finalResponse!.request().redirectedFrom()).not.toBeNull();
      expect(new URL(finalResponse!.request().redirectedFrom()!.url()).pathname).toBe('/staff');
      await expect(page.locator('body')).not.toContainText(OFFLINE_SHELL_HEADING);
      expect(
        proxy.history.some((r) => r.pathname === '/staff' && r.injectedStatus === status)
      ).toBe(true);
    }
  });

  test('Excluded routes (Owner, Login, API, static assets, cross-origin) never receive Staff fallback', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    await waitForControllingServiceWorker(page, proxyOrigin);

    // 1. Owner + 502 / 503 / 504 -> strictly network-only, NO Staff fallback
    for (const status of [502, 503, 504] as const) {
      proxy.clearFaults();
      proxy.clearHistory();
      const marker = `OWNER_UPSTREAM_${status}_PRESERVED`;
      proxy.setFault({
        pathname: '/owner',
        status,
        statusText: 'Upstream Error',
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!DOCTYPE html><html><body>${marker}</body></html>`,
      });

      const response = await page.goto(`${proxyOrigin}/owner`, {
        waitUntil: 'domcontentloaded',
      });
      expect(response?.status()).toBe(status);
      expect(response?.headers()[OFFLINE_SHELL_HEADER]).toBeUndefined();
      await expect(page.locator('body')).toContainText(marker);
      await expect(page.locator('body')).not.toContainText(OFFLINE_SHELL_HEADING);
      expect(
        proxy.history.some((r) => r.pathname === '/owner' && r.injectedStatus === status)
      ).toBe(true);
    }

    // 2. Login + 502 / 503 / 504 -> strictly network-only, NO Staff fallback
    for (const status of [502, 503, 504] as const) {
      proxy.clearFaults();
      proxy.clearHistory();
      const marker = `LOGIN_UPSTREAM_${status}_PRESERVED`;
      proxy.setFault({
        pathname: '/login',
        status,
        statusText: 'Upstream Error',
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!DOCTYPE html><html><body>${marker}</body></html>`,
      });

      const response = await page.goto(`${proxyOrigin}/login`, {
        waitUntil: 'domcontentloaded',
      });
      expect(response?.status()).toBe(status);
      expect(response?.headers()[OFFLINE_SHELL_HEADER]).toBeUndefined();
      await expect(page.locator('body')).toContainText(marker);
      await expect(page.locator('body')).not.toContainText(OFFLINE_SHELL_HEADING);
      expect(
        proxy.history.some((r) => r.pathname === '/login' && r.injectedStatus === status)
      ).toBe(true);
    }

    // Return to SW-controlled document to run in-page fetches for API, static assets, and cross-origin.
    proxy.clearFaults();
    await page.goto(`${proxyOrigin}/offline/staff`, { waitUntil: 'networkidle' });
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

    // 3. API + 502 / 503 / 504 -> NO Staff fallback
    for (const status of [502, 503, 504] as const) {
      proxy.clearFaults();
      proxy.clearHistory();
      const payload = JSON.stringify({ error: `api_upstream_${status}` });
      proxy.setFault({
        pathname: '/api/pos/health',
        status,
        statusText: 'Upstream API Error',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: payload,
      });

      const result = await page.evaluate(async () => {
        const res = await fetch('/api/pos/health', { cache: 'no-store' });
        return {
          status: res.status,
          offlineShellHeader: res.headers.get('x-everytime-offline-shell'),
          body: await res.text(),
        };
      });

      expect(result.status).toBe(status);
      expect(result.offlineShellHeader).toBeNull();
      expect(result.body).toBe(payload);
      expect(
        proxy.history.some((r) => r.pathname === '/api/pos/health' && r.injectedStatus === status)
      ).toBe(true);
    }

    // 4. Static asset + 502 / 503 / 504 -> NO Staff fallback and error response not cached
    for (const status of [502, 503, 504] as const) {
      proxy.clearFaults();
      proxy.clearHistory();
      const assetPath = `/_next/static/chunks/task31-probe-${status}.js`;
      const assetBody = `/* static_upstream_${status} */`;
      proxy.setFault({
        pathname: assetPath,
        status,
        statusText: 'Static Asset Error',
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
        body: assetBody,
      });

      const result = await page.evaluate(async (urlPath) => {
        const res = await fetch(urlPath, { cache: 'no-store' });
        const cacheNames = await caches.keys();
        let cachedInAnyBucket = false;
        for (const name of cacheNames) {
          const cache = await caches.open(name);
          const match = await cache.match(urlPath);
          if (match) cachedInAnyBucket = true;
        }
        return {
          status: res.status,
          offlineShellHeader: res.headers.get('x-everytime-offline-shell'),
          body: await res.text(),
          cachedInAnyBucket,
        };
      }, assetPath);

      expect(result.status).toBe(status);
      expect(result.offlineShellHeader).toBeNull();
      expect(result.body).toBe(assetBody);
      expect(result.cachedInAnyBucket).toBe(false);
      expect(
        proxy.history.some((r) => r.pathname === assetPath && r.injectedStatus === status)
      ).toBe(true);
    }

    // 5. Cross-origin request + 502 / 503 / 504 -> untouched by SW, original response preserved
    for (const status of [502, 503, 504] as const) {
      const hitsBefore = crossOriginServer.hits.length;
      const targetUrl = `${crossOrigin}/rest/v1/orders?status=${status}`;

      const result = await page.evaluate(async (url) => {
        const res = await fetch(url, { mode: 'cors', cache: 'no-store' });
        return {
          status: res.status,
          offlineShellHeader: res.headers.get('x-everytime-offline-shell'),
          body: await res.text(),
        };
      }, targetUrl);

      expect(result.status).toBe(status);
      expect(result.offlineShellHeader).toBeNull();
      expect(JSON.parse(result.body)).toEqual({
        source: 'cross-origin-upstream',
        pathname: '/rest/v1/orders',
        status,
      });
      expect(crossOriginServer.hits.length).toBe(hitsBefore + 1);
      expect(crossOriginServer.hits[crossOriginServer.hits.length - 1]).toEqual({
        pathname: '/rest/v1/orders',
        status,
      });
    }
  });

  test('Missing cached Staff shell preserves original 502/503/504 server error even while SW controls the page', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    await waitForControllingServiceWorker(page, proxyOrigin);

    // Evict `/offline/staff` from every shell cache bucket while keeping the active SW controller.
    const cacheEvictionState = await page.evaluate(async () => {
      const names = await caches.keys();
      for (const name of names) {
        if (name.startsWith('everytime-pos-shell-')) {
          const cache = await caches.open(name);
          await cache.delete('/offline/staff');
        }
      }

      const worker = navigator.serviceWorker.controller;
      if (!worker) throw new Error('Expected active controlling service worker');

      const status = await new Promise<SwStatusSnapshot>((resolve, reject) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => reject(new Error('SW GET_STATUS timed out')), 5_000);
        channel.port1.onmessage = (event) => {
          clearTimeout(timer);
          resolve(event.data as SwStatusSnapshot);
        };
        worker.postMessage({ type: 'GET_STATUS' }, [channel.port2]);
      });

      return {
        hasController: navigator.serviceWorker.controller !== null,
        shellCached: status.shellCached,
      };
    });

    expect(cacheEvictionState.hasController).toBe(true);
    expect(cacheEvictionState.shellCached).toBe(false);

    // With cached Staff shell missing, /staff + 502/503/504 must preserve the original server error.
    for (const status of [502, 503, 504] as const) {
      proxy.clearFaults();
      proxy.clearHistory();
      const marker = `MISSING_CACHE_ORIGINAL_${status}`;
      proxy.setFault({
        pathname: '/staff',
        status,
        statusText: 'Upstream Unavailable',
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!DOCTYPE html><html><body><p>${marker}</p></body></html>`,
      });

      const response = await page.goto(`${proxyOrigin}/staff`, {
        waitUntil: 'domcontentloaded',
      });

      expect(response, `/staff + ${status} without cached shell`).not.toBeNull();
      expect(response!.status()).toBe(status);
      expect(response!.headers()[OFFLINE_SHELL_HEADER]).toBeUndefined();
      await expect(page.locator('body')).toContainText(marker);
      await expect(page.locator('body')).not.toContainText(OFFLINE_SHELL_HEADING);
      expect(
        proxy.history.some((r) => r.pathname === '/staff' && r.injectedStatus === status)
      ).toBe(true);
    }
  });
});
