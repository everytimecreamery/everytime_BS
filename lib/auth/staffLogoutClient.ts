/**
 * Client-side Staff logout orchestration.
 *
 * Contract:
 * - The server route `/api/auth/staff/logout` performs the authoritative atomic
 *   logout (stop billing, revoke staff session, audit events).
 * - Cached terminal/session continuity context is cleared ONLY after that
 *   operation explicitly reports `success === true`.
 * - Failed, uncertain, non-JSON, or network-error responses preserve the cached
 *   context so the user keeps a safe retry path and billing state stays intact.
 * - This module never stops billing on its own and never invents success.
 */

import { clearCachedSessionContext } from '@/lib/offline/indexedDb';

export const STAFF_LOGOUT_ENDPOINT = '/api/auth/staff/logout';
/**
 * Upper bound on the logout round trip. A request that hangs must not leave the
 * cashier stuck in an unknown state; the call fails closed (cache preserved).
 */
export const STAFF_LOGOUT_TIMEOUT_MS = 15_000;
export const STAFF_LOGOUT_FALLBACK_ERROR =
  'Failed to sign out and stop billing. Please try again.';
export const STAFF_LOGOUT_UNREACHABLE_ERROR =
  'Unable to reach the server to sign out. Please try again.';

export interface StaffLogoutClientResult {
  success: boolean;
  billingStopped?: boolean;
  idempotent?: boolean;
  error?: string;
}

export interface StaffLogoutClientDeps {
  /** Injected fetch (defaults to the global fetch). */
  fetchImpl?: typeof fetch;
  /** Injected cache clear (defaults to IndexedDB clearCachedSessionContext). */
  clearCache?: () => Promise<unknown>;
  endpoint?: string;
  /** Injected timeout in milliseconds (defaults to STAFF_LOGOUT_TIMEOUT_MS). */
  timeoutMs?: number;
}

interface LogoutResponseBody {
  success?: unknown;
  error?: unknown;
  billingStopped?: unknown;
  idempotent?: unknown;
}

export async function performStaffLogoutWithCacheClear(
  deps: StaffLogoutClientDeps = {}
): Promise<StaffLogoutClientResult> {
  const fetchImpl =
    deps.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const clearCache = deps.clearCache ?? clearCachedSessionContext;
  const endpoint = deps.endpoint ?? STAFF_LOGOUT_ENDPOINT;

  if (typeof fetchImpl !== 'function') {
    return { success: false, error: STAFF_LOGOUT_UNREACHABLE_ERROR };
  }

  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : STAFF_LOGOUT_TIMEOUT_MS;
  const controller =
    typeof AbortController === 'function' ? new AbortController() : null;

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        // Abort is best effort; the timeout rejection below is authoritative.
      }
      reject(new Error('Staff logout request timed out.'));
    }, timeoutMs);
  });

  let response: Response;
  try {
    response = await Promise.race([
      fetchImpl(endpoint, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      }),
      timeoutPromise,
    ]);
  } catch {
    // Network error, abort, or timeout: the outcome is unknown, so fail closed.
    return { success: false, error: STAFF_LOGOUT_UNREACHABLE_ERROR };
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }

  let body: LogoutResponseBody = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === 'object') {
      body = parsed as LogoutResponseBody;
    }
  } catch {
    body = {};
  }

  // Success requires BOTH a 2xx response and an explicit success === true body.
  if (!response.ok || body.success !== true) {
    const message =
      typeof body.error === 'string' && body.error.trim().length > 0
        ? body.error.trim()
        : STAFF_LOGOUT_FALLBACK_ERROR;
    return { success: false, error: message };
  }

  // Authoritative success: clear cached continuity context only at this point.
  try {
    await clearCache();
  } catch {
    // A local cache-clear failure must not change the server-confirmed outcome.
  }

  return {
    success: true,
    billingStopped: body.billingStopped === true,
    idempotent: body.idempotent === true,
  };
}
