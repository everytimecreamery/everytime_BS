'use client';

import { useEffect } from 'react';
import { resetDevelopmentServiceWorker } from '@/lib/pwa/serviceWorkerClient';

/**
 * Development-only guard.
 *
 * A service worker installed by an earlier session keeps serving
 * `/_next/static/*` cache-first. Turbopack dev chunks are not content-hashed, so
 * that stale cache can break hydration with "module factory is not available".
 *
 * This removes that worker and its app-owned caches once per page load in
 * development. IndexedDB, offline orders, cart drafts, cookies and auth state are
 * never touched. Production builds never render it.
 */
export function DevServiceWorkerReset() {
  useEffect(() => {
    void resetDevelopmentServiceWorker();
  }, []);

  return null;
}
