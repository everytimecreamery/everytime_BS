import React from 'react';
import type { Metadata } from 'next';
import { StaffOfflineRecoveryShell } from '@/components/staff/pos/StaffOfflineRecoveryShell';

export const metadata: Metadata = {
  title: 'Staff Offline Recovery Shell — Everytime Creamery',
  description:
    'Non-sensitive cached offline application shell for recovering local IndexedDB POS transactions and cart drafts.',
};

/**
 * Anonymous, non-sensitive offline fallback shell for `/staff`.
 *
 * Security invariants:
 * - Contains zero user, store, staff, billing, or payment data in SSR HTML.
 * - Precached by `public/sw.js` with `credentials: 'omit'`.
 * - Never grants authentication or activates billing; recovers IndexedDB records
 *   read-only until connectivity and server-verified authentication return.
 */
export default function StaffOfflineShellPage() {
  return (
    <div className="h-[100dvh] max-h-[100dvh] w-full overflow-hidden bg-background text-foreground flex flex-col font-sans select-none">
      <main className="flex-1 flex flex-col p-1.5 sm:p-2.5 overflow-hidden min-h-0">
        <StaffOfflineRecoveryShell />
      </main>
    </div>
  );
}
