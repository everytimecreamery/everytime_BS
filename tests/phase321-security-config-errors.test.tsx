import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mockCreateBrowserClient = vi.fn<(...args: unknown[]) => unknown>(() => ({
  auth: {},
}));
const mockCreateServerClient = vi.fn<(...args: unknown[]) => unknown>(() => ({
  auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
}));

vi.mock('@supabase/ssr', () => ({
  createBrowserClient: (...args: unknown[]) => mockCreateBrowserClient(...args),
  createServerClient: (...args: unknown[]) => mockCreateServerClient(...args),
}));

import { getSupabasePublicConfig } from '@/utils/supabase/config';
import { createClient as createBrowserClientWrapper } from '@/utils/supabase/client';
import { createClient as createServerClientWrapper } from '@/utils/supabase/server';
import { updateSession } from '@/utils/supabase/middleware';
import { createServerAdminClient } from '@/lib/supabase/server';
import {
  buildContentSecurityPolicy,
  buildGlobalSecurityHeaders,
  isProductionHttpsDeployment,
} from '@/lib/security/headers';
import nextConfig from '@/next.config';
import AppError from '@/app/error';
import GlobalError from '@/app/global-error';

describe('Phase 3.2.1 — Environment Configuration, Security Headers & Error Boundaries', () => {
  const originalEnv: Record<string, string | undefined> = {};
  const managedKeys = [
    'NEXT_PUBLIC_SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'NEXT_PUBLIC_APP_URL',
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of managedKeys) {
      originalEnv[key] = process.env[key];
    }
  });

  afterEach(() => {
    for (const key of managedKeys) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  describe('1. Supabase fail-closed configuration & zero production fallbacks', () => {
    it('fails explicitly when NEXT_PUBLIC_SUPABASE_URL is missing or whitespace', () => {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
      delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

      expect(() => getSupabasePublicConfig()).toThrow(
        /NEXT_PUBLIC_SUPABASE_URL must be set/
      );

      process.env.NEXT_PUBLIC_SUPABASE_URL = '   ';
      expect(() => getSupabasePublicConfig()).toThrow(
        /NEXT_PUBLIC_SUPABASE_URL must be set/
      );
    });

    it('fails explicitly when NEXT_PUBLIC_SUPABASE_URL is malformed or non-http(s)', () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'not-a-valid-url';
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';

      expect(() => getSupabasePublicConfig()).toThrow(
        /NEXT_PUBLIC_SUPABASE_URL must be a valid http\(s\) URL/
      );

      process.env.NEXT_PUBLIC_SUPABASE_URL = 'ftp://invalid.example.com';
      expect(() => getSupabasePublicConfig()).toThrow(
        /NEXT_PUBLIC_SUPABASE_URL must use http: or https:/
      );
    });

    it('fails explicitly when both public anon and publishable keys are missing', () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

      expect(() => getSupabasePublicConfig()).toThrow(
        /NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY or NEXT_PUBLIC_SUPABASE_ANON_KEY must be set/
      );

      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = '   ';
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = '';
      expect(() => getSupabasePublicConfig()).toThrow(
        /NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY or NEXT_PUBLIC_SUPABASE_ANON_KEY must be set/
      );
    });

    it('rejects browser, server, middleware, and admin client creation instead of falling back to production', async () => {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;

      expect(() => createBrowserClientWrapper()).toThrow(
        /NEXT_PUBLIC_SUPABASE_URL/
      );

      const fakeCookieStore = {
        getAll: () => [],
        set: vi.fn(),
      } as unknown as Parameters<typeof createServerClientWrapper>[0];

      expect(() => createServerClientWrapper(fakeCookieStore)).toThrow(
        /NEXT_PUBLIC_SUPABASE_URL/
      );

      const req = new NextRequest('http://localhost:3000/login');
      await expect(updateSession(req)).rejects.toThrow(
        /NEXT_PUBLIC_SUPABASE_URL/
      );

      expect(() => createServerAdminClient()).toThrow(
        /NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY/
      );

      expect(mockCreateBrowserClient).not.toHaveBeenCalled();
      expect(mockCreateServerClient).not.toHaveBeenCalled();
    });

    it('creates browser, server, and middleware clients with explicitly configured values', async () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'local-test-anon-key';
      delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

      createBrowserClientWrapper();
      expect(mockCreateBrowserClient).toHaveBeenCalledWith(
        'http://127.0.0.1:54321',
        'local-test-anon-key'
      );

      const fakeCookieStore = {
        getAll: () => [],
        set: vi.fn(),
      } as unknown as Parameters<typeof createServerClientWrapper>[0];
      createServerClientWrapper(fakeCookieStore);
      expect(mockCreateServerClient).toHaveBeenCalledWith(
        'http://127.0.0.1:54321',
        'local-test-anon-key',
        expect.any(Object)
      );

      const req = new NextRequest('http://localhost:3000/login');
      await updateSession(req);
      expect(mockCreateServerClient).toHaveBeenLastCalledWith(
        'http://127.0.0.1:54321',
        'local-test-anon-key',
        expect.any(Object)
      );
    });

    it('prefers NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY when both public keys are set', () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_local';
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'legacy-anon-key';

      expect(getSupabasePublicConfig()).toEqual({
        supabaseUrl: 'http://127.0.0.1:54321',
        supabaseKey: 'sb_publishable_local',
      });
    });

    it('contains no hardcoded production project reference or JWT fallback in Supabase utility modules', () => {
      const filesToInspect = [
        'utils/supabase/config.ts',
        'utils/supabase/client.ts',
        'utils/supabase/server.ts',
        'utils/supabase/middleware.ts',
        'lib/supabase/server.ts',
      ];

      for (const relPath of filesToInspect) {
        const content = fs.readFileSync(
          path.join(process.cwd(), relPath),
          'utf-8'
        );
        expect(content).not.toContain('guvdawwjgxwvdqqedvfy');
        expect(content).not.toContain('eyJhbGci');
      }
    });
  });

  describe('2. Global HTTP security headers & CSP', () => {
    it('configures global security headers in next.config.ts while preserving PWA headers', async () => {
      expect(typeof nextConfig.headers).toBe('function');
      const rules = await nextConfig.headers!();

      const globalRule = rules.find((r) => r.source === '/:path*');
      expect(globalRule).toBeDefined();

      const headerMap = new Map(
        (globalRule?.headers ?? []).map((h) => [h.key, h.value])
      );
      expect(headerMap.get('X-Frame-Options')).toBe('DENY');
      expect(headerMap.get('X-Content-Type-Options')).toBe('nosniff');
      expect(headerMap.get('Referrer-Policy')).toBe(
        'strict-origin-when-cross-origin'
      );
      expect(headerMap.get('Permissions-Policy')).toContain('camera=()');
      expect(headerMap.get('Permissions-Policy')).toContain('microphone=()');
      expect(headerMap.get('Permissions-Policy')).toContain('geolocation=()');

      const csp = headerMap.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("worker-src 'self'");
      expect(csp).toContain("manifest-src 'self'");

      // Preserve Phase 3.1 PWA rules
      expect(rules.some((r) => r.source === '/sw.js')).toBe(true);
      expect(rules.some((r) => r.source === '/offline/staff')).toBe(true);
    });

    it('emits HSTS, wss Supabase Realtime connect-src, and strips unsafe-eval in production HTTPS deployments', () => {
      const prodOptions = {
        nodeEnv: 'production',
        appUrl: 'https://pos.everytimecreamery.example',
        supabaseUrl: 'https://demo-project.supabase.co',
      };

      expect(isProductionHttpsDeployment(prodOptions)).toBe(true);

      const headers = buildGlobalSecurityHeaders(prodOptions);
      const headerMap = new Map(headers.map((h) => [h.key, h.value]));

      expect(headerMap.get('Strict-Transport-Security')).toBe(
        'max-age=31536000; includeSubDomains'
      );

      const csp = headerMap.get('Content-Security-Policy') ?? '';
      expect(csp).toContain('https://demo-project.supabase.co');
      expect(csp).toContain('wss://demo-project.supabase.co');
      expect(csp).toContain('upgrade-insecure-requests');
      expect(csp).not.toContain("'unsafe-eval'");
    });

    it('keeps local HTTP development and local production-build testing functional without HSTS or upgrade-insecure-requests', () => {
      const localProdOptions = {
        nodeEnv: 'production',
        appUrl: 'http://localhost:3000',
        supabaseUrl: 'http://127.0.0.1:54321',
      };

      expect(isProductionHttpsDeployment(localProdOptions)).toBe(false);

      const headers = buildGlobalSecurityHeaders(localProdOptions);
      const headerMap = new Map(headers.map((h) => [h.key, h.value]));

      expect(headerMap.has('Strict-Transport-Security')).toBe(false);

      const csp = buildContentSecurityPolicy(localProdOptions);
      expect(csp).toContain('http://127.0.0.1:54321');
      expect(csp).toContain('ws://127.0.0.1:54321');
      expect(csp).not.toContain('upgrade-insecure-requests');
      expect(csp).not.toContain("'unsafe-eval'");
    });
  });

  describe('3. Repository hygiene (.gitignore, .env.example, starter route cleanup)', () => {
    it('ignores supabase-backup-*.sql in the committed .gitignore', () => {
      const gitignore = fs.readFileSync(
        path.join(process.cwd(), '.gitignore'),
        'utf-8'
      );
      const lines = gitignore.split(/\r?\n/).map((line) => line.trim());
      expect(lines).toContain('supabase-backup-*.sql');
    });

    it('documents required environment variables in .env.example without real secrets', () => {
      const envExample = fs.readFileSync(
        path.join(process.cwd(), '.env.example'),
        'utf-8'
      );
      expect(envExample).toContain('NEXT_PUBLIC_SUPABASE_URL=');
      expect(envExample).toContain('NEXT_PUBLIC_SUPABASE_ANON_KEY=');
      expect(envExample).toContain('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=');
      expect(envExample).toContain('SUPABASE_SERVICE_ROLE_KEY=');
      expect(envExample).not.toContain('guvdawwjgxwvdqqedvfy');
      expect(envExample).not.toContain('eyJhbGci');
    });

    it('removes the unused app/todos/page.tsx starter route', () => {
      expect(
        fs.existsSync(path.join(process.cwd(), 'app/todos/page.tsx'))
      ).toBe(false);
    });
  });

  describe('4. App and Global Error Boundaries', () => {
    it('renders AppError safely without exposing internal error messages or SQL details and triggers reset()', () => {
      const reset = vi.fn();
      const sensitiveError = Object.assign(
        new Error(
          'FATAL: relation "orders" failed with SUPABASE_SERVICE_ROLE_KEY=secret_123 for customer@example.com'
        ),
        { digest: 'ERR_DIGEST_42' }
      );

      render(<AppError error={sensitiveError} reset={reset} />);

      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByText('Something went wrong')).toBeInTheDocument();
      expect(screen.getByText('ERR_DIGEST_42')).toBeInTheDocument();

      // Must never leak internal exception text, SQL, secrets, or customer data
      expect(screen.queryByText(/relation "orders"/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/secret_123/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/customer@example\.com/i)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Try Again/i }));
      expect(reset).toHaveBeenCalledTimes(1);

      expect(
        screen.getByRole('link', { name: /Return to Staff POS/i })
      ).toHaveAttribute('href', '/staff');
      expect(
        screen.getByRole('link', { name: /Return to Login/i })
      ).toHaveAttribute('href', '/login');
    });

    it('suppresses non-opaque error.digest values in AppError', () => {
      const reset = vi.fn();
      const leakyDigestError = Object.assign(new Error('boom'), {
        digest: 'SELECT * FROM payments WHERE secret=abc',
      });

      render(<AppError error={leakyDigestError} reset={reset} />);

      expect(screen.queryByText(/SELECT \* FROM/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Reference ID/i)).not.toBeInTheDocument();
    });

    it('renders GlobalError with safe recovery actions, opaque digest handling, and zero secret exposure', () => {
      const reset = vi.fn();
      const sensitiveError = Object.assign(
        new Error('Postgres password authentication failed: pg_secret_999'),
        { digest: 'GLOBAL_REF_99' }
      );

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        render(<GlobalError error={sensitiveError} reset={reset} />);
      } finally {
        errorSpy.mockRestore();
      }

      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(
        screen.getByText('Application Recovery Needed')
      ).toBeInTheDocument();
      expect(screen.getByText('GLOBAL_REF_99')).toBeInTheDocument();

      expect(screen.queryByText(/pg_secret_999/i)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/password authentication/i)
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Try Again/i }));
      expect(reset).toHaveBeenCalledTimes(1);

      expect(
        screen.getByRole('link', { name: /Return to Staff POS/i })
      ).toHaveAttribute('href', '/staff');
      expect(
        screen.getByRole('link', { name: /Return to Login/i })
      ).toHaveAttribute('href', '/login');
    });
  });
});
