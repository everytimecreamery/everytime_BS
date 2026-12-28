import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import manifest from '@/app/manifest';
import { config as middlewareConfig } from '@/middleware';
import {
  ACTIVE_CACHE_NAMES,
  CACHE_NAME_PREFIX,
  OFFLINE_SHELL_URL,
  SHELL_CACHE_NAME,
  STATIC_CACHE_NAME,
  SW_CACHE_VERSION,
  SW_SCRIPT_URL,
  classifySwFetchAction,
  extractApprovedStaticAssetsFromText,
  isAllowedStaticAssetPath,
  isCacheableResponse,
  isNetworkOnlyRequest,
  isObsoleteAppCacheName,
} from '@/lib/pwa/cachePolicy';
import {
  applyWaitingServiceWorkerUpdate,
  registerPosServiceWorker,
} from '@/lib/pwa/serviceWorkerClient';

// ---------------------------------------------------------------------------
// Faithful in-memory ServiceWorkerGlobalScope harness to execute `public/sw.js`
// ---------------------------------------------------------------------------
interface SimulatedResponseInit {
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  type?: ResponseType;
  redirected?: boolean;
}

class SimulatedResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly type: ResponseType;
  readonly redirected: boolean;
  readonly ok: boolean;
  private readonly bodyBuffer: Uint8Array;

  constructor(body: string | Uint8Array | ArrayBuffer, init: SimulatedResponseInit = {}) {
    this.status = init.status ?? 200;
    this.statusText = init.statusText ?? 'OK';
    this.headers = new Headers(init.headers ?? {});
    this.type = init.type ?? 'basic';
    this.redirected = Boolean(init.redirected);
    this.ok = this.status >= 200 && this.status < 300;
    if (typeof body === 'string') {
      this.bodyBuffer = new TextEncoder().encode(body);
    } else if (body instanceof Uint8Array) {
      this.bodyBuffer = new Uint8Array(body);
    } else {
      this.bodyBuffer = new Uint8Array(body);
    }
  }

  clone(): SimulatedResponse {
    const headerRecord: Record<string, string> = {};
    this.headers.forEach((value, key) => {
      headerRecord[key] = value;
    });
    return new SimulatedResponse(new Uint8Array(this.bodyBuffer), {
      status: this.status,
      statusText: this.statusText,
      headers: headerRecord,
      type: this.type,
      redirected: this.redirected,
    });
  }

  async text(): Promise<string> {
    return new TextDecoder().decode(this.bodyBuffer);
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return this.bodyBuffer.slice().buffer;
  }
}

class SimulatedRequest {
  readonly url: string;
  readonly method: string;
  readonly mode: string;
  readonly credentials: string;
  readonly cache: string;
  readonly headers: Headers;

  constructor(
    input: string | SimulatedRequest,
    init: {
      method?: string;
      mode?: string;
      credentials?: string;
      cache?: string;
      headers?: Record<string, string> | Headers;
    } = {}
  ) {
    if (typeof input === 'string') {
      this.url = new URL(input, 'http://localhost:3000').toString();
      this.method = (init.method || 'GET').toUpperCase();
      this.mode = init.mode || 'cors';
      this.credentials = init.credentials || 'same-origin';
      this.cache = init.cache || 'default';
      this.headers = new Headers(init.headers);
    } else {
      this.url = input.url;
      this.method = (init.method || input.method).toUpperCase();
      this.mode = init.mode || input.mode;
      this.credentials = init.credentials || input.credentials;
      this.cache = init.cache || input.cache;
      this.headers = new Headers(init.headers || input.headers);
    }
  }
}

class SimulatedCache {
  readonly entries = new Map<string, SimulatedResponse>();
  private readonly origin: string;

  constructor(origin: string) {
    this.origin = origin;
  }

  private normalizeKey(req: string | SimulatedRequest): string {
    const raw = typeof req === 'string' ? req : req.url;
    return new URL(raw, this.origin).toString();
  }

  async put(req: string | SimulatedRequest, res: SimulatedResponse): Promise<void> {
    this.entries.set(this.normalizeKey(req), res.clone());
  }

  async match(req: string | SimulatedRequest): Promise<SimulatedResponse | undefined> {
    const found = this.entries.get(this.normalizeKey(req));
    return found ? found.clone() : undefined;
  }

  async keys(): Promise<SimulatedRequest[]> {
    return Array.from(this.entries.keys()).map((u) => new SimulatedRequest(u));
  }
}

class SimulatedCacheStorage {
  readonly buckets = new Map<string, SimulatedCache>();
  private readonly origin: string;

  constructor(origin: string) {
    this.origin = origin;
  }

  async open(name: string): Promise<SimulatedCache> {
    let bucket = this.buckets.get(name);
    if (!bucket) {
      bucket = new SimulatedCache(this.origin);
      this.buckets.set(name, bucket);
    }
    return bucket;
  }

  async keys(): Promise<string[]> {
    return Array.from(this.buckets.keys());
  }

  async delete(name: string): Promise<boolean> {
    return this.buckets.delete(name);
  }
}

function createSwHarness(
  fetchHandler: (req: SimulatedRequest) => Promise<SimulatedResponse>,
  origin = 'http://localhost:3000'
) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const caches = new SimulatedCacheStorage(origin);
  const skipWaiting = vi.fn(async () => undefined);
  const clientsClaim = vi.fn(async () => undefined);
  const fetchSpy = vi.fn(async (input: string | SimulatedRequest, init?: Record<string, unknown>) => {
    const req =
      input instanceof SimulatedRequest
        ? input
        : new SimulatedRequest(input, init as never);
    return fetchHandler(req);
  });

  const selfObj: Record<string, unknown> = {
    location: new URL(`${origin}/sw.js`),
    caches,
    fetch: fetchSpy,
    Request: SimulatedRequest,
    Response: SimulatedResponse,
    Headers,
    URL,
    skipWaiting,
    clients: {
      claim: clientsClaim,
    },
    addEventListener(type: string, cb: (event: unknown) => void) {
      const list = listeners.get(type) || [];
      list.push(cb);
      listeners.set(type, list);
    },
  };
  selfObj.self = selfObj;

  const swPath = path.resolve(process.cwd(), 'public/sw.js');
  const swSource = fs.readFileSync(swPath, 'utf8');
  vm.runInNewContext(swSource, selfObj, { filename: 'public/sw.js' });

  async function dispatchLifecycle(type: 'install' | 'activate') {
    const promises: Promise<unknown>[] = [];
    const cbs = listeners.get(type) || [];
    for (const cb of cbs) {
      cb({
        waitUntil(p: Promise<unknown>) {
          promises.push(p);
        },
      });
    }
    await Promise.all(promises);
  }

  async function dispatchFetch(req: SimulatedRequest): Promise<{
    intercepted: boolean;
    response?: SimulatedResponse;
  }> {
    let responsePromise: Promise<SimulatedResponse> | null = null;
    const cbs = listeners.get('fetch') || [];
    for (const cb of cbs) {
      cb({
        request: req,
        respondWith(p: Promise<SimulatedResponse> | SimulatedResponse) {
          responsePromise = Promise.resolve(p);
        },
      });
    }
    if (!responsePromise) {
      return { intercepted: false };
    }
    return { intercepted: true, response: await responsePromise };
  }

  async function dispatchMessage<T = unknown>(data: Record<string, unknown>): Promise<T | undefined> {
    let reply: T | undefined;
    const promises: Promise<unknown>[] = [];
    const cbs = listeners.get('message') || [];
    for (const cb of cbs) {
      cb({
        data,
        ports: [
          {
            postMessage(payload: T) {
              reply = payload;
            },
          },
        ],
        waitUntil(p: Promise<unknown>) {
          promises.push(p);
        },
      });
    }
    await Promise.all(promises);
    return reply;
  }

  return {
    caches,
    fetchSpy,
    skipWaiting,
    clientsClaim,
    dispatchLifecycle,
    dispatchFetch,
    dispatchMessage,
  };
}

describe('Phase 3.1 — PWA Manifest, Service Worker, Cache Policy & Security', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Manifest, Icons & Middleware Boundaries', () => {
    it('exports a valid Next.js PWA manifest targeting /staff with real icon files on disk', () => {
      const m = manifest();
      expect(m.name).toBe('Everytime Creamery POS');
      expect(m.start_url).toBe('/staff');
      expect(m.scope).toBe('/');
      expect(m.display).toBe('standalone');
      expect(m.background_color).toBe('#F9F7DC');
      expect(m.theme_color).toBe('#C43C1E');
      expect(Array.isArray(m.icons)).toBe(true);
      expect((m.icons || []).length).toBeGreaterThanOrEqual(3);

      for (const icon of m.icons || []) {
        const diskPath = path.resolve(process.cwd(), 'public', icon.src.replace(/^\//, ''));
        expect(fs.existsSync(diskPath)).toBe(true);
      }
      expect(
        fs.existsSync(path.resolve(process.cwd(), 'public/icons/apple-touch-icon.png'))
      ).toBe(true);
    });

    it('keeps /staff, /owner, /api/owner, and /login matched by middleware while allowing sw.js, manifest.webmanifest, and exact /offline/staff', () => {
      const pattern = middlewareConfig.matcher[0];
      const regex = new RegExp(`^${pattern}$`);

      // Protected routes MUST still match middleware
      expect(regex.test('/staff')).toBe(true);
      expect(regex.test('/staff/settings')).toBe(true);
      expect(regex.test('/owner')).toBe(true);
      expect(regex.test('/owner/login')).toBe(true);
      expect(regex.test('/api/owner/billing-stream')).toBe(true);
      expect(regex.test('/login')).toBe(true);
      expect(regex.test('/offline/staff/other')).toBe(true);

      // Static PWA assets & exact anonymous offline shell bypass auth middleware
      expect(regex.test('/sw.js')).toBe(false);
      expect(regex.test('/manifest.webmanifest')).toBe(false);
      expect(regex.test('/offline/staff')).toBe(false);
    });
  });

  describe('2. Cache Policy & Strict Network-Only Security Rules', () => {
    const ORIGIN = 'http://localhost:3000';

    it('strictly allows only approved versioned static assets, manifest, favicon, and icons', () => {
      expect(isAllowedStaticAssetPath('/_next/static/chunks/app-123.js')).toBe(true);
      expect(isAllowedStaticAssetPath('/_next/static/css/main-abc.css')).toBe(true);
      expect(isAllowedStaticAssetPath('/_next/static/media/geist.woff2')).toBe(true);
      expect(isAllowedStaticAssetPath('/manifest.webmanifest')).toBe(true);
      expect(isAllowedStaticAssetPath('/icons/icon-192.png')).toBe(true);
      expect(isAllowedStaticAssetPath('/favicon.ico')).toBe(true);

      // Disallowed paths (no catch-all caching!)
      expect(isAllowedStaticAssetPath('/sw.js')).toBe(false);
      expect(isAllowedStaticAssetPath('/staff')).toBe(false);
      expect(isAllowedStaticAssetPath('/owner')).toBe(false);
      expect(isAllowedStaticAssetPath('/api/pos/health')).toBe(false);
      expect(isAllowedStaticAssetPath('/_next/static/chunks/main.hot-update.js')).toBe(false);
      expect(isAllowedStaticAssetPath('/_next/static/../../etc/passwd')).toBe(false);
      expect(isAllowedStaticAssetPath('/arbitrary-page')).toBe(false);
    });

    it('keeps auth, Supabase, private APIs, Server Actions, RSC, Owner routes, and payment calls strictly NETWORK_ONLY', () => {
      const mustBeNetworkOnly = [
        // Auth & API endpoints
        { url: `${ORIGIN}/api/auth/staff/login`, method: 'POST' },
        { url: `${ORIGIN}/api/auth/staff/logout`, method: 'POST' },
        { url: `${ORIGIN}/api/pos/health`, method: 'GET' },
        { url: `${ORIGIN}/api/owner/billing-stream`, method: 'GET' },
        // Server Action (Next-Action POST)
        {
          url: `${ORIGIN}/staff`,
          method: 'POST',
          headers: { 'next-action': 'deadbeef1234' },
        },
        // RSC flight data
        {
          url: `${ORIGIN}/staff?_rsc=abc12`,
          method: 'GET',
          headers: { rsc: '1' },
        },
        // Authorization header present
        {
          url: `${ORIGIN}/_next/static/chunks/app.js`,
          method: 'GET',
          headers: { authorization: 'Bearer secret-jwt-token' },
        },
        // Cross-origin Supabase Auth, REST, Realtime, Storage
        { url: 'https://guvdawwjgxwvdqqedvfy.supabase.co/auth/v1/token', method: 'POST' },
        { url: 'https://guvdawwjgxwvdqqedvfy.supabase.co/rest/v1/orders', method: 'GET' },
        { url: 'https://guvdawwjgxwvdqqedvfy.supabase.co/realtime/v1/websocket', method: 'GET' },
        { url: 'https://guvdawwjgxwvdqqedvfy.supabase.co/storage/v1/object/public/x', method: 'GET' },
        { url: 'http://127.0.0.1:54321/rest/v1/payments', method: 'GET' },
        // Same-origin proxied Supabase paths
        { url: `${ORIGIN}/auth/v1/user`, method: 'GET' },
        { url: `${ORIGIN}/rest/v1/orders`, method: 'GET' },
        { url: `${ORIGIN}/realtime/v1/connect`, method: 'GET' },
        { url: `${ORIGIN}/storage/v1/object/receipts/1`, method: 'GET' },
        // Owner Portal & Login routes (strictly online & authenticated)
        { url: `${ORIGIN}/owner`, method: 'GET', mode: 'navigate' },
        { url: `${ORIGIN}/owner/login`, method: 'GET', mode: 'navigate' },
        { url: `${ORIGIN}/login`, method: 'GET', mode: 'navigate' },
      ];

      for (const req of mustBeNetworkOnly) {
        expect(isNetworkOnlyRequest({ ...req, origin: ORIGIN })).toBe(true);
        expect(classifySwFetchAction({ ...req, origin: ORIGIN })).toBe('NETWORK_ONLY');
      }
    });

    it('rejects responses with Set-Cookie, Authorization, private/no-store Cache-Control, redirects, or wrong content type', () => {
      expect(
        isCacheableResponse(
          new SimulatedResponse('console.log(1)', {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          }) as unknown as Response
        )
      ).toBe(true);

      expect(
        isCacheableResponse(
          new SimulatedResponse('console.log(1)', {
            status: 200,
            headers: {
              'content-type': 'application/javascript',
              'set-cookie': 'staff_session=secret; HttpOnly',
            },
          }) as unknown as Response
        )
      ).toBe(false);

      expect(
        isCacheableResponse(
          new SimulatedResponse('console.log(1)', {
            status: 200,
            headers: {
              'content-type': 'application/javascript',
              'cache-control': 'private, no-store',
            },
          }) as unknown as Response
        )
      ).toBe(false);

      expect(
        isCacheableResponse(
          new SimulatedResponse('<html>login</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }) as unknown as Response,
          { expectHtml: false }
        )
      ).toBe(false);

      expect(
        isCacheableResponse(
          new SimulatedResponse('<html>ok</html>', {
            status: 200,
            redirected: true,
            headers: { 'content-type': 'text/html' },
          }) as unknown as Response,
          { expectHtml: true }
        )
      ).toBe(false);

      // Anonymous /offline/staff HTML allows Next.js dev `no-store` (when non-private & cookie-free),
      // while still rejecting `private` or `Set-Cookie`.
      expect(
        isCacheableResponse(
          new SimulatedResponse('<html>shell</html>', {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
            },
          }) as unknown as Response,
          { expectHtml: true }
        )
      ).toBe(true);

      expect(
        isCacheableResponse(
          new SimulatedResponse('<html>private</html>', {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'private, no-store',
            },
          }) as unknown as Response,
          { expectHtml: true }
        )
      ).toBe(false);
    });

    it('extracts approved Next.js static assets from HTML/CSS and identifies obsolete cache names', () => {
      const sampleHtml = `
        <html>
          <head>
            <link rel="stylesheet" href="/_next/static/css/app-999.css" />
            <script src="/_next/static/chunks/webpack-111.js"></script>
            <script>self.__next_f.push(["/_next/static/chunks/page-222.js","/api/secret"])</script>
          </head>
        </html>
      `;
      const assets = extractApprovedStaticAssetsFromText(sampleHtml, ORIGIN);
      expect(assets).toContain('/_next/static/css/app-999.css');
      expect(assets).toContain('/_next/static/chunks/webpack-111.js');
      expect(assets).toContain('/_next/static/chunks/page-222.js');
      expect(assets.some((a) => a.includes('/api/'))).toBe(false);

      expect(isObsoleteAppCacheName(`${CACHE_NAME_PREFIX}shell-old-v0`)).toBe(true);
      expect(isObsoleteAppCacheName(`${CACHE_NAME_PREFIX}static-old-v0`)).toBe(true);
      expect(isObsoleteAppCacheName(SHELL_CACHE_NAME)).toBe(false);
      expect(isObsoleteAppCacheName(STATIC_CACHE_NAME)).toBe(false);
      expect(isObsoleteAppCacheName('unrelated-third-party-cache')).toBe(false);
    });
  });

  describe('3. Actual public/sw.js Execution: Install, Activate, Cleanup, Fallback & Security', () => {
    const SAMPLE_SHELL_HTML = `<!DOCTYPE html>
      <html>
        <head>
          <link rel="stylesheet" href="/_next/static/css/shell-v1.css" />
          <script src="/_next/static/chunks/framework-v1.js"></script>
          <script src="/_next/static/chunks/offline-shell-v1.js"></script>
        </head>
        <body><div>Offline Recovery Shell</div></body>
      </html>`;

    const SAMPLE_CSS = `@font-face { font-family: 'Geist'; src: url(/_next/static/media/geist-latin.woff2) format('woff2'); }`;

    function buildOnlineFetchMock(overrides?: { failAsset?: string; offlineMode?: boolean }) {
      return async (req: SimulatedRequest): Promise<SimulatedResponse> => {
        if (overrides?.offlineMode) {
          throw new TypeError('Failed to fetch: network disconnected');
        }
        const pathname = new URL(req.url).pathname;
        if (overrides?.failAsset && pathname === overrides.failAsset) {
          throw new TypeError(`Network error fetching ${pathname}`);
        }
        if (pathname === OFFLINE_SHELL_URL) {
          expect(req.credentials).toBe('omit');
          return new SimulatedResponse(SAMPLE_SHELL_HTML, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (pathname === '/_next/static/css/shell-v1.css') {
          return new SimulatedResponse(SAMPLE_CSS, {
            status: 200,
            headers: { 'content-type': 'text/css' },
          });
        }
        if (pathname.endsWith('.js')) {
          return new SimulatedResponse('console.log("chunk");', {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        if (pathname.endsWith('.woff2')) {
          return new SimulatedResponse('font-bytes', {
            status: 200,
            headers: { 'content-type': 'font/woff2' },
          });
        }
        if (pathname === '/manifest.webmanifest') {
          return new SimulatedResponse('{"name":"Everytime Creamery POS"}', {
            status: 200,
            headers: { 'content-type': 'application/manifest+json' },
          });
        }
        if (pathname.startsWith('/icons/') || pathname === '/favicon.ico') {
          return new SimulatedResponse('icon-bytes', {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        if (pathname === '/staff') {
          return new SimulatedResponse('<html><body>Live Authenticated Staff POS for Rohan</body></html>', {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'private, no-store',
            },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      };
    }

    it('installs atomically without auto-skipWaiting, caches versioned shell + JS/CSS/fonts, and cleans only obsolete caches on activate', async () => {
      const harness = createSwHarness(buildOnlineFetchMock());

      // Seed an obsolete app cache and an unrelated cache before activation
      await harness.caches.open(`${CACHE_NAME_PREFIX}shell-2026-11-01-v0`);
      await harness.caches.open(`${CACHE_NAME_PREFIX}static-2026-11-01-v0`);
      await harness.caches.open('unrelated-cache-preserve');

      await harness.dispatchLifecycle('install');

      // Must NOT auto-call skipWaiting during install (prevents interrupting active checkout)
      expect(harness.skipWaiting).not.toHaveBeenCalled();

      // Shell & all discovered static assets + CSS font cached atomically
      const shellBucket = harness.caches.buckets.get(SHELL_CACHE_NAME)!;
      const staticBucket = harness.caches.buckets.get(STATIC_CACHE_NAME)!;
      expect(shellBucket.entries.has('http://localhost:3000/offline/staff')).toBe(true);
      expect(staticBucket.entries.has('http://localhost:3000/_next/static/css/shell-v1.css')).toBe(true);
      expect(staticBucket.entries.has('http://localhost:3000/_next/static/chunks/framework-v1.js')).toBe(true);
      expect(staticBucket.entries.has('http://localhost:3000/_next/static/chunks/offline-shell-v1.js')).toBe(true);
      expect(staticBucket.entries.has('http://localhost:3000/_next/static/media/geist-latin.woff2')).toBe(true);
      expect(staticBucket.entries.has('http://localhost:3000/manifest.webmanifest')).toBe(true);

      // Obsolete caches are NOT deleted until activate runs
      expect(harness.caches.buckets.has(`${CACHE_NAME_PREFIX}shell-2026-11-01-v0`)).toBe(true);

      await harness.dispatchLifecycle('activate');

      // Obsolete app caches deleted, current caches & unrelated cache preserved
      expect(harness.caches.buckets.has(`${CACHE_NAME_PREFIX}shell-2026-11-01-v0`)).toBe(false);
      expect(harness.caches.buckets.has(`${CACHE_NAME_PREFIX}static-2026-11-01-v0`)).toBe(false);
      expect(harness.caches.buckets.has(SHELL_CACHE_NAME)).toBe(true);
      expect(harness.caches.buckets.has(STATIC_CACHE_NAME)).toBe(true);
      expect(harness.caches.buckets.has('unrelated-cache-preserve')).toBe(true);
      expect(harness.clientsClaim).toHaveBeenCalledTimes(1);

      const status = await harness.dispatchMessage<{
        version: string;
        shellCached: boolean;
        staticAssetCount: number;
        cacheNames: string[];
      }>({ type: 'GET_STATUS' });
      expect(status?.version).toBe(SW_CACHE_VERSION);
      expect(status?.shellCached).toBe(true);
      expect(status?.staticAssetCount).toBeGreaterThanOrEqual(5);
      expect(status?.cacheNames).toEqual(expect.arrayContaining([...ACTIVE_CACHE_NAMES]));
    });

    it('aborts install cleanly without committing mismatched HTML when a critical JS chunk fails to cache', async () => {
      const harness = createSwHarness(
        buildOnlineFetchMock({ failAsset: '/_next/static/chunks/offline-shell-v1.js' })
      );

      await expect(harness.dispatchLifecycle('install')).rejects.toThrow();

      // Offline shell HTML must NOT have been committed if its required JS chunk failed
      const shellBucket = harness.caches.buckets.get(SHELL_CACHE_NAME);
      expect(shellBucket?.entries.has('http://localhost:3000/offline/staff')).toBeFalsy();
    });

    it('never caches authenticated /staff HTML online, serves cached anonymous /offline/staff on cold offline /staff navigation, and never provides offline fallback for /owner', async () => {
      let offline = false;
      const harness = createSwHarness(async (req) => {
        return buildOnlineFetchMock({ offlineMode: offline })(req);
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      // 1. Online navigation to /staff returns live authenticated HTML and NEVER caches it
      const onlineStaffRes = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );
      expect(onlineStaffRes.intercepted).toBe(true);
      expect(await onlineStaffRes.response?.text()).toContain('Live Authenticated Staff POS for Rohan');

      // Confirm authenticated /staff HTML is absent from EVERY cache bucket
      for (const bucket of harness.caches.buckets.values()) {
        expect(bucket.entries.has('http://localhost:3000/staff')).toBe(false);
        for (const cachedRes of bucket.entries.values()) {
          expect(await cachedRes.text()).not.toContain('Live Authenticated Staff POS for Rohan');
        }
      }

      // 2. Disconnect network -> direct navigation to /staff returns cached anonymous offline shell
      offline = true;
      const offlineStaffRes = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );
      expect(offlineStaffRes.intercepted).toBe(true);
      expect(offlineStaffRes.response?.status).toBe(200);
      expect(offlineStaffRes.response?.headers.get('X-Everytime-Offline-Shell')).toBe('1');
      expect(await offlineStaffRes.response?.text()).toContain('Offline Recovery Shell');

      // 3. Cached JS/CSS assets continue to serve offline from versioned static cache
      const offlineChunkRes = await harness.dispatchFetch(
        new SimulatedRequest('/_next/static/chunks/offline-shell-v1.js')
      );
      expect(offlineChunkRes.intercepted).toBe(true);
      expect(offlineChunkRes.response?.status).toBe(200);

      // 4. Owner Portal & sensitive routes remain strictly NOT intercepted (zero offline bypass!)
      const ownerNav = await harness.dispatchFetch(
        new SimulatedRequest('/owner', { mode: 'navigate' })
      );
      expect(ownerNav.intercepted).toBe(false);

      const ownerApi = await harness.dispatchFetch(
        new SimulatedRequest('/api/owner/billing-stream')
      );
      expect(ownerApi.intercepted).toBe(false);

      const posHealth = await harness.dispatchFetch(
        new SimulatedRequest('/api/pos/health')
      );
      expect(posHealth.intercepted).toBe(false);

      const serverAction = await harness.dispatchFetch(
        new SimulatedRequest('/staff', {
          method: 'POST',
          headers: { 'next-action': 'complete_pos_checkout_action' },
        })
      );
      expect(serverAction.intercepted).toBe(false);

      const supabaseCall = await harness.dispatchFetch(
        new SimulatedRequest('https://guvdawwjgxwvdqqedvfy.supabase.co/rest/v1/orders')
      );
      expect(supabaseCall.intercepted).toBe(false);
    });

    it('rejects non-allowlisted URLs in CACHE_STATIC_ASSETS message and activates updates only on explicit SKIP_WAITING', async () => {
      const harness = createSwHarness(buildOnlineFetchMock());
      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const msgRes = await harness.dispatchMessage<{
        ok: boolean;
        cachedCount: number;
        rejectedCount: number;
      }>({
        type: 'CACHE_STATIC_ASSETS',
        urls: [
          '/api/pos/health',
          '/api/auth/staff/login',
          '/owner',
          '/staff',
          'https://evil.example.com/_next/static/chunks/bad.js',
          '/_next/static/chunks/extra-lazy-chunk.js',
        ],
      });

      expect(msgRes?.ok).toBe(true);
      expect(msgRes?.rejectedCount).toBe(5);
      expect(msgRes?.cachedCount).toBe(1);

      const staticBucket = harness.caches.buckets.get(STATIC_CACHE_NAME)!;
      expect(staticBucket.entries.has('http://localhost:3000/_next/static/chunks/extra-lazy-chunk.js')).toBe(true);
      expect(staticBucket.entries.has('http://localhost:3000/api/pos/health')).toBe(false);
      expect(staticBucket.entries.has('http://localhost:3000/owner')).toBe(false);
      expect(staticBucket.entries.has('http://localhost:3000/staff')).toBe(false);

      expect(harness.skipWaiting).not.toHaveBeenCalled();
      const skipReply = await harness.dispatchMessage<{ ok: boolean }>({
        type: 'SKIP_WAITING',
      });
      expect(skipReply?.ok).toBe(true);
      expect(harness.skipWaiting).toHaveBeenCalledTimes(1);
    });

    it('direct /offline/staff online refresh updates cached HTML atomically only after its referenced versioned static assets succeed', async () => {
      const SAMPLE_SHELL_HTML_V2 = `<!DOCTYPE html>
        <html>
          <head>
            <link rel="stylesheet" href="/_next/static/css/shell-v2.css" />
            <script src="/_next/static/chunks/framework-v2.js"></script>
            <script src="/_next/static/chunks/offline-shell-v2.js"></script>
          </head>
          <body><div>Offline Recovery Shell V2</div></body>
        </html>`;
      const SAMPLE_CSS_V2 = `@font-face { font-family: 'Geist'; src: url(/_next/static/media/geist-v2.woff2) format('woff2'); }`;

      let serveV2 = false;
      let failV2Chunk = false;

      const harness = createSwHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (serveV2 && pathname === OFFLINE_SHELL_URL) {
          expect(req.credentials).toBe('omit');
          return new SimulatedResponse(SAMPLE_SHELL_HTML_V2, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (failV2Chunk && pathname === '/_next/static/chunks/offline-shell-v2.js') {
          throw new TypeError('Chunk 503 during deployment rollout');
        }
        if (pathname === '/_next/static/css/shell-v2.css') {
          return new SimulatedResponse(SAMPLE_CSS_V2, {
            status: 200,
            headers: { 'content-type': 'text/css' },
          });
        }
        return buildOnlineFetchMock()(req);
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const shellBucket = harness.caches.buckets.get(SHELL_CACHE_NAME)!;
      const staticBucket = harness.caches.buckets.get(STATIC_CACHE_NAME)!;
      expect(
        await shellBucket.entries.get('http://localhost:3000/offline/staff')?.text()
      ).toContain('Offline Recovery Shell');

      // Case A: Direct /offline/staff refresh returns V2 HTML, but a required V2 JS chunk fails
      // -> Previously intact V1 cached shell HTML MUST NOT be overwritten!
      serveV2 = true;
      failV2Chunk = true;
      const partialRes = await harness.dispatchFetch(
        new SimulatedRequest(OFFLINE_SHELL_URL, { mode: 'navigate' })
      );
      expect(partialRes.intercepted).toBe(true);
      expect(partialRes.response?.status).toBe(200);
      expect(
        await shellBucket.entries.get('http://localhost:3000/offline/staff')?.text()
      ).not.toContain('Offline Recovery Shell V2');

      // Case B: Direct /offline/staff refresh returns V2 HTML and all referenced V2 assets succeed
      // -> V2 JS, CSS, font, and V2 shell HTML are committed atomically together!
      failV2Chunk = false;
      const cleanRes = await harness.dispatchFetch(
        new SimulatedRequest(OFFLINE_SHELL_URL, { mode: 'navigate' })
      );
      expect(cleanRes.intercepted).toBe(true);
      expect(cleanRes.response?.status).toBe(200);
      expect(
        await shellBucket.entries.get('http://localhost:3000/offline/staff')?.text()
      ).toContain('Offline Recovery Shell V2');
      expect(
        staticBucket.entries.has('http://localhost:3000/_next/static/css/shell-v2.css')
      ).toBe(true);
      expect(
        staticBucket.entries.has('http://localhost:3000/_next/static/chunks/framework-v2.js')
      ).toBe(true);
      expect(
        staticBucket.entries.has('http://localhost:3000/_next/static/chunks/offline-shell-v2.js')
      ).toBe(true);
      expect(
        staticBucket.entries.has('http://localhost:3000/_next/static/media/geist-v2.woff2')
      ).toBe(true);
    });
  });

  describe('4. Client Registration & Checkout-Safe Update Deferral', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
    });

    it('registers /sw.js with root scope and updateViaCache=none', async () => {
      const registerMock = vi.fn(async () => ({ scope: '/' } as ServiceWorkerRegistration));
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: { register: registerMock },
      });

      const res = await registerPosServiceWorker();
      expect(res.ok).toBe(true);
      expect(registerMock).toHaveBeenCalledWith(SW_SCRIPT_URL, {
        scope: '/',
        updateViaCache: 'none',
      });
    });

    it('refuses to apply a waiting SW update while payment checkout is active, and applies it once checkout ends', async () => {
      const postMessageMock = vi.fn((_msg: unknown, ports?: MessagePort[]) => {
        ports?.[0]?.postMessage({ ok: true });
      });
      const fakeRegistration = {
        waiting: {
          postMessage: postMessageMock,
        },
      } as unknown as ServiceWorkerRegistration;

      // Active payment checkout -> MUST defer and never message waiting worker
      const deferred = await applyWaitingServiceWorkerUpdate(fakeRegistration, {
        isCheckoutActive: true,
      });
      expect(deferred.applied).toBe(false);
      expect(deferred.deferred).toBe(true);
      expect(postMessageMock).not.toHaveBeenCalled();

      // Outside checkout -> posts explicit SKIP_WAITING
      const applied = await applyWaitingServiceWorkerUpdate(fakeRegistration, {
        isCheckoutActive: false,
      });
      expect(applied.applied).toBe(true);
      expect(applied.deferred).toBe(false);
      expect(postMessageMock).toHaveBeenCalledWith(
        { type: 'SKIP_WAITING' },
        expect.any(Array)
      );
    });
  });
});
