'use client';

import React from 'react';
import './globals.css';

export interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

const SAFE_DIGEST_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function getSafeErrorReference(digest: unknown): string | null {
  if (typeof digest !== 'string') return null;
  const trimmed = digest.trim();
  return SAFE_DIGEST_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Root-level Next.js App Router global error boundary.
 * Replaces `app/layout.tsx` when an unrecoverable error occurs in the root layout.
 * Uses self-contained styling fallbacks and native navigation so recovery remains
 * functional even if theme providers, router context, or stylesheets fail.
 */
export default function GlobalError({ error, reset }: GlobalErrorProps) {
  const referenceId = getSafeErrorReference(error?.digest);

  return (
    <html lang="en">
      <body
        className="min-h-screen bg-background text-foreground flex flex-col font-sans antialiased"
        style={{
          margin: 0,
          minHeight: '100vh',
          backgroundColor: '#F9F7DC',
          color: '#222222',
          fontFamily:
            'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        }}
      >
        <header
          className="border-b border-border bg-card py-4 px-6"
          style={{
            borderBottom: '1px solid #E8E3C3',
            backgroundColor: '#FFFFFF',
            padding: '1rem 1.5rem',
          }}
        >
          <div
            className="max-w-4xl mx-auto flex items-center gap-3"
            style={{
              maxWidth: '56rem',
              margin: '0 auto',
              display: 'flex',
              alignItems: 'center',
              gap: '0.75rem',
            }}
          >
            <div
              aria-hidden="true"
              style={{
                width: '2.25rem',
                height: '2.25rem',
                borderRadius: '9999px',
                backgroundColor: '#C43C1E',
                color: '#FFFFFF',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontWeight: 900,
                fontSize: '0.875rem',
              }}
            >
              EC
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.2 }}>
              <span style={{ fontWeight: 700, fontSize: '1.05rem', color: '#222222' }}>
                Everytime Creamery
              </span>
              <span style={{ fontSize: '0.75rem', color: '#777777' }}>
                Artisan Gelato &amp; POS
              </span>
            </div>
          </div>
        </header>

        <main
          className="flex-1 flex items-center justify-center p-4 sm:p-6"
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1.5rem',
          }}
        >
          <section
            role="alert"
            aria-live="assertive"
            className="w-full max-w-lg bg-card rounded-2xl border border-border p-6 sm:p-8 shadow-xs space-y-6"
            style={{
              width: '100%',
              maxWidth: '32rem',
              backgroundColor: '#FFFFFF',
              borderRadius: '1rem',
              border: '1px solid #E8E3C3',
              padding: '2rem',
            }}
          >
            <div style={{ marginBottom: '1.25rem' }}>
              <h1
                style={{
                  margin: '0 0 0.5rem 0',
                  fontSize: '1.5rem',
                  fontWeight: 800,
                  color: '#222222',
                }}
              >
                Application Recovery Needed
              </h1>
              <p
                style={{
                  margin: 0,
                  fontSize: '0.925rem',
                  lineHeight: 1.6,
                  color: '#555555',
                }}
              >
                Everytime Creamery POS encountered an unexpected error. Try
                recovering the screen or reloading the application. Any offline
                orders or cart drafts already saved on this device remain intact.
              </p>
            </div>

            {referenceId && (
              <div
                style={{
                  marginBottom: '1.25rem',
                  padding: '0.625rem 0.875rem',
                  borderRadius: '0.75rem',
                  backgroundColor: '#FAF8E8',
                  border: '1px solid #E8E3C3',
                  fontSize: '0.75rem',
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                }}
              >
                <span style={{ color: '#666666', fontWeight: 600 }}>Reference ID</span>
                <span style={{ fontFamily: 'monospace', color: '#222222' }}>
                  {referenceId}
                </span>
              </div>
            )}

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: '0.75rem',
                marginBottom: '1.25rem',
              }}
            >
              <button
                type="button"
                onClick={() => reset()}
                style={{
                  flex: '1 1 10rem',
                  minHeight: '2.75rem',
                  padding: '0.625rem 1rem',
                  borderRadius: '0.75rem',
                  border: 'none',
                  backgroundColor: '#C43C1E',
                  color: '#FFFFFF',
                  fontWeight: 700,
                  fontSize: '0.875rem',
                  cursor: 'pointer',
                }}
              >
                Try Again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  flex: '1 1 10rem',
                  minHeight: '2.75rem',
                  padding: '0.625rem 1rem',
                  borderRadius: '0.75rem',
                  border: '1px solid #E8E3C3',
                  backgroundColor: '#FAF8E8',
                  color: '#222222',
                  fontWeight: 700,
                  fontSize: '0.875rem',
                  cursor: 'pointer',
                }}
              >
                Reload Application
              </button>
            </div>

            <div
              style={{
                paddingTop: '1rem',
                borderTop: '1px solid #E8E3C3',
                display: 'flex',
                justifyContent: 'space-between',
                gap: '1rem',
                fontSize: '0.8rem',
              }}
            >
              <a
                href="/staff"
                style={{ color: '#C43C1E', fontWeight: 700, textDecoration: 'none' }}
              >
                Return to Staff POS
              </a>
              <a
                href="/login"
                style={{ color: '#555555', fontWeight: 600, textDecoration: 'none' }}
              >
                Return to Login
              </a>
            </div>
          </section>
        </main>
      </body>
    </html>
  );
}
