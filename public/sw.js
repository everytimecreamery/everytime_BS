/* eslint-disable no-restricted-globals */
/**
 * Everytime Creamery POS — Production Service Worker (Phase 3.1)
 *
 * Security & Reliability Invariants:
 * 1. Explicit versioned caches (`everytime-pos-shell-<ver>`, `everytime-pos-static-<ver>`).
 * 2. Strict allowlist ONLY — zero catch-all caching.
 * 3. NEVER caches authentication responses, Supabase Auth/REST/Realtime/Storage,
 *    private API routes, Server Actions, payment requests, cookies, JWTs, or
 *    authenticated `/staff` or `/owner` HTML documents.
 * 4. Precaches the anonymous, non-sensitive `/offline/staff` shell using
 *    `credentials: 'omit'` together with its exact versioned `/_next/static/*`
 *    JS, CSS, and font assets so cached HTML and chunks cannot mismatch.
 * 5. Serves `/offline/staff` as a safe offline fallback ONLY when direct navigation
 *    to `/staff` fails due to network unavailability.
 * 6. Owner Portal (`/owner`, `/owner/*`, `/api/owner/*`) remains strictly network-only
 *    with zero offline fallback or authentication bypass.
 * 7. Never calls `skipWaiting()` automatically during install so active checkouts
 *    are never interrupted. Updates activate only after explicit user confirmation
 *    via `{ type: 'SKIP_WAITING' }` or when all tabs close.
 * 8. Never deletes or modifies IndexedDB (`everytime_pos_offline_db`).
 */

const SW_CACHE_VERSION = '2026-12-08-v1';
const CACHE_NAME_PREFIX = 'everytime-pos-';
const SHELL_CACHE_NAME = `${CACHE_NAME_PREFIX}shell-${SW_CACHE_VERSION}`;
const STATIC_CACHE_NAME = `${CACHE_NAME_PREFIX}static-${SW_CACHE_VERSION}`;
const ACTIVE_CACHE_NAMES = [SHELL_CACHE_NAME, STATIC_CACHE_NAME];

const OFFLINE_SHELL_URL = '/offline/staff';
const SW_SCRIPT_URL = '/sw.js';

const CORE_PRECACHE_STATIC_URLS = [
  '/manifest.webmanifest',
  '/favicon.ico',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/icon.svg',
];

const EXACT_ALLOWED_STATIC_PATHS = new Set([
  '/manifest.webmanifest',
  '/favicon.ico',
]);

const ALLOWED_STATIC_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.woff2',
  '.woff',
  '.ttf',
  '.otf',
  '.svg',
  '.png',
  '.webp',
  '.ico',
]);

const ALLOWED_ICON_EXTENSIONS = new Set(['.png', '.svg', '.ico', '.webp']);

const NETWORK_ONLY_PATH_PREFIXES = [
  '/api/',
  '/auth/v1/',
  '/rest/v1/',
  '/realtime/v1/',
  '/storage/v1/',
  '/functions/v1/',
  '/_next/data/',
  '/_next/webpack-hmr',
  '/_next/hmr',
  '/_next/image',
];

const NETWORK_ONLY_HEADERS = [
  'authorization',
  'next-action',
  'rsc',
  'next-router-prefetch',
  'next-router-state-tree',
  'apikey',
  'x-supabase-api-version',
];

function getPathnameExtension(pathname) {
  const lastSegment = pathname.split('/').pop() || '';
  const dotIdx = lastSegment.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return lastSegment.slice(dotIdx).toLowerCase();
}

function isOwnerRoutePath(pathname) {
  return pathname === '/owner' || pathname.startsWith('/owner/');
}

function isStaffRoutePath(pathname) {
  return pathname === '/staff' || pathname.startsWith('/staff/');
}

function isLoginRoutePath(pathname) {
  return pathname === '/login' || pathname.startsWith('/login/');
}

function isAllowedStaticAssetPath(pathname) {
  if (!pathname || !pathname.startsWith('/')) return false;
  if (pathname.includes('..') || pathname.includes('//')) return false;
  if (pathname === SW_SCRIPT_URL) return false;

  if (EXACT_ALLOWED_STATIC_PATHS.has(pathname)) {
    return true;
  }

  if (pathname.startsWith('/icons/')) {
    return ALLOWED_ICON_EXTENSIONS.has(getPathnameExtension(pathname));
  }

  if (pathname.startsWith('/_next/static/')) {
    if (
      pathname.includes('webpack-hmr') ||
      pathname.includes('.hot-update.')
    ) {
      return false;
    }
    return ALLOWED_STATIC_EXTENSIONS.has(getPathnameExtension(pathname));
  }

  return false;
}

function isNetworkOnlyRequest(request) {
  if (!request || request.method.toUpperCase() !== 'GET') {
    return true;
  }

  let parsed;
  try {
    parsed = new URL(request.url, self.location.origin);
  } catch {
    return true;
  }

  // Strictly keep cross-origin traffic (including Supabase Auth/REST/Realtime/Storage) network-only
  if (parsed.origin !== self.location.origin) {
    return true;
  }

  for (const headerName of NETWORK_ONLY_HEADERS) {
    if (request.headers && request.headers.has(headerName)) {
      return true;
    }
  }

  if (parsed.searchParams.has('_rsc')) {
    return true;
  }

  const pathname = parsed.pathname;

  if (
    pathname === SW_SCRIPT_URL ||
    isOwnerRoutePath(pathname) ||
    isLoginRoutePath(pathname)
  ) {
    return true;
  }

  for (const prefix of NETWORK_ONLY_PATH_PREFIXES) {
    const bare = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    if (pathname === bare || pathname.startsWith(prefix)) {
      return true;
    }
  }

  return false;
}

function isCacheableResponse(response, expectHtml) {
  if (!response || response.status !== 200) return false;
  if (response.redirected) return false;
  if (response.type && response.type !== 'basic' && response.type !== 'default') {
    return false;
  }
  if (response.headers.has('set-cookie')) return false;
  if (response.headers.has('authorization')) return false;

  const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();
  if (cacheControl.includes('private')) {
    return false;
  }
  if (!expectHtml && cacheControl.includes('no-store')) {
    return false;
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (expectHtml) {
    return contentType.includes('text/html');
  }
  if (contentType.includes('text/html')) {
    return false;
  }
  return true;
}

function extractApprovedStaticAssetsFromText(text) {
  if (!text) return [];
  const found = new Set();
  const regex = /(\/_next\/static\/[A-Za-z0-9._~!$&'()*+,;=:@\/%-]+)/g;
  let match = null;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[1].replace(/[\\"',)\s]+$/g, '');
    try {
      const parsed = new URL(raw, self.location.origin);
      if (
        parsed.origin === self.location.origin &&
        isAllowedStaticAssetPath(parsed.pathname)
      ) {
        found.add(parsed.pathname);
      }
    } catch {
      // ignore malformed match
    }
  }
  return Array.from(found);
}

async function fetchAndCacheStaticAsset(staticCache, pathname, required) {
  if (!isAllowedStaticAssetPath(pathname)) {
    return null;
  }
  const existing = await staticCache.match(pathname);
  if (existing) {
    return existing;
  }

  const request = new Request(pathname, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-cache',
  });

  try {
    const response = await fetch(request);
    if (!isCacheableResponse(response, false)) {
      if (required) {
        throw new Error(`Uncacheable required static asset: ${pathname}`);
      }
      return null;
    }
    await staticCache.put(pathname, response.clone());
    return response;
  } catch (err) {
    if (required) {
      throw err;
    }
    return null;
  }
}

async function cacheOfflineShellResponseAtomically(shellRes) {
  if (!isCacheableResponse(shellRes, true)) {
    throw new Error(
      `Failed to validate cacheable offline shell (${shellRes ? shellRes.status : 'empty'})`
    );
  }

  const [shellCache, staticCache] = await Promise.all([
    caches.open(SHELL_CACHE_NAME),
    caches.open(STATIC_CACHE_NAME),
  ]);

  const htmlText = await shellRes.clone().text();
  const discoveredAssets = extractApprovedStaticAssetsFromText(htmlText);

  // Cache every versioned JS/CSS/font chunk referenced by this exact offline shell HTML
  const cssTexts = [];
  await Promise.all(
    discoveredAssets.map(async (assetPath) => {
      const isCritical =
        assetPath.endsWith('.js') || assetPath.endsWith('.css');
      const res = await fetchAndCacheStaticAsset(
        staticCache,
        assetPath,
        isCritical
      );
      if (res && assetPath.endsWith('.css')) {
        try {
          cssTexts.push(await res.clone().text());
        } catch {
          // ignore CSS text read errors
        }
      }
    })
  );

  // Cache any versioned font/media assets referenced inside the cached CSS
  const cssReferencedAssets = new Set();
  for (const cssText of cssTexts) {
    for (const assetPath of extractApprovedStaticAssetsFromText(cssText)) {
      cssReferencedAssets.add(assetPath);
    }
  }
  if (cssReferencedAssets.size > 0) {
    await Promise.all(
      Array.from(cssReferencedAssets).map((assetPath) =>
        fetchAndCacheStaticAsset(staticCache, assetPath, false)
      )
    );
  }

  // Commit the offline shell HTML only AFTER all its required assets are cached
  await shellCache.put(OFFLINE_SHELL_URL, shellRes.clone());
}

async function precacheOfflineShellAtomically() {
  const staticCache = await caches.open(STATIC_CACHE_NAME);

  // 1. Fetch anonymous, non-sensitive offline fallback shell with ZERO credentials/cookies
  const shellReq = new Request(OFFLINE_SHELL_URL, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-cache',
  });
  const shellRes = await fetch(shellReq);
  if (!isCacheableResponse(shellRes, true)) {
    throw new Error(
      `Failed to fetch cacheable offline shell (${shellRes.status})`
    );
  }

  // 2. Cache core manifest/icons (manifest required; optional icons best-effort)
  await Promise.all(
    CORE_PRECACHE_STATIC_URLS.map((url) =>
      fetchAndCacheStaticAsset(staticCache, url, url === '/manifest.webmanifest')
    )
  );

  // 3. Cache all referenced JS/CSS/fonts and commit the shell HTML atomically
  await cacheOfflineShellResponseAtomically(shellRes);
}

self.addEventListener('install', (event) => {
  // Never call self.skipWaiting() automatically here so active checkouts are never interrupted.
  event.waitUntil(precacheOfflineShellAtomically());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Remove only obsolete app-shell caches; NEVER touch IndexedDB or localStorage
      const existingNames = await caches.keys();
      await Promise.all(
        existingNames
          .filter(
            (name) =>
              name.startsWith(CACHE_NAME_PREFIX) &&
              !ACTIVE_CACHE_NAMES.includes(name)
          )
          .map((obsoleteName) => caches.delete(obsoleteName))
      );

      if (self.clients && typeof self.clients.claim === 'function') {
        await self.clients.claim();
      }
    })()
  );
});

async function buildOfflineFallbackResponse() {
  const shellCache = await caches.open(SHELL_CACHE_NAME);
  const cachedShell = await shellCache.match(OFFLINE_SHELL_URL);
  if (cachedShell) {
    const headers = new Headers(cachedShell.headers);
    headers.set('X-Everytime-Offline-Shell', '1');
    headers.set('Cache-Control', 'no-store');
    const body = await cachedShell.arrayBuffer();
    return new Response(body, {
      status: 200,
      statusText: 'OK',
      headers,
    });
  }

  return new Response(
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Everytime Creamery — Offline</title></head><body style="font-family:system-ui,sans-serif;background:#F9F7DC;color:#222;padding:2rem;"><h1>Offline — Application Shell Not Ready</h1><p>Reconnect to the internet and open Staff POS once so the offline application shell can finish caching.</p></body></html>',
    {
      status: 503,
      statusText: 'Service Unavailable',
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    }
  );
}

async function handleStaticAssetRequest(pathname) {
  const staticCache = await caches.open(STATIC_CACHE_NAME);
  const cached = await staticCache.match(pathname);
  if (cached) {
    return cached;
  }

  const networkResponse = await fetch(
    new Request(pathname, {
      method: 'GET',
      credentials: 'omit',
    })
  );

  if (isCacheableResponse(networkResponse, false)) {
    await staticCache.put(pathname, networkResponse.clone());
  }
  return networkResponse;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (isNetworkOnlyRequest(request)) {
    return;
  }

  let parsed;
  try {
    parsed = new URL(request.url, self.location.origin);
  } catch {
    return;
  }

  const pathname = parsed.pathname;

  // 1. Direct navigation to /staff or /staff/*:
  //    Strictly network-first with NEVER caching authenticated /staff HTML.
  //    Falls back to the cached anonymous /offline/staff shell ONLY when:
  //    - The network fetch fails entirely (offline), OR
  //    - The response status is exactly 502, 503, or 504 (server temporarily unavailable).
  //    All other response statuses (200, 3xx, 401, 403, 404, 500, etc.) are preserved.
  if (request.mode === 'navigate' && isStaffRoutePath(pathname)) {
    event.respondWith(
      (async () => {
        let response;
        try {
          response = await fetch(request);
        } catch {
          // Network failure (offline): use cached offline shell.
          return await buildOfflineFallbackResponse();
        }

        // Only apply fallback for eligible server-error statuses.
        // 502 Bad Gateway, 503 Service Unavailable, 504 Gateway Timeout.
        if (
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504
        ) {
          const cachedShell = await buildOfflineFallbackResponse();
          if (cachedShell.status === 200) {
            return cachedShell;
          }
          // If cached fallback is unavailable, preserve the original error response.
          return response;
        }

        // Preserve all other response statuses unchanged (200, 3xx, 401, 403, 404, 500, etc.).
        return response;
      })()
    );
    return;
  }

  // 2. Direct navigation to /offline/staff:
  //    Network-first (credentials omitted) with atomic asset-validated cache refresh
  //    and cached fallback so shell HTML never replaces cached HTML with uncached chunks.
  if (request.mode === 'navigate' && pathname === OFFLINE_SHELL_URL) {
    event.respondWith(
      (async () => {
        try {
          const liveRes = await fetch(
            new Request(OFFLINE_SHELL_URL, {
              method: 'GET',
              credentials: 'omit',
              cache: 'no-cache',
            })
          );
          if (isCacheableResponse(liveRes, true)) {
            try {
              await cacheOfflineShellResponseAtomically(liveRes.clone());
            } catch {
              // Preserve previously intact cached shell + static chunks if any new chunk failed
            }
          }
          return liveRes;
        } catch {
          return await buildOfflineFallbackResponse();
        }
      })()
    );
    return;
  }

  // 3. Approved versioned static assets only (JS, CSS, fonts, icons, manifest)
  if (isAllowedStaticAssetPath(pathname)) {
    event.respondWith(handleStaticAssetRequest(pathname));
    return;
  }

  // 4. Everything else stays network-only (no catch-all caching)
});

async function getSwStatusSnapshot() {
  const [shellCache, staticCache, cacheNames] = await Promise.all([
    caches.open(SHELL_CACHE_NAME),
    caches.open(STATIC_CACHE_NAME),
    caches.keys(),
  ]);
  const [shellMatch, staticKeys] = await Promise.all([
    shellCache.match(OFFLINE_SHELL_URL),
    staticCache.keys(),
  ]);
  return {
    version: SW_CACHE_VERSION,
    shellCached: Boolean(shellMatch),
    staticAssetCount: staticKeys.length,
    cacheNames: cacheNames.filter((n) => n.startsWith(CACHE_NAME_PREFIX)),
  };
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const replyPort = event.ports && event.ports[0];

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    if (replyPort) {
      replyPort.postMessage({ ok: true });
    }
    return;
  }

  if (data.type === 'GET_STATUS') {
    event.waitUntil(
      (async () => {
        const status = await getSwStatusSnapshot();
        if (replyPort) {
          replyPort.postMessage(status);
        }
      })()
    );
    return;
  }

  if (data.type === 'CACHE_STATIC_ASSETS' && Array.isArray(data.urls)) {
    event.waitUntil(
      (async () => {
        const staticCache = await caches.open(STATIC_CACHE_NAME);
        let cachedCount = 0;
        let rejectedCount = 0;
        for (const rawUrl of data.urls) {
          if (typeof rawUrl !== 'string') {
            rejectedCount += 1;
            continue;
          }
          let parsed;
          try {
            parsed = new URL(rawUrl, self.location.origin);
          } catch {
            rejectedCount += 1;
            continue;
          }
          if (
            parsed.origin !== self.location.origin ||
            !isAllowedStaticAssetPath(parsed.pathname)
          ) {
            rejectedCount += 1;
            continue;
          }
          const res = await fetchAndCacheStaticAsset(
            staticCache,
            parsed.pathname,
            false
          );
          if (res) {
            cachedCount += 1;
          }
        }
        const status = await getSwStatusSnapshot();
        if (replyPort) {
          replyPort.postMessage({
            ok: true,
            cachedCount,
            rejectedCount,
            ...status,
          });
        }
      })()
    );
  }
});
