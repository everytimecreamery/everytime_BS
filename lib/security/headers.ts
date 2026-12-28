export interface SecurityHeader {
  key: string;
  value: string;
}

export interface SecurityHeadersOptions {
  supabaseUrl?: string | null;
  appUrl?: string | null;
  nodeEnv?: string | null;
}

interface SupabaseOrigins {
  httpOrigin: string;
  wsOrigin: string;
}

const LOCALHOST_HTTP_ORIGIN_PATTERN =
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i;

/**
 * Extracts exact HTTP(S) and matching WS(S) origins from the configured
 * Supabase URL without ever falling back to a hardcoded project URL.
 */
export function resolveSupabaseOrigins(
  rawUrl?: string | null
): SupabaseOrigins | null {
  const trimmed = rawUrl?.trim() ?? '';
  if (!trimmed) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    httpOrigin: parsed.origin,
    wsOrigin: `${wsProtocol}//${parsed.host}`,
  };
}

/**
 * Determines whether the active build/runtime targets a production HTTPS
 * deployment where HSTS and upgrade-insecure-requests should be emitted.
 *
 * Local `next start` / Playwright runs against localhost HTTP or local Supabase
 * remain HTTP-compatible while production HTTPS deployments emit HSTS.
 */
export function isProductionHttpsDeployment(
  options?: SecurityHeadersOptions
): boolean {
  const nodeEnv =
    options && 'nodeEnv' in options ? options.nodeEnv : process.env.NODE_ENV;
  if (nodeEnv !== 'production') {
    return false;
  }

  const appUrl =
    (options && 'appUrl' in options
      ? options.appUrl
      : process.env.NEXT_PUBLIC_APP_URL
    )?.trim() ?? '';
  if (appUrl) {
    return appUrl.startsWith('https://');
  }

  const supabaseUrl =
    (options && 'supabaseUrl' in options
      ? options.supabaseUrl
      : process.env.NEXT_PUBLIC_SUPABASE_URL
    )?.trim() ?? '';
  if (supabaseUrl && LOCALHOST_HTTP_ORIGIN_PATTERN.test(supabaseUrl)) {
    return false;
  }

  return true;
}

/**
 * Builds a Content-Security-Policy matched to Everytime Creamery POS:
 * - Preserves Next.js 16 App Router hydration and `cacheComponents` scripts
 * - Preserves Tailwind CSS, `motion`, `gsap`, and self-hosted `next/font` Geist assets
 * - Preserves same-origin SSE (`/api/owner/billing-stream`), health checks, manifest,
 *   and the `/sw.js` Service Worker
 * - Allows Supabase REST & Realtime connections strictly to the configured origin
 * - Restricts framing, objects, base URI, and form targets
 */
export function buildContentSecurityPolicy(
  options?: SecurityHeadersOptions
): string {
  const nodeEnv =
    options && 'nodeEnv' in options ? options.nodeEnv : process.env.NODE_ENV;
  const isProduction = nodeEnv === 'production';
  const isProdHttps = isProductionHttpsDeployment(options);

  const rawSupabaseUrl =
    options && 'supabaseUrl' in options
      ? options.supabaseUrl
      : process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseOrigins = resolveSupabaseOrigins(rawSupabaseUrl);

  const scriptSrc = ["'self'", "'unsafe-inline'"];
  if (!isProduction) {
    scriptSrc.push("'unsafe-eval'");
  }

  const imgSrc = ["'self'", 'data:', 'blob:'];
  if (supabaseOrigins) {
    imgSrc.push(supabaseOrigins.httpOrigin);
  }

  const connectSrc = ["'self'"];
  if (supabaseOrigins) {
    connectSrc.push(supabaseOrigins.httpOrigin, supabaseOrigins.wsOrigin);
  }
  if (!isProduction) {
    connectSrc.push(
      'ws://localhost:*',
      'ws://127.0.0.1:*',
      'http://localhost:*',
      'http://127.0.0.1:*'
    );
  }

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    `script-src ${scriptSrc.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imgSrc.join(' ')}`,
    "font-src 'self' data:",
    `connect-src ${connectSrc.join(' ')}`,
    "worker-src 'self'",
    "manifest-src 'self'",
  ];

  if (isProdHttps) {
    directives.push('upgrade-insecure-requests');
  }

  return directives.join('; ');
}

export function buildGlobalSecurityHeaders(
  options?: SecurityHeadersOptions
): SecurityHeader[] {
  const headers: SecurityHeader[] = [
    {
      key: 'Content-Security-Policy',
      value: buildContentSecurityPolicy(options),
    },
    {
      key: 'X-Frame-Options',
      value: 'DENY',
    },
    {
      key: 'X-Content-Type-Options',
      value: 'nosniff',
    },
    {
      key: 'Referrer-Policy',
      value: 'strict-origin-when-cross-origin',
    },
    {
      key: 'Permissions-Policy',
      value:
        'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()',
    },
  ];

  if (isProductionHttpsDeployment(options)) {
    headers.push({
      key: 'Strict-Transport-Security',
      value: 'max-age=31536000; includeSubDomains',
    });
  }

  return headers;
}
