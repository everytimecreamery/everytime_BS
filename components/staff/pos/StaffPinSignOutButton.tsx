'use client';

import React, { useCallback, useRef, useState } from 'react';
import { LogOut, Loader2 } from 'lucide-react';
import { performStaffLogoutWithCacheClear } from '@/lib/auth/staffLogoutClient';

const SIGNED_OUT_REDIRECT = '/owner/login?mode=staff';

/**
 * Sign-out control for database-backed Staff PIN sessions.
 *
 * Calls the atomic logout API route. The cached session context is cleared by
 * `performStaffLogoutWithCacheClear` only after the server reports success.
 * On failure the button shows the established error text, keeps the cached
 * context, and stays on the POS so the cashier can retry.
 */
export function StaffPinSignOutButton() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Synchronous in-flight guard: state updates are async, so duplicate clicks in
  // the same tick must never send a second logout request.
  const inFlightRef = useRef(false);

  const handleSignOut = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setPending(true);
    setError(null);

    const result = await performStaffLogoutWithCacheClear();
    if (!result.success) {
      inFlightRef.current = false;
      setError(result.error || 'Failed to sign out. Please try again.');
      setPending(false);
      return;
    }

    // Hard navigation mirrors the existing server-action redirect and drops all
    // stale POS state from memory after the cookie is cleared.
    if (typeof window !== 'undefined') {
      window.location.href = SIGNED_OUT_REDIRECT;
    }
  }, []);

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={() => void handleSignOut()}
        disabled={pending}
        aria-disabled={pending}
        aria-label="Sign out of Staff POS"
        title="Sign Out"
        className="h-9 px-3 rounded-xl bg-card hover:bg-red-50 dark:hover:bg-red-950/50 border border-border hover:border-red-200 dark:hover:border-red-800/70 text-red-700 dark:text-red-400 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {pending ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : (
          <LogOut className="w-3.5 h-3.5" />
        )}
        <span className="hidden md:inline">
          {pending ? 'Signing Out...' : 'Sign Out'}
        </span>
      </button>
      {error ? (
        <p role="alert" className="max-w-[220px] text-[10px] font-semibold text-red-600 dark:text-red-400 text-right">
          {error}
        </p>
      ) : null}
    </div>
  );
}
