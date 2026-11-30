import { createServerAdminClient } from '@/lib/supabase/server';

export const MAX_CODE_FAILURES = 5;
export const MAX_IP_FAILURES = 15;
export const WINDOW_MS = 15 * 60 * 1000;
export const LOCKOUT_MS = 15 * 60 * 1000;

interface AttemptEntry {
  timestamps: number[];
  lockedUntil: number | null;
}

const globalForRateLimit = globalThis as unknown as {
  __everytimeStaffAuthRateLimit?: Map<string, AttemptEntry>;
};

function getStore(): Map<string, AttemptEntry> {
  if (!globalForRateLimit.__everytimeStaffAuthRateLimit) {
    globalForRateLimit.__everytimeStaffAuthRateLimit = new Map<string, AttemptEntry>();
  }
  return globalForRateLimit.__everytimeStaffAuthRateLimit;
}

function pruneEntry(entry: AttemptEntry, now: number): void {
  const cutoff = now - WINDOW_MS;
  entry.timestamps = entry.timestamps.filter((t) => t > cutoff);
  if (entry.lockedUntil !== null && entry.lockedUntil <= now) {
    entry.lockedUntil = null;
  }
}

export function checkMemoryRateLimit(
  keys: Array<{ key: string; maxFailures: number }>,
  now = Date.now()
): { allowed: boolean; retryAfterMs: number } {
  const store = getStore();
  let maxRetryMs = 0;

  for (const { key, maxFailures } of keys) {
    const entry = store.get(key);
    if (!entry) continue;
    pruneEntry(entry, now);

    if (entry.lockedUntil !== null && entry.lockedUntil > now) {
      maxRetryMs = Math.max(maxRetryMs, entry.lockedUntil - now);
      continue;
    }

    if (entry.timestamps.length >= maxFailures) {
      entry.lockedUntil = now + LOCKOUT_MS;
      maxRetryMs = Math.max(maxRetryMs, LOCKOUT_MS);
    }
  }

  return maxRetryMs > 0
    ? { allowed: false, retryAfterMs: maxRetryMs }
    : { allowed: true, retryAfterMs: 0 };
}

export function recordMemoryAuthAttempt(
  keys: Array<{ key: string; maxFailures: number }>,
  succeeded: boolean,
  now = Date.now()
): void {
  const store = getStore();

  for (const { key, maxFailures } of keys) {
    if (succeeded) {
      store.delete(key);
      continue;
    }

    const entry = store.get(key) ?? { timestamps: [], lockedUntil: null };
    pruneEntry(entry, now);
    entry.timestamps.push(now);
    if (entry.timestamps.length >= maxFailures) {
      entry.lockedUntil = now + LOCKOUT_MS;
    }
    store.set(key, entry);
  }
}

export function resetMemoryRateLimit(): void {
  getStore().clear();
}

/**
 * Checks persistent failure rate in public.staff_auth_attempts (best-effort across
 * serverless instances; degrades gracefully when admin env is unavailable in unit tests).
 */
export async function checkPersistentRateLimit(
  identifiers: Array<{ identifier: string; maxFailures: number }>,
  now = Date.now()
): Promise<{ allowed: boolean; retryAfterMs: number }> {
  try {
    const admin = createServerAdminClient();
    const windowStartIso = new Date(now - WINDOW_MS).toISOString();

    for (const { identifier, maxFailures } of identifiers) {
      const { count, error } = await admin
        .from('staff_auth_attempts')
        .select('id', { count: 'exact', head: true })
        .eq('identifier', identifier)
        .eq('succeeded', false)
        .gte('attempted_at', windowStartIso);

      if (!error && typeof count === 'number' && count >= maxFailures) {
        return { allowed: false, retryAfterMs: LOCKOUT_MS };
      }
    }
  } catch {
    // Graceful fallback to in-memory tracking in unit tests or unconfigured environments
  }

  return { allowed: true, retryAfterMs: 0 };
}

/**
 * Records an authentication attempt in public.staff_auth_attempts (best-effort).
 */
export async function recordPersistentAuthAttempt(
  identifiers: string[],
  succeeded: boolean
): Promise<void> {
  try {
    const admin = createServerAdminClient();
    const nowIso = new Date().toISOString();
    const rows = identifiers.map((identifier) => ({
      identifier,
      attempted_at: nowIso,
      succeeded,
    }));
    await admin.from('staff_auth_attempts').insert(rows);
  } catch {
    // Best-effort audit logging
  }
}
