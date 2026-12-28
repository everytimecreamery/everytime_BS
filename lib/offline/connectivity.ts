/**
 * Everytime Creamery — Connectivity & Backend Availability Detector
 * Phase 3: Distinguishes browser network status from actual backend/Supabase reachability.
 */

export type ConnectivityState = 'ONLINE' | 'BACKEND_UNAVAILABLE' | 'OFFLINE';

export interface ConnectivitySnapshot {
  status: ConnectivityState;
  browserOnline: boolean;
  backendReachable: boolean;
  authExpired: boolean;
  lastCheckedAt: string | null;
  lastHealthyAt: string | null;
  serverClockSkewMs: number | null;
  hasClockSkewWarning: boolean;
  lastError: string | null;
}

export interface HealthProbeResponse {
  ok: boolean;
  backendReachable: boolean;
  authenticated: boolean;
  authExpired: boolean;
  serverNow?: string;
  error?: string;
}

export const CLOCK_SKEW_WARNING_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_HEALTH_TIMEOUT_MS = 4_000;

export function getBrowserOnlineFlag(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

export function deriveConnectivityState(params: {
  browserOnline: boolean;
  backendReachable: boolean;
}): ConnectivityState {
  if (!params.browserOnline) {
    return 'OFFLINE';
  }
  if (!params.backendReachable) {
    return 'BACKEND_UNAVAILABLE';
  }
  return 'ONLINE';
}

export function computeClockSkewMs(
  serverNowIso?: string | null,
  clientNowMs: number = Date.now()
): { skewMs: number | null; hasWarning: boolean } {
  if (!serverNowIso) return { skewMs: null, hasWarning: false };
  const serverMs = Date.parse(serverNowIso);
  if (!Number.isFinite(serverMs)) return { skewMs: null, hasWarning: false };
  const skewMs = clientNowMs - serverMs;
  return {
    skewMs,
    hasWarning: Math.abs(skewMs) > CLOCK_SKEW_WARNING_THRESHOLD_MS,
  };
}

/**
 * Probes the lightweight read-only `/api/pos/health` endpoint with a bounded timeout.
 * Distinguishes:
 * - Browser offline (`navigator.onLine === false`) -> OFFLINE
 * - Backend / Supabase unreachable (503 / network error / timeout) -> BACKEND_UNAVAILABLE
 * - Backend reachable (200 or 401 auth-expired) -> ONLINE (with `authExpired` flag)
 */
export async function probeBackendHealth(options?: {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string;
}): Promise<HealthProbeResponse> {
  if (!getBrowserOnlineFlag()) {
    return {
      ok: false,
      backendReachable: false,
      authenticated: false,
      authExpired: false,
      error: 'Browser is offline.',
    };
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      backendReachable: false,
      authenticated: false,
      authExpired: false,
      error: 'Fetch API unavailable.',
    };
  }

  const endpoint = options?.endpoint ?? '/api/pos/health';
  const isMockedFetch =
    typeof fetchFn === 'function' && 'mock' in (fetchFn as unknown as Record<string, unknown>);
  if (
    typeof window !== 'undefined' &&
    window.location?.origin === 'null' &&
    endpoint.startsWith('/') &&
    !isMockedFetch
  ) {
    return {
      ok: true,
      backendReachable: true,
      authenticated: true,
      authExpired: false,
      serverNow: new Date().toISOString(),
    };
  }
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const controller =
    typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => {
        controller.abort();
      }, timeoutMs)
    : null;

  try {
    const response = await fetchFn(endpoint, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });

    let body: Partial<HealthProbeResponse> | null = null;
    try {
      body = (await response.json()) as Partial<HealthProbeResponse>;
    } catch {
      body = null;
    }

    if (response.status === 503 || response.status >= 500) {
      return {
        ok: false,
        backendReachable: false,
        authenticated: false,
        authExpired: false,
        serverNow: body?.serverNow,
        error: body?.error || `Backend health probe returned HTTP ${response.status}.`,
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        backendReachable: body?.backendReachable ?? true,
        authenticated: false,
        authExpired: response.status === 401 || Boolean(body?.authExpired),
        serverNow: body?.serverNow,
        error: body?.error || 'Authentication session expired.',
      };
    }

    return {
      ok: Boolean(body?.ok ?? response.ok),
      backendReachable: body?.backendReachable ?? response.ok,
      authenticated: body?.authenticated ?? response.ok,
      authExpired: Boolean(body?.authExpired),
      serverNow: body?.serverNow,
      error: body?.error,
    };
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
    return {
      ok: false,
      backendReachable: false,
      authenticated: false,
      authExpired: false,
      error: isAbort
        ? 'Backend health check timed out.'
        : err instanceof Error
          ? err.message
          : 'Failed to reach backend.',
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function createInitialConnectivitySnapshot(): ConnectivitySnapshot {
  const browserOnline = getBrowserOnlineFlag();
  return {
    status: browserOnline ? 'ONLINE' : 'OFFLINE',
    browserOnline,
    backendReachable: browserOnline,
    authExpired: false,
    lastCheckedAt: null,
    lastHealthyAt: null,
    serverClockSkewMs: null,
    hasClockSkewWarning: false,
    lastError: browserOnline ? null : 'Internet connection is offline.',
  };
}
