import { defineConfig, devices } from '@playwright/test';
import { resolvePlaywrightWorkers } from './tests/e2e/fixtures/worker-policy';

/**
 * Every E2E spec drives one shared local store and one deterministic primary
 * terminal, and Staff login/logout starts and stops the billing session on that
 * terminal. Concurrency therefore creates real contention (a second login
 * reuses the first session, and the first logout then stops it for everyone).
 * Until per-test terminals exist, the suite enforces one worker. A larger
 * PLAYWRIGHT_WORKERS value fails loudly (see fixtures/worker-policy.ts).
 */
const WORKERS = resolvePlaywrightWorkers(process.env.PLAYWRIGHT_WORKERS);
const APP_PORT = process.env.E2E_APP_PORT || '3000';
const DEFAULT_BASE_URL =
  process.env.PLAYWRIGHT_BASE_URL || `http://127.0.0.1:${APP_PORT}`;

// The local Supabase stack is plain HTTP, so the tablet project runs on HTTP by
// default (see tests/e2e/README.md: WebKit blocks the app's direct HTTP Supabase
// calls from an HTTPS page). WebKit also drops the production `Secure` session
// cookie over HTTP, so specs that need it are skipped there unless
// E2E_TABLET_BASE_URL points at the bundled local HTTPS proxy.
const HTTPS_PORT = Number(process.env.E2E_HTTPS_PORT || 3443);
const TABLET_BASE_URL = process.env.E2E_TABLET_BASE_URL || DEFAULT_BASE_URL;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: WORKERS,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: 'list',
  use: {
    baseURL: DEFAULT_BASE_URL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'tablet',
      use: {
        ...devices['iPad (gen 7) landscape'],
        baseURL: TABLET_BASE_URL,
        ignoreHTTPSErrors: true,
      },
    },
  ],
  // E2E runs against a production build on purpose: a `next dev` server cannot
  // hydrate the cached offline shell (its HMR/debug channel needs the network),
  // which strands cold offline recovery on "Reading IndexedDB...".
  webServer: {
    // `next start` plus the local HTTPS proxy for the tablet project, in one
    // process (single webServer entry = one readiness URL).
    command: 'npm run build && node tests/e2e/fixtures/start-e2e-servers.mjs',
    url: `http://127.0.0.1:${APP_PORT}`,
    env: { E2E_HTTPS_PORT: String(HTTPS_PORT), E2E_APP_PORT: APP_PORT },
    // Never reuse an already-running (possibly dev) server: that would silently
    // reintroduce the dev-only hydration failure the cold-offline test guards.
    reuseExistingServer: false,
    timeout: 300 * 1000,
  },
});
