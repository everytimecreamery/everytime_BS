# E2E harness notes

Playwright specs in this folder run against a **production build** of the app on
`http://127.0.0.1:3000` (started by `playwright.config.ts`, bound to loopback
only) and the **local** Supabase stack:

| Service | URL |
|---|---|
| Supabase API | `http://127.0.0.1:54321` |
| Postgres | `postgresql://postgres:postgres@127.0.0.1:54322/postgres` |
| App | `http://127.0.0.1:3000` |
| Local HTTPS proxy (opt-in) | `https://127.0.0.1:3443` |

Start the local stack before running the suite (`npx supabase start`). Each
authenticated spec skips with an explicit reason when `127.0.0.1:54321` is not
reachable.

## Shared state, workers and ownership

There is one local store and one deterministic primary terminal
(`created_at ASC, id ASC`). Staff login starts or reuses the ACTIVE billing
session for that terminal and Staff logout stops it. The application has no
per-test terminal selection, so the suite cannot safely run two workers:

- `playwright.config.ts` enforces **one worker**; any other
  `PLAYWRIGHT_WORKERS` value fails at startup with an error instead of silently
  enabling unsafe concurrency (`fixtures/worker-policy.ts`);
- every spec has its own Staff cashier code and Owner email;
- a test owns a billing session only when the ACTIVE session's
  `staff_member_id` matches its own Staff row on its terminal;
- specs sign out through the real Staff logout control, and `afterEach` /
  `afterAll` call `stopOwnedActiveBillingSession` (`fixtures/local-stack.ts`).
  That helper stops a session **only** when database ownership matches its
  Staff row, re-checks ownership after a real Staff login, then uses the real
  `/api/auth/staff/logout` workflow. It never stops another Staff account's
  session and never mutates billing rows directly;
- cleanup deactivates only the Staff row the spec created or reactivated.

Tests in a file are independent (no `mode: 'serial'`); the single worker keeps
their order deterministic, and a failure in one test does not skip the rest.

## Authentication fixtures

`tests/e2e/fixtures/local-stack.ts` provides the only approved authentication
path for specs:

- `ensureTestStaff` / `ensureTestOwner` create dedicated local rows per spec
  (unique cashier code and owner email), so cleanup cannot affect other specs;
- `loginAsStaff` / `loginAsOwner` drive the real application forms;
- `logoutStaff` drives the real Staff logout control;
- `stopOwnedActiveBillingSession` performs ownership-checked cleanup through
  the real Staff login/logout route.

No spec reads `.env.local`, and no spec depends on manually configured
credentials.

## WebKit and the `Secure` session cookie

Staff and Owner session cookies are `Secure` in a production build. WebKit
stores such a cookie over plain HTTP but never sends it back, which looks like a
failed login.

The `tablet` project runs on plain HTTP by default, for one reason: the app makes
direct browser calls to the local Supabase API, which is HTTP-only. A page
served over HTTPS cannot reach it (WebKit blocks it as mixed content), so serving
the tablet project over HTTPS breaks every screen that loads data from Supabase.

Consequences:

- Specs that sign in are skipped in the `tablet` project with an explicit reason
  (`secureCookieTransportSkip` in `fixtures/local-stack.ts`). They run in the
  `chromium` project, where Chromium treats loopback as a trustworthy origin.
- `staff-logout.spec.ts` (WebKit logout acceptance) needs HTTPS and skips unless
  the tablet project is pointed at the bundled proxy:

  ```bash
  E2E_TABLET_BASE_URL=https://127.0.0.1:3443 \
    npx playwright test tests/e2e/staff-logout.spec.ts --project=tablet
  ```

  The proxy (`fixtures/https-proxy.mjs`, started by
  `fixtures/start-e2e-servers.mjs`) generates a short-lived self-signed
  certificate with `openssl` in the system temp folder and listens on
  `127.0.0.1` only. It forwards a controlled request-header allowlist, strips
  hop-by-hop and client-supplied forwarded headers, preserves `Host`/`Origin`,
  and sets its own `x-forwarded-proto: https`, `x-forwarded-host` and
  `x-forwarded-for`. Cookie security is not weakened anywhere.
- A production-like WebKit run of the whole suite would need an HTTPS Supabase
  endpoint as well. That is not available locally, so it stays a documented
  limitation.

## Optional screenshot capture

`tests/e2e/screenshots.spec.ts` is a visual capture tool, skipped by default:

```bash
E2E_CAPTURE_SCREENSHOTS=1 npx playwright test tests/e2e/screenshots.spec.ts --project=chromium
```

Images go to `test-results/screenshots` (gitignored). `E2E_SCREENSHOT_DIR` may
select a subdirectory **inside** `test-results/screenshots`; any other path is
rejected. Capture refuses to start if a target PNG already exists, so it cannot
silently overwrite earlier screenshots.

## Lint

The repository-wide ESLint baseline is large and pre-existing. To check only the
E2E harness without pretending the whole repository is clean:

```bash
npm run lint:e2e
```
