# AGENTS.md — Everytime Creamery POS

Permanent operating manual for AI coding agents (Antigravity, Claude Code, Gemini, Codex, etc.) working in this repository. Read it fully before editing anything. Rules marked **NEVER** or **MUST** are non-negotiable.

---

## 0. Quick Reference (read this if nothing else)

| Topic | Rule |
|---|---|
| Product | Business-critical POS + back office for an artisan gelato shop (India, IST) |
| Priorities | 1) Financial accuracy 2) Transaction integrity 3) Security 4) Offline reliability 5) Correct billing lifecycle 6) Historical data preservation |
| Change style | Smallest correct change. No rewrites, no drive-by refactors, no new dependencies without justification |
| Money | Integer **paise** only. Never floats. Server is authoritative |
| Owner vs Staff | Owner monitors/manages. **Only Staff login/logout** starts/stops billing |
| Offline orders | Never go straight into finalized `orders`. They go through `delayed_offline_orders` + Owner review |
| Refunds | **NO REFUNDS** is the business rule. Do not build refund flows |
| DB | Local Supabase only. **NEVER** `supabase db reset`. Production needs explicit per-operation authorization |
| Migrations | Never edit applied migrations. New forward migration + rollback script instead |
| Git | **NEVER** `git add .`, reset, clean, restore, checkout --, stash, rebase, force push. No commit/push unless asked |
| Honesty | Report failed/skipped/unverified checks as such. Never claim success without running the check |

---

## 1. Project Identity

**Everytime Creamery** is a full-stack web POS, billing and back-office platform. Two portals share one Supabase (PostgreSQL) backend with Row Level Security (RLS), atomic checkout RPCs and Realtime sync:

- **Staff Portal** `/staff` — tablet-optimized billing terminal (counter operations).
- **Owner Portal** `/owner` — desktop/tablet management desk (monitoring, reports, menu, staff, daily closure, offline-order review).

The application is already substantially built: business rules, 23 forward migrations, auth flows, billing lifecycle, offline-first checkout, and a large automated test suite exist. **This is not a greenfield project. Do not rebuild or re-architect.** Extend carefully.

---

## 2. Technology Stack (preserve it)

| Layer | Technology |
|---|---|
| Framework | Next.js 16 (App Router, Turbopack; `cacheComponents` and `partialPrefetching` enabled in `next.config.ts`) |
| UI | React 19, TypeScript (strict), Tailwind CSS v4, shadcn/ui on `@base-ui/react`, `lucide-react`, `motion`, `gsap` |
| Backend/DB | Supabase (`@supabase/supabase-js`, `@supabase/ssr`), PostgreSQL, RLS, custom SQL RPCs, Realtime, SSE |
| Local persistence | IndexedDB (offline), `localStorage` only where already used |
| Testing | Vitest (jsdom, Testing Library, pglite, embedded-postgres), Playwright (Chromium desktop + iPad gen 7 landscape), ESLint 9, `tsc --noEmit` |
| Package manager | npm |
| Dev OS | Windows 11 (see §14) |

**Restrictions:** Do not migrate frameworks, replace Supabase, add another backend, rewrite the auth architecture, downgrade packages without a verified reason, or add dependencies without stating the reason and impact first. Next.js 16 and React 19 differ from older versions you may remember — when unsure about an API, check the installed package/docs rather than guessing.

---

## 3. Repository Map

```
app/            Routes: /login, /owner (+/owner/login), /staff, api/auth/staff/*,
                api/owner/billing-stream (SSE), api/pos/health; actions/ = Server Actions
components/     owner/ (+menu/), staff/pos/ (ACTIVE POS workspace), shared/, theme/, ui/, auth/
lib/            auth/ (pin, rbac, rate-limit, staff-auth, staff-session, profile-lookup)
                billing/ (auto-activate, owner-monitoring)  cart/  pos/ (calculations, checkout,
                payments, menuCatalog, order, orderHistory, liveCheckoutTokenStore)
                offline/ (indexedDb, stateMachine, connectivity, syncEngine)
                supabase/ (client, server, orders, menu, database.types)  business-day.ts
utils/supabase/ Supabase SSR client/middleware helpers
middleware.ts   Root auth/role middleware
supabase/       migrations/ (forward), rollbacks/ (manual rollback scripts + README), snippets/
docs/           context.md, decisions.md, implementation-plan.md  (read before architectural work)
tests/          *.test.ts(x), isolated-pg-*.test.ts, pg-concurrency-*.spec.ts, e2e/ (Playwright)
```

**Known repository quirks (verify before relying on them):**
- `components/staff/*.tsx` (top level) contains older/placeholder components; the **active** POS lives in `components/staff/pos/`. Do not edit the legacy copies thinking they are live.
- `app/page.tsx` still shows legacy "Phase 0" landing copy; `app/todos/page.tsx` is a leftover Supabase starter page. Leave them unless asked.
- `lib/mock/` and `lib/mock-data/` are mock data; the live catalog comes from Supabase via `lib/pos/menuCatalog.ts`.
- Two migration files share sequence number `14` (`20261201000014_hot_chocolate_variants.sql`, `20261202000014_pre_m15_billing_lock_order_fix.sql`). Timestamps, not the number, define order. Never "fix" this by renaming applied migrations.

---

## 4. Roles & Portal Responsibilities

### Staff (OWNER of POS operations)
PIN login → session → billing activation → catalog/variants → cart → checkout (CASH / UPI / CARD, single or split) → receipt → order history → offline recording and sync → billing status visibility.

### Owner (management and monitoring)
Dashboard, sales and order history, audited payment-method corrections, billing-session monitoring (SSE), Z-report and Daily Closure, menu management (categories/items/variants), staff management (records, cashier codes, PINs, active status), review/approval of delayed offline orders.

### Critical separation
- Owner login, logout, dashboard load, navigation, refresh and monitoring **MUST NEVER** start or stop Staff billing. Owner monitoring is read-only with respect to billing lifecycle.
- The only Owner action that stops billing is the **explicit Daily Closure** through its existing authorized workflow.
- All authorization is enforced **server-side and in the database (RLS/RPC)**. Frontend role checks are UX only.

---

## 5. Authentication

- **Owner:** Supabase Auth email/password (`/login` or `/owner/login`), validated against `profiles.role = 'owner'`. Never calls the Staff billing activation workflow.
- **Staff:** Supabase `staff` accounts and store **Staff PIN** login (`staff_members`, signed `staff_session` cookie, rate limiting, append-only `staff_activity_events`).
- Guards: `requireOwner` / `requireStaff` on route entries, `middleware.ts`, `lib/auth/rbac.ts`.

**Staff login lifecycle:** validate PIN/identity → create session → resolve primary terminal → create or reuse active billing session (atomic RPC) → enter POS.

**Staff logout lifecycle:** validate session → resolve terminal → lock and validate billing session → stop it atomically → write audit events → revoke session. Must be idempotent and safe under concurrency. **If atomic logout fails, do NOT revoke the session through an unsafe fallback** — preserve the session/cookies so the user can retry.

Never log, persist, cache or echo PINs, passwords, JWTs, cookies or service-role keys.

---

## 6. Billing Sessions

- One primary/default terminal per store, resolved **deterministically** (`created_at ASC, id ASC`). Never random or arbitrary selection.
- Keep these states distinct, never conflate them: terminal online/offline · billing ON/OFF · staff authenticated/unauthenticated · backend reachable/unreachable · offline orders pending sync · delayed orders pending Owner review.
- A terminal being offline does **not** mean billing stopped. An Owner viewing a session does **not** mean the Owner activated it.
- Never mutate historical billing sessions just to make the UI show a preferred status.
- Lock ordering matters (store-scoped billing locks). Do not reorder locks in RPCs without reading migrations 20 and 21 and the lock-order fix migration.

---

## 7. Database

Supabase PostgreSQL is the system of record. Key objects include `stores`, `terminals`, `profiles`, `staff_members`, `billing_sessions`, `staff_activity_events`, menu tables (items/variants/addons/categories), `orders`, order items, `payments`, `delayed_offline_orders`, corrections, Z-reports, live checkout authorizations, plus immutability triggers.

**Always inspect before changing behavior:** `lib/supabase/database.types.ts`, the relevant migrations, existing RPCs and RLS policies, and existing queries. Never assume a column or table shape.

**Integrity requirements:** preserve foreign keys, store isolation, cashier/terminal/billing-session/business-date attribution, payment records and historical data. Use transactions and proper locking for financial operations. Preserve idempotency. Validate money on the server. Soft-delete menu data (`is_archived`) — distinct from daily availability (`is_available`).

### Migration rules
- Applied migrations (especially 19–21: auto billing activation, staff login/logout lifecycle, lifecycle security hardening) are part of the established system. **Never edit an applied migration to change behavior.**
- For a genuine schema change: inspect schema → justify → write a **new forward migration** with the next timestamp → write a matching **rollback script** in `supabase/rollbacks/` → review data safety → test locally → get explicit authorization before anything destructive.
- **NEVER** run `supabase db reset` / `npx supabase db reset`. **NEVER** truncate or delete historical orders, payments, receipts, billing sessions or audit events.
- Do not weaken RLS to fix a frontend error. Do not make private tables public to solve an auth problem.

---

## 8. Checkout & Financial Integrity

Existing atomic server functions: `complete_pos_checkout`, `complete_pos_checkout_as_staff`, `prepare_live_checkout`, `prepare_live_checkout_as_staff`, `correct_payment_method` (audited). App wrappers live in `lib/supabase/orders.ts` and `app/actions/orders.ts`.

**Flow:** product selection → cart → total preview → `prepare_live_checkout` (short-lived authorization token) → payment confirmation → server validation → atomic order completion → payment recording → receipt/history. The cart is cleared **only after valid server acknowledgement**. Order UUIDs are client-generated; the server enforces idempotency.

**Money rules:**
- Integer paise everywhere. **No floating-point financial arithmetic.**
- Preserve GST math and CGST/SGST split parity, discounts (server-bounded), variant pricing, receipt calculations, and the rule that payment totals must exactly equal the order total.
- Never trust frontend totals. Never finalize an order with an invalid payment total.
- Product rules live in code (e.g., gelato locked to the 85g base portion). Do not duplicate or alter them casually.

**Payment honesty:** the UI must distinguish locally recorded payment info, staff-reported confirmation, and server-confirmed state. Offline UPI/card must never appear verified or server-confirmed. Never fabricate a successful payment response. **NO REFUNDS** is the business rule — do not add refund features. (If you encounter refund-related schema/code, report it rather than extending it.)

---

## 9. Offline-First Architecture (highest-risk area)

Staff can keep recording sales while the backend is unreachable, without fabricating finalized sales.

| Module | Responsibility |
|---|---|
| `lib/offline/indexedDb.ts` | DB `everytime_pos_offline_db`; stores `transactions`, `draft_tickets`, `session_context`, `sync_metadata`; sanitizes sensitive fields |
| `lib/offline/stateMachine.ts` | Transaction states: `DRAFT → LOCAL_PERSISTED → PENDING_SYNC → SYNCING → (RETRYABLE_FAILURE) → SERVER_CONFIRMED / PENDING_OWNER_REVIEW → COMPLETED`, plus `SERVER_REJECTED`, `MANUAL_REVIEW`. Never skip states |
| `lib/offline/connectivity.ts` | Browser + backend reachability, auth expiry, clock skew. `navigator.onLine === true` does NOT mean Supabase is reachable |
| `lib/offline/syncEngine.ts` | Single-flight sync, multi-tab coordination (Web Locks, BroadcastChannel, localStorage TTL lease fallback), exponential backoff + jitter, retry limits, duplicate recovery, store/cashier validation, manual review, auth-expiry handling |
| `app/api/pos/health/route.ts` | Read-only connectivity/auth probe. Never turn it into a billing mutation endpoint |
| `components/staff/pos/OfflineSyncStatusBar.tsx` | Must display true sync state |
| `components/staff/pos/StaffPOSWorkspace.tsx` | High-impact integration point (cart, checkout, billing, IndexedDB, draft recovery, sync). Inspect thoroughly before editing |

**Offline checkout:** persist locally (excluding sensitive fields and live-checkout tokens) → `PENDING_SYNC` → keep payment status honest/unconfirmed → keep visible in history → **persist before clearing the cart** → wait for connectivity.

**Reconnect sync:** check connectivity → validate auth → validate store/cashier → check whether already committed → reuse the **original client-generated UUID** → submit through the existing safe server workflow → row lands in `delayed_offline_orders` → state `PENDING_OWNER_REVIEW`. A timeout after DB commit **must not** create a duplicate: always check server-side order status before retrying.

**Strip before persisting anywhere offline:** PINs, passwords, JWTs, service-role keys, live checkout tokens, cookies, authorization headers. Do not weaken this. Do not create a competing sync engine.

### Delayed offline order review
`PENDING_SYNC → PENDING_OWNER_REVIEW → Owner review → APPROVED (promoted to finalized order) | REJECTED (reviewed/rejected)`.
Before approval, an offline order must not appear in finalized sales, completed orders or finalized payments. After approval, original transaction identity, cashier, terminal, billing session and business date are preserved. **Never bypass or silently auto-approve Owner review.**

---

## 10. Phase Status

- **Phase 3 (offline-first checkout):** reported verified via 7 live E2E scenarios (online checkout, offline checkout, refresh/restart recovery, reconnect sync, duplicate prevention after commit timeout, Owner review/approval, Staff billing lifecycle + Owner isolation) and a reported 59 files / 577 tests passing. **These are historical results. Do not assume later changes are tested — re-run the checks.**
- **Phase 3.1 (completed, verified 2026-12-08): PWA + cold offline recovery.** Implemented `app/manifest.ts`, brand icons (`public/icons/*`), PWA metadata/headers, versioned Service Worker (`public/sw.js`, `lib/pwa/cachePolicy.ts`), client SW lifecycle with checkout-safe update deferral (`lib/pwa/serviceWorkerClient.ts`), and anonymous offline recovery shell (`/offline/staff`, `StaffOfflineRecoveryShell`) integrated with `OfflineSyncStatusBar` and `StaffPOSWorkspace`. Verified via automated Vitest suites (SW lifecycle, cache security exclusions, atomic precaching, offline shell recovery, auth-expired sync pause) and live Chromium Desktop + iPad gen 7 landscape persistent-profile E2E against local Supabase (cold browser restart offline → direct `/staff` navigation → IndexedDB pending transaction & active draft recovery → reconnect idempotent sync → Owner approval → Staff/Owner billing isolation). **Remaining limitations:** first-ever visit requires internet to install the SW; cold offline launch keeps checkout/billing locked until online authentication is re-verified; `SW_CACHE_VERSION` must be bumped in `public/sw.js` and `lib/pwa/cachePolicy.ts` on shell/SW releases; physical iOS Safari/Android Chrome Add-to-Home-Screen and live two-release SW upgrade banner transitions have not yet been hardware-verified.

### Service worker security rules (Phase 3.1)
**Never cache:** auth tokens, PINs, passwords, cookies, private API responses, Server Action responses, payment responses, Supabase Auth/REST/Realtime/Storage traffic. Authentication and payment requests stay **network-only**. Do not bypass auth to make the offline app look functional; if Staff auth can't be validated offline, preserve drafts/pending transactions without silently creating an authenticated session. Owner Portal stays authenticated and online. A first-ever visit needs internet to install the service worker — never claim otherwise.

---

## 11. Timezone & Business Date

- Timezone: `Asia/Kolkata`. Business-day cutoff is midnight (`business_day_cutoff_hour = 0`).
- Use the existing `resolveBusinessDate` / `lib/business-day.ts`. Do not substitute browser-local time or UTC date shortcuts.
- Order dates, billing sessions, receipts, reports and Z-reports must stay consistent with it.

---

## 12. Security

- Enforce authorization on the server **and** in the database (RLS, RPC privileges). Validate session expiry and revocation. Validate store-level access. Validate all inputs.
- No client trust for totals, prices, settlement or billing state.
- Secrets: never expose or commit service-role keys, DB passwords, auth secrets, staff PINs, payment credentials or customer data. `.env.local` must never be edited, printed or committed. If you find a secret in the repo or logs, **do not repeat it** — report the exposure and recommend rotation.
- No sensitive data in IndexedDB or service worker caches.
- Keep `supabase-backup-*.sql` files out of any commit/logs; treat them as sensitive.

---

## 13. Code Quality & UI Conventions

**Do:** use TypeScript, existing folder structure, existing utilities, action patterns, validation schemas and test conventions. Handle errors explicitly. Keep business rules on the server. Make financial/auth flows atomic. Reuse components.

**Avoid:** `any` (document it if unavoidable), duplicated business logic, direct DB mutations from components, silent error swallowing, fake success states, arbitrary timeouts as sync logic, unsafe retries, monolithic components when a safe extraction exists, unrelated refactors.

**UI:** keep the existing visual identity and responsive/dark-mode behavior. Inspect the component and its neighbors first. No new design system. Optimize for clarity for store employees at the counter (tablet, touch targets, speed). After UI changes, check both Staff (iPad landscape) and Owner (desktop) layouts where relevant.

---

## 14. Windows 11 / PowerShell Environment

- Shell is PowerShell on Windows. Use `;` (or separate commands) rather than `&&` unless the shell is confirmed to support it. Use backslash-safe quoting for paths; the repo lives under a user directory path with no spaces expected, but quote paths anyway.
- Do not use Unix-only commands (`rm -rf`, `grep`, `sed`, `cat`) in scripts you commit. Prefer cross-platform npm scripts.
- Dev server, Playwright and local Supabase can hold ports and file locks. Stop background tasks you started before finishing. Never leave long-running processes behind.
- CRLF/LF: do not mass-reformat line endings; `git diff --check` must stay clean.

---

## 15. Testing & Quality Gates

Before changing existing behavior: find related tests, understand the expected behavior, add tests for the new behavior, and keep regression tests. Prefer test-first for bug fixes (reproduce, then fix).

**Gates (confirm exact script names in `package.json` first; run those that apply):**
```
npm run type-check      # or: npx tsc --noEmit
npm test                # Vitest
npm run build
git diff --check
npx eslint <modified and new files>
npm run lint:e2e        # scoped E2E harness lint (see the baseline note below)
npx playwright test <affected spec>   # for UI / workflow changes
```

**ESLint baseline:** the whole-repository ESLint run is not clean and has not been
for a long time (several hundred pre-existing errors outside the test harness).
Do not mass-fix unrelated files to make `npx eslint .` green. Lint changed files,
and use `npm run lint:e2e` (`eslint tests/e2e`) for the E2E harness — it is clean
and must stay clean. Compare the whole-repository counts before and after a change
instead of expecting zero.

**E2E harness:** see `tests/e2e/README.md` for the local Supabase requirement, the
single-worker serialisation, the shared authentication fixtures and the WebKit /
local-HTTPS limitation.

**Priority test areas:** Staff/Owner auth and role authorization · billing activation/stop and Owner isolation · checkout, GST, payment recording, receipts, order history · IndexedDB persistence and recovery · state-machine transitions · retry/idempotency/duplicate prevention · delayed offline orders and Owner approval · business-date handling · store isolation · security restrictions.

**Never** weaken or delete assertions to get green. Report failed, skipped, blocked and unverified tests honestly. Database-touching tests run against local/embedded Postgres only.

---

## 16. Git Rules

The working tree may hold user changes from earlier phases. Before any edit run `git status --short` and `git branch --show-current`, and preserve everything that is already modified.

**Forbidden unless the user explicitly authorizes it:** `git reset`, `git clean`, `git restore`, `git checkout --`, `git stash`, `git rebase`, force push, `git add .`/`git add -A`. Do not stage automatically. Do not commit or push unless asked; if asked to commit, stage only explicitly reviewed files. Never delete temp files or user data without verifying their purpose.

---

## 17. Environment & Production Safety

- Develop against **local Supabase**. The production project is `guvdawwjgxwvdqqedvfy` (Mumbai) — listed for awareness only. **NEVER** connect to it or mutate it without explicit authorization for that specific operation.
- Before any DB command: identify the active project, verify the target environment, state whether it reads or writes, assess the effect on historical records, check migration status, confirm rollback safety.
- Never run `db reset`. Never truncate historical tables.
- If a verification run creates temporary test accounts/sessions, deactivate/clean them up afterwards (leave zero active billing sessions) without deleting historical records.

---

## 18. Agent Working Procedure

Follow these steps for **every** task.

1. **Understand** — read this file, `package.json`, `docs/context.md`, `docs/decisions.md`, the relevant components, server actions, RPCs, migrations and tests. Do not start editing immediately.
2. **Assess** — exact problem, root cause, affected components, and risk for DB / auth / financial / offline / regression.
3. **Plan** — a concise plan. Prefer small, targeted changes. For anything touching checkout, billing lifecycle, offline sync, RLS or migrations, present the plan and risks before editing.
4. **Implement** — smallest correct change, reuse existing utilities, preserve business rules, no unrelated refactors.
5. **Verify** — run the gates in §15 and read the actual output. Do not claim success from assumption.
6. **Review** — inspect `git diff`, modified files, security and database impact, test results, and that pre-existing working-tree changes are untouched.
7. **Report** — use the template below.

### Final report template
1. Problem identified · 2. Root cause · 3. Implementation · 4. Files created · 5. Files modified · 6. Database changes (if any) · 7. Tests executed · 8. Results (including failures/skips) · 9. Remaining limitations / unverified items · 10. `git status --short` · 11. Confirmation that no unauthorized commit, push, staging, or production access occurred.

### When to stop and ask
Stop and ask the user instead of proceeding when: the change needs a migration or RLS change · it would alter checkout, billing lifecycle, offline sync, or state-machine behavior beyond the requested scope · requirements conflict with a rule in this file · required context (store, cashier, terminal, billing session) is missing — **fail safely; never invent fallbacks** · a command could be destructive or touch production.

---

## 19. Skills Guidance (Antigravity / installed skills)

Use skills when they match; they supplement, never override, this file. If a skill's advice conflicts with a rule here, this file wins.

| Situation | Skill(s) to consult |
|---|---|
| Supabase Auth/SSR/Realtime/RPC/RLS/CLI work | `supabase`, `supabase-postgres-best-practices` (project-level, `.agents/skills/`) |
| Query/index/locking/RLS performance | `supabase-postgres-best-practices`, `postgresql-best-practices` |
| New features or non-trivial changes | `brainstorming` → `writing-plans` → `executing-plans` |
| Bug fixes and new logic | `test-driven-development` |
| Before declaring any task done | `verification-before-completion` |
| E2E / browser verification | `playwright`, `playwright-cli`, `webapp-testing` |
| Auth, payments, service worker, secrets, RLS review | `security-best-practices`, `security-threat-model`, `code-security` |
| Reviewing a finished change | `requesting-code-review` |
| UI/React/Next performance and patterns | `vercel-react-best-practices`, `vercel-composition-patterns`, `web-design-guidelines`, `frontend-design` |
| Failing CI | `gh-fix-ci` |
| Isolated risky work | `using-git-worktrees` (create a worktree; do not use stash/reset) |
| Parallel independent subtasks | `dispatching-parallel-agents`, `subagent-driven-development` — never parallelize edits to the same file or to checkout/billing/offline-sync code |

Do not use skills built for other stacks (MongoDB, Prisma, Hugging Face, etc.) in this project. Do not install new skills or modify `skills-lock.json` without being asked.

---

## 20. NON-NEGOTIABLE BUSINESS RULES

1. Owner is for management and monitoring.
2. Staff is responsible for POS operations.
3. Staff login starts or reuses the billing session.
4. Staff logout stops the relevant active billing session.
5. Owner login must not activate billing.
6. Owner logout must not stop Staff billing.
7. Owner monitoring is read-only with respect to billing lifecycle.
8. Owner may explicitly perform Daily Closure through the existing workflow.
9. Offline transactions are persisted before their cart is cleared.
10. Offline orders never automatically enter finalized sales.
11. Offline orders require the existing Owner review workflow.
12. Transaction retries remain idempotent.
13. Payment status is never fabricated.
14. Server-side checkout validation is authoritative.
15. Historical records are preserved.
16. Store, cashier, terminal, billing session and business-date attribution stay correct.
17. NO REFUNDS.
18. Authentication secrets are never persisted in IndexedDB or service worker caches.
19. Production database access requires explicit authorization.
20. Never reset the database or delete historical records.

---

## 21. Maintaining This File

Update this file when architecture, business rules, scripts or phase status change. Keep it factual: record verified results with dates, mark unverified claims as unverified, and remove stale statements instead of letting them accumulate. If the code and this file disagree, trust the code, flag the discrepancy to the user, and propose the doc fix.