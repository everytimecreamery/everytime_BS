import { createServerAdminClient } from '@/lib/supabase/server';
import {
  readCookieFromStore,
  type ReadableCookieStore,
  type WritableCookieStore,
} from '@/lib/auth/staff-session';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const BILLING_ACTIVATION_WARNING_COOKIE = 'everytime_billing_warning';
const BILLING_WARNING_MAX_AGE_SECONDS = 5 * 60; // 5 minutes

export interface AutoBillingActivationResult {
  activated: boolean;
  created: boolean;
  reused: boolean;
  sessionId: string | null;
  terminalId: string | null;
  storeId: string | null;
  warning?: string;
}

interface EnsureBillingRpcPayload {
  success?: boolean;
  created?: boolean;
  reused?: boolean;
  session_id?: string;
  terminal_id?: string;
  store_id?: string;
  status?: string;
}

interface RpcCapableClient {
  rpc?: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; code?: string } | null }>;
}

function buildWarningMessage(rawError?: string | null): string {
  const detail = (rawError || '').trim();
  if (/no terminal registered/i.test(detail)) {
    return 'Signed in, but billing could not activate because no terminal is registered for this store. Register a terminal or sign in again once configured; checkout remains blocked until billing is active.';
  }
  if (/terminal .* does not exist|does not belong to/i.test(detail)) {
    return 'Signed in, but billing could not activate due to an invalid terminal configuration. Checkout remains blocked until billing is active.';
  }
  if (detail) {
    return `Signed in, but automatic billing activation failed (${detail}). Checkout remains blocked until an active billing session is confirmed.`;
  }
  return 'Signed in, but automatic billing activation could not be confirmed by the server. Refresh status or sign in again; checkout remains blocked until billing is active.';
}

function normalizeRpcResult(
  data: unknown,
  fallbackStoreId: string
): AutoBillingActivationResult {
  const payload = data as EnsureBillingRpcPayload | null;
  if (
    !payload ||
    payload.success !== true ||
    payload.status !== 'ACTIVE' ||
    typeof payload.session_id !== 'string' ||
    !payload.session_id
  ) {
    return {
      activated: false,
      created: false,
      reused: false,
      sessionId: null,
      terminalId: null,
      storeId: fallbackStoreId,
      warning: buildWarningMessage('Unexpected response from billing activation RPC'),
    };
  }

  return {
    activated: true,
    created: payload.created === true,
    reused: payload.reused === true,
    sessionId: payload.session_id,
    terminalId: typeof payload.terminal_id === 'string' ? payload.terminal_id : null,
    storeId: typeof payload.store_id === 'string' ? payload.store_id : fallbackStoreId,
  };
}

/**
 * Automatically activates (or reuses an existing ACTIVE) billing session after a
 * verified Staff Employee Code + PIN login.
 *
 * Uses a server-validated terminal ID when provided; otherwise falls back to
 * the store's deterministic primary/default terminal. Never trusts unvalidated
 * client-supplied terminal IDs (store-scoped validation is enforced in Postgres).
 */
export async function activateBillingForStaffPin(params: {
  sessionTokenHash: string;
  storeId: string;
  validatedTerminalId?: string | null;
}): Promise<AutoBillingActivationResult> {
  const tokenHash = (params.sessionTokenHash || '').trim();
  const storeId = (params.storeId || '').trim();

  if (!tokenHash || !UUID_REGEX.test(storeId)) {
    return {
      activated: false,
      created: false,
      reused: false,
      sessionId: null,
      terminalId: null,
      storeId: storeId || null,
      warning: buildWarningMessage('Invalid staff session context'),
    };
  }

  const rawTerminal = params.validatedTerminalId?.trim() || null;
  const safeTerminalId =
    rawTerminal && UUID_REGEX.test(rawTerminal) ? rawTerminal : null;

  try {
    const admin = createServerAdminClient() as unknown as RpcCapableClient;
    if (!admin || typeof admin.rpc !== 'function') {
      const warning = buildWarningMessage('Billing activation RPC client unavailable');
      console.warn('[auto-activate:staff_pin]', warning);
      return {
        activated: false,
        created: false,
        reused: false,
        sessionId: null,
        terminalId: null,
        storeId,
        warning,
      };
    }

    const { data, error } = await admin.rpc(
      'ensure_active_billing_session_as_staff',
      {
        p_session_token_hash: tokenHash,
        p_terminal_id: safeTerminalId,
      }
    );

    if (error) {
      const warning = buildWarningMessage(error.message);
      console.warn('[auto-activate:staff_pin] RPC failed:', error.message);
      return {
        activated: false,
        created: false,
        reused: false,
        sessionId: null,
        terminalId: null,
        storeId,
        warning,
      };
    }

    return normalizeRpcResult(data, storeId);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unexpected billing activation error';
    const warning = buildWarningMessage(msg);
    console.warn('[auto-activate:staff_pin] Exception:', msg);
    return {
      activated: false,
      created: false,
      reused: false,
      sessionId: null,
      terminalId: null,
      storeId,
      warning,
    };
  }
}

export function readBillingActivationWarningCookie(
  cookieStore: ReadableCookieStore | null | undefined
): string | null {
  const raw = readCookieFromStore(cookieStore, BILLING_ACTIVATION_WARNING_COOKIE);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw).trim() || null;
  } catch {
    return raw.trim() || null;
  }
}

export function setBillingActivationWarningCookie(
  cookieStore: WritableCookieStore | null | undefined,
  warning: string | null | undefined
): void {
  if (!cookieStore || !warning || !warning.trim()) return;
  try {
    const setter = cookieStore.set as
      | ((name: string, value: string, options?: Record<string, unknown>) => unknown)
      | undefined;
    if (typeof setter === 'function') {
      const clipped = warning.trim().slice(0, 280);
      setter.call(
        cookieStore,
        BILLING_ACTIVATION_WARNING_COOKIE,
        encodeURIComponent(clipped),
        {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax' as const,
          path: '/',
          maxAge: BILLING_WARNING_MAX_AGE_SECONDS,
        }
      );
    }
  } catch {
    // Ignore read-only cookie stores
  }
}

export function clearBillingActivationWarningCookie(
  cookieStore: (ReadableCookieStore & WritableCookieStore) | null | undefined,
  sourceCookieStore?: ReadableCookieStore | null
): void {
  if (!cookieStore) return;
  const existing = readCookieFromStore(
    sourceCookieStore ?? cookieStore,
    BILLING_ACTIVATION_WARNING_COOKIE
  );
  if (!existing) return;

  try {
    const setter = cookieStore.set as
      | ((name: string, value: string, options?: Record<string, unknown>) => unknown)
      | undefined;
    const deleter = cookieStore.delete as ((name: string) => unknown) | undefined;
    if (typeof setter === 'function') {
      setter.call(cookieStore, BILLING_ACTIVATION_WARNING_COOKIE, '', {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax' as const,
        path: '/',
        maxAge: 0,
        expires: new Date(0),
      });
    } else if (typeof deleter === 'function') {
      deleter.call(cookieStore, BILLING_ACTIVATION_WARNING_COOKIE);
    }
  } catch {
    // Ignore read-only cookie stores
  }
}
