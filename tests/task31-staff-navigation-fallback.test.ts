import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { OFFLINE_SHELL_URL } from '@/lib/pwa/cachePolicy';

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const ORIGIN = 'http://localhost:3000';

// ---------------------------------------------------------------------------
// Staff Navigation Fallback Tests (Task 3.1 - Phase C)
// ---------------------------------------------------------------------------
// These tests verify that the service worker applies the offline fallback
// ONLY for eligible Staff document navigations receiving 502, 503, or 504.
// All other routes, statuses, and request types preserve their original response.
// ---------------------------------------------------------------------------

// Reuse the same harness pattern from phase31-pwa-sw.test.ts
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
      this.bodyBuffer = body;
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

describe('Task 3.1 — Staff Navigation Fallback (502/503/504 Only)', () => {
  const ORIGIN = 'http://localhost:3000';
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Helper to create a harness with proper offline shell precaching support
  function createTestHarness(
    fetchHandler: (req: SimulatedRequest) => Promise<SimulatedResponse>
  ) {
    // Wrap the fetch handler to provide proper offline shell and asset responses
    const wrappedHandler = async (req: SimulatedRequest) => {
      const pathname = new URL(req.url).pathname;

      // Provide the offline shell HTML for precaching
      if (pathname === OFFLINE_SHELL_URL) {
        return new SimulatedResponse(SAMPLE_SHELL_HTML, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }

      // Provide CSS referenced by the shell
      if (pathname === '/_next/static/css/shell-v1.css') {
        return new SimulatedResponse(SAMPLE_CSS, {
          status: 200,
          headers: { 'content-type': 'text/css' },
        });
      }

      // Provide JS chunks referenced by the shell
      if (pathname === '/_next/static/chunks/framework-v1.js') {
        return new SimulatedResponse('console.log("framework");', {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
        });
      }

      if (pathname === '/_next/static/chunks/offline-shell-v1.js') {
        return new SimulatedResponse('console.log("offline-shell");', {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
        });
      }

      // Provide font referenced by CSS
      if (pathname === '/_next/static/media/geist-latin.woff2') {
        return new SimulatedResponse('font-bytes', {
          status: 200,
          headers: { 'content-type': 'font/woff2' },
        });
      }

      // Provide manifest
      if (pathname === '/manifest.webmanifest') {
        return new SimulatedResponse('{"name":"Everytime Creamery POS"}', {
          status: 200,
          headers: { 'content-type': 'application/manifest+json' },
        });
      }

      // Provide icons
      if (pathname.startsWith('/icons/') || pathname === '/favicon.ico') {
        return new SimulatedResponse('icon-bytes', {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }

      // Delegate to the test-specific handler for other paths
      return fetchHandler(req);
    };

    return createSwHarness(wrappedHandler);
  }

  describe('eligible Staff document navigation — 502/503/504 fallback', () => {
    it('applies cached offline shell fallback for Staff navigation with 502 status', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBe('1');
      expect(await result.response?.text()).toContain('Offline Recovery Shell');
    });

    it('applies cached offline shell fallback for Staff navigation with 503 status', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Service Unavailable', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBe('1');
    });

    it('applies cached offline shell fallback for Staff navigation with 504 status', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Gateway Timeout', {
            status: 504,
            statusText: 'Gateway Timeout',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBe('1');
    });
  });

  describe('eligible Staff navigation — non-fallback statuses preserved', () => {
    it('preserves original 500 response for Staff navigation', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Internal Server Error', {
            status: 500,
            statusText: 'Internal Server Error',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(500);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBeNull();
      expect(await result.response?.text()).toBe('Internal Server Error');
    });

    it('preserves original 404 response for Staff navigation', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Not Found', {
            status: 404,
            statusText: 'Not Found',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(404);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBeNull();
    });

    it('preserves original 401 response for Staff navigation', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Unauthorized', {
            status: 401,
            statusText: 'Unauthorized',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(401);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBeNull();
    });

    it('preserves original 403 response for Staff navigation', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Forbidden', {
            status: 403,
            statusText: 'Forbidden',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(403);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBeNull();
    });

    it('preserves original 200 response for Staff navigation', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('<html><body>Live Staff POS</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBeNull();
      expect(await result.response?.text()).toContain('Live Staff POS');
    });

    it('preserves original redirect (302) for Staff navigation', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Moved', {
            status: 302,
            statusText: 'Found',
            headers: { location: '/login' },
            redirected: true,
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(302);
      expect(result.response?.redirected).toBe(true);
      expect(result.response?.headers.get('location')).toBe('/login');
    });
  });

  describe('excluded routes — never apply Staff fallback', () => {
    it('does not apply fallback for Owner navigation with 502', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/owner') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/owner', { mode: 'navigate' })
      );

      // Owner routes are network-only: not intercepted by SW
      expect(result.intercepted).toBe(false);
    });

    it('does not apply fallback for Owner navigation with 503', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/owner/dashboard') {
          return new SimulatedResponse('Service Unavailable', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/owner/dashboard', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(false);
    });

    it('does not apply fallback for Owner navigation with 504', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/owner') {
          return new SimulatedResponse('Gateway Timeout', {
            status: 504,
            statusText: 'Gateway Timeout',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/owner', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(false);
    });

    it('does not apply fallback for Login navigation with 502', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/login') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/login', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(false);
    });

    it('does not apply fallback for Login navigation with 503', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/login') {
          return new SimulatedResponse('Service Unavailable', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/login', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(false);
    });

    it('does not apply fallback for API request with 502', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/api/pos/health') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'application/json' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/api/pos/health')
      );

      // API requests are network-only
      expect(result.intercepted).toBe(false);
    });

    it('does not apply fallback for API request with 503', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/api/auth/staff/login') {
          return new SimulatedResponse('Service Unavailable', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'content-type': 'application/json' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/api/auth/staff/login', { method: 'POST' })
      );

      expect(result.intercepted).toBe(false);
    });

    it('does not apply fallback for JavaScript chunk request with 502', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/_next/static/chunks/main.js') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'application/javascript' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/_next/static/chunks/main.js')
      );

      // Static assets use cache-first strategy, not navigation fallback
      expect(result.intercepted).toBe(true);
      // But the response is the 502 from network, not the offline shell
      expect(result.response?.status).toBe(502);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBeNull();
    });

    it('serves cached static asset (icon) normally — no offline shell fallback for static assets', async () => {
      // This test verifies that static assets (like icons) use cache-first strategy
      // and are NOT subject to the Staff navigation 502/503/504 fallback.
      // The offline shell fallback only applies to Staff document navigations.
      const harness = createTestHarness(async (req) => {
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      // Icons are precached during install, so they serve from cache
      const result = await harness.dispatchFetch(
        new SimulatedRequest('/icons/icon-192.png')
      );

      // Static assets are intercepted and served from cache
      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      // Verify it's not the offline shell (no X-Everytime-Offline-Shell header)
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBeNull();
    });
  });

  describe('missing cached fallback — preserve original response', () => {
    it('preserves 502 response when cached Staff fallback is unavailable', async () => {
      // Use a harness that does NOT provide the offline shell for precaching
      const harness = createSwHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/html' },
          });
        }
        // Do NOT serve the offline shell - it's not cached
        return new SimulatedResponse('not found', { status: 404 });
      });

      // Install will fail because offline shell can't be precached, but that's OK
      // for this test - we're testing the scenario where the cache is unavailable
      await harness.dispatchLifecycle('install').catch(() => {});
      await harness.dispatchLifecycle('activate').catch(() => {});

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff', { mode: 'navigate' })
      );

      // Fallback unavailable: preserve original 502 response
      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(502);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBeNull();
    });
  });

  describe('cross-origin requests — preserve original behavior', () => {
    it('does not intercept cross-origin Supabase requests with 502', async () => {
      const harness = createTestHarness(async (req) => {
        return new SimulatedResponse('Server error', {
          status: 502,
          statusText: 'Bad Gateway',
        });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('https://guvdawwjgxwvdqqedvfy.supabase.co/rest/v1/orders')
      );

      // Cross-origin requests are network-only
      expect(result.intercepted).toBe(false);
    });

    it('does not intercept cross-origin requests with 503', async () => {
      const harness = createTestHarness(async (req) => {
        return new SimulatedResponse('Service Unavailable', {
          status: 503,
          statusText: 'Service Unavailable',
        });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('https://evil.example.com/_next/static/chunks/bad.js')
      );

      expect(result.intercepted).toBe(false);
    });
  });

  describe('route matching precision — Staff subroutes eligible, excluded routes not', () => {
    it('applies fallback for /staff/settings with 502', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/staff/settings') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/staff/settings', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(result.response?.headers.get('X-Everytime-Offline-Shell')).toBe('1');
    });

    it('does not apply fallback for /owner/settings with 502', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/owner/settings') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/owner/settings', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(false);
    });

    it('does not apply fallback for /login/staff with 502', async () => {
      const harness = createTestHarness(async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/login/staff') {
          return new SimulatedResponse('Server error', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/html' },
          });
        }
        return new SimulatedResponse('not found', { status: 404 });
      });

      await harness.dispatchLifecycle('install');
      await harness.dispatchLifecycle('activate');

      const result = await harness.dispatchFetch(
        new SimulatedRequest('/login/staff', { mode: 'navigate' })
      );

      expect(result.intercepted).toBe(false);
    });
  });
});
