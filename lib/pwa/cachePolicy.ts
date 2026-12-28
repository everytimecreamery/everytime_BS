/**
 * Everytime Creamery — Phase 3.1 PWA & Service Worker Cache Policy
 *
 * Single source of truth for cache versioning, strict static allowlists,
 * and mandatory network-only security exclusions.
 *
 * Keep `public/sw.js` constants and predicates strictly aligned with this module
 * (verified continuously by `tests/phase31-pwa-sw.test.ts`).
 */

export const SW_CACHE_VERSION = '2026-12-08-v1';
export const CACHE_NAME_PREFIX = 'everytime-pos-';
export const SHELL_CACHE_NAME = `${CACHE_NAME_PREFIX}shell-${SW_CACHE_VERSION}`;
export const STATIC_CACHE_NAME = `${CACHE_NAME_PREFIX}static-${SW_CACHE_VERSION}`;
export const ACTIVE_CACHE_NAMES = [SHELL_CACHE_NAME, STATIC_CACHE_NAME] as const;

export const OFFLINE_SHELL_URL = '/offline/staff';
export const SW_SCRIPT_URL = '/sw.js';

export const CORE_PRECACHE_STATIC_URLS = [
  '/manifest.webmanifest',
  '/favicon.ico',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/icon.svg',
] as const;

const EXACT_ALLOWED_STATIC_PATHS = new Set<string>([
  '/manifest.webmanifest',
  '/favicon.ico',
]);

const ALLOWED_STATIC_EXTENSIONS = new Set<string>([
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

const ALLOWED_ICON_EXTENSIONS = new Set<string>([
  '.png',
  '.svg',
  '.ico',
  '.webp',
]);

export const NETWORK_ONLY_PATH_PREFIXES = [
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
] as const;

export const NETWORK_ONLY_HEADERS = [
  'authorization',
  'next-action',
  'rsc',
  'next-router-prefetch',
  'next-router-state-tree',
  'apikey',
  'x-supabase-api-version',
] as const;

function getPathnameExtension(pathname: string): string {
  const lastSegment = pathname.split('/').pop() || '';
  const dotIdx = lastSegment.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return lastSegment.slice(dotIdx).toLowerCase();
}

export function isOwnerRoutePath(pathname: string): boolean {
  return pathname === '/owner' || pathname.startsWith('/owner/');
}

export function isStaffRoutePath(pathname: string): boolean {
  return pathname === '/staff' || pathname.startsWith('/staff/');
}

export function isLoginRoutePath(pathname: string): boolean {
  return pathname === '/login' || pathname.startsWith('/login/');
}

export function isAllowedStaticAssetPath(pathname: string): boolean {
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

export interface RequestPolicyInput {
  url: string;
  origin: string;
  method: string;
  mode?: string;
  headers?: Headers | Record<string, string | undefined>;
}

function hasHeader(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string
): boolean {
  if (!headers) return false;
  if (typeof (headers as Headers).has === 'function') {
    return (headers as Headers).has(name);
  }
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target && val !== undefined && val !== '') {
      return true;
    }
  }
  return false;
}

export function isNetworkOnlyRequest(input: RequestPolicyInput): boolean {
  if (input.method.toUpperCase() !== 'GET') {
    return true;
  }

  let parsed: URL;
  try {
    parsed = new URL(input.url, input.origin);
  } catch {
    return true;
  }

  // Strictly block all cross-origin requests (Supabase Auth/REST/Realtime/Storage, etc.)
  if (parsed.origin !== input.origin) {
    return true;
  }

  // Block Next.js RSC / Server Action / authenticated API headers
  for (const headerName of NETWORK_ONLY_HEADERS) {
    if (hasHeader(input.headers, headerName)) {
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
    if (pathname === prefix.replace(/\/$/, '') || pathname.startsWith(prefix)) {
      return true;
    }
  }

  return false;
}

export type SwFetchAction =
  | 'NETWORK_ONLY'
  | 'STAFF_NAVIGATION_WITH_OFFLINE_FALLBACK'
  | 'OFFLINE_SHELL_NAVIGATION'
  | 'CACHE_FIRST_STATIC';

export function classifySwFetchAction(input: RequestPolicyInput): SwFetchAction {
  if (isNetworkOnlyRequest(input)) {
    return 'NETWORK_ONLY';
  }

  let parsed: URL;
  try {
    parsed = new URL(input.url, input.origin);
  } catch {
    return 'NETWORK_ONLY';
  }

  const pathname = parsed.pathname;
  const isNavigation = input.mode === 'navigate';

  if (isNavigation && isStaffRoutePath(pathname)) {
    return 'STAFF_NAVIGATION_WITH_OFFLINE_FALLBACK';
  }

  if (isNavigation && pathname === OFFLINE_SHELL_URL) {
    return 'OFFLINE_SHELL_NAVIGATION';
  }

  if (isAllowedStaticAssetPath(pathname)) {
    return 'CACHE_FIRST_STATIC';
  }

  // Default fail-closed: never use broad catch-all caching
  return 'NETWORK_ONLY';
}

export function isCacheableResponse(
  response: Pick<Response, 'status' | 'type' | 'redirected' | 'headers'>,
  options: { expectHtml?: boolean } = {}
): boolean {
  if (response.status !== 200) return false;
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
  if (!options.expectHtml && cacheControl.includes('no-store')) {
    return false;
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (options.expectHtml) {
    return contentType.includes('text/html');
  }
  if (contentType.includes('text/html')) {
    return false;
  }
  return true;
}

/**
 * Extracts same-origin approved `/_next/static/*` asset paths referenced in
 * Next.js HTML or CSS content so the offline shell and its exact versioned
 * static chunks are cached atomically together.
 */
export function extractApprovedStaticAssetsFromText(
  text: string,
  origin: string
): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const regex = /(\/_next\/static\/[A-Za-z0-9._~!$&'()*+,;=:@\/%-]+)/g;
  let match: RegExpExecArray | null = null;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[1].replace(/[\\"',)\s]+$/g, '');
    try {
      const parsed = new URL(raw, origin);
      if (parsed.origin === origin && isAllowedStaticAssetPath(parsed.pathname)) {
        found.add(parsed.pathname);
      }
    } catch {
      // ignore malformed URL fragments
    }
  }
  return Array.from(found);
}

export function isObsoleteAppCacheName(cacheName: string): boolean {
  return (
    cacheName.startsWith(CACHE_NAME_PREFIX) &&
    !(ACTIVE_CACHE_NAMES as readonly string[]).includes(cacheName)
  );
}
