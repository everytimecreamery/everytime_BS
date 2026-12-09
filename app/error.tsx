'use client';

import React from 'react';
import Link from 'next/link';
import { AlertTriangle, RefreshCw, RotateCcw, Store, LogIn } from 'lucide-react';
import { BrandLogo } from '@/components/shared/BrandLogo';

export interface AppErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

const SAFE_DIGEST_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function getSafeErrorReference(digest: unknown): string | null {
  if (typeof digest !== 'string') return null;
  const trimmed = digest.trim();
  return SAFE_DIGEST_PATTERN.test(trimmed) ? trimmed : null;
}

export default function AppError({ error, reset }: AppErrorProps) {
  const referenceId = getSafeErrorReference(error?.digest);

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col font-sans">
      <header className="border-b border-border bg-card/90 py-4 px-6">
        <div className="max-w-4xl mx-auto flex items-center justify-between">
          <BrandLogo size="sm" href="/" />
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <section
          role="alert"
          aria-live="assertive"
          className="w-full max-w-lg bg-card rounded-2xl border border-border p-6 sm:p-8 shadow-xs space-y-6"
        >
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-xl bg-primary/10 border border-primary/20 text-brand flex items-center justify-center shrink-0">
              <AlertTriangle className="w-6 h-6" aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-xl sm:text-2xl font-bold text-foreground tracking-tight">
                Something went wrong
              </h1>
              <p className="text-sm text-muted-foreground leading-relaxed">
                This screen ran into an unexpected problem. You can retry the
                current view without losing any offline orders or cart drafts
                already saved on this device.
              </p>
            </div>
          </div>

          {referenceId && (
            <div className="rounded-xl bg-elevated border border-border px-4 py-2.5 text-xs text-muted-foreground flex items-center justify-between gap-2">
              <span className="font-medium">Reference ID</span>
              <span className="font-mono text-foreground">{referenceId}</span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row gap-3">
            <button
              type="button"
              onClick={() => reset()}
              className="flex-1 min-h-11 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground font-semibold text-sm flex items-center justify-center gap-2 hover:bg-primary-hover transition-colors cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" aria-hidden="true" />
              <span>Try Again</span>
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="flex-1 min-h-11 px-4 py-2.5 rounded-xl bg-elevated text-foreground border border-border font-semibold text-sm flex items-center justify-center gap-2 hover:bg-subtle transition-colors cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              <span>Reload Page</span>
            </button>
          </div>

          <div className="pt-4 border-t border-border flex flex-wrap items-center justify-between gap-3 text-xs">
            <Link
              href="/staff"
              prefetch={false}
              className="inline-flex items-center gap-1.5 font-semibold text-foreground hover:text-brand transition-colors"
            >
              <Store className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Return to Staff POS</span>
            </Link>
            <Link
              href="/login"
              prefetch={false}
              className="inline-flex items-center gap-1.5 font-semibold text-muted-foreground hover:text-foreground transition-colors"
            >
              <LogIn className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Return to Login</span>
            </Link>
          </div>
        </section>
      </main>
    </div>
  );
}
