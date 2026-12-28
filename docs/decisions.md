# Architectural & Technical Decisions

## 1. Confirmed Technical Decisions

### D-01: Framework and Routing Architecture
- **Decision**: Next.js App Router (v16.4+) with React 19 and TypeScript.
- **Rationale**: Provides native server-side rendering for quick boot times, nested layouts for the isolated Staff and Owner interfaces, and straightforward client boundaries for POS interactivity.

### D-02: Visual Identity & Color System
- **Decision**: Established a strict 5-color palette as CSS variables and Tailwind v4 theme tokens:
  - Cream Background: `#F9F7DC`
  - Clean Surface / White: `#FFFFFF`
  - Primary Accent / Red: `#C43C1E`
  - High-Contrast Text: `#222222`
  - Muted Neutral: `#777777`
- **Rationale**: Matches the warm, artisan aesthetic of an Italian-style creamery while maintaining high visual contrast for fast readability in varying ambient light conditions.

### D-03: Responsive Architecture Strategy
- **Decision**: Distinct layouts optimized by role and device rather than a generic responsive compromise:
  - **Staff Interface**: Tablet-first (landscape priority), large tap targets (minimum 44x44px), minimal scrolling, and persistent cart visibility.
  - **Owner Interface**: Desktop/tablet dashboard with expandable/collapsible sidebar navigation and data density.

### D-04: Testing Infrastructure
- **Decision**: Dual testing setup:
  - **Vitest** with JSDOM and `@testing-library/react` for fast unit tests, utility tests, and isolated component verification.
  - **Playwright** for cross-browser end-to-end testing of counter billing workflows and owner portal navigation.

### D-05: Strict Scope Boundary
- **Decision**: In Phase 0, no business calculations, cart logic, Supabase database connections, authentication providers, or payment gateways are implemented. Only structural components, routes, placeholders, design tokens, and testing frameworks are configured.

### D-06: Cart Data Model & Pure Functional State Management
- **Decision**: Implemented cart state as a pure, immutable domain model (`CartState`, `CartLineItem`, `CartItemConfiguration` in `lib/cart/cart-types.ts`). Business logic is encapsulated in deterministic pure helper functions (`addItemToCart`, `updateItemQuantity`, `removeItemFromCart`, `clearCart`) separated from presentation components.
- **Rationale**: Keeps POS state predictable, eliminates edge cases where state gets out of sync with totals, and enables fast unit testing without DOM mocks.

### D-07: Cart-Line Identity Strategy
- **Decision**: Cart lines are uniquely identified via deterministic composite string IDs:
  `generateCartLineId = (productId, size, sortedFlavorIds)`.
- **Rationale**: Products with identical options (e.g. Medio with Pistachio + Vanilla) merge by incrementing quantity, whereas products with distinct flavors or sizes remain separate line items. Sorting flavor IDs ensures order of selection does not fragment identical lines.

### D-08: Monetary Representation via Integer Paise
- **Decision**: All prices, unit costs, subtotals, and totals are strictly stored and computed as integer paise (1 INR = 100 paise). Formatting to Rupees (`₹XX.XX`) occurs exclusively at presentation boundaries via `formatPaise()`.
- **Rationale**: Prevents floating-point precision drift and currency rounding discrepancies.

### D-09: Gelato Scoop and Flavor Allocation Model
- **Decision**: Cup sizes enforce fixed scoop/flavor slots: Piccolo (1 slot), Medio (2 slots), Grande (3 slots). Configuration dialog enforces completion before enabling "Add to Ticket". Duplicate flavor selections are supported (e.g. double chocolate). Non-gelato products (espresso, affogato) bypass configuration and support instant quick-add.
- **Rationale**: Mirrors counter reality where scoop counts are physically fixed per cup size, eliminating staff input errors.

### D-10: Phase 1 Mock Prototype Boundaries & Non-Simulation of Payment
- **Decision**: The "Charge & Generate Token" button opens an informational dialogue detailing that Phase 1 is a mock prototype. No mock success receipt or fake payment notification is shown.
- **Rationale**: Preserves integrity of staff workflow testing without misleading stakeholders that financial processing or order tokens are live.

### D-11: Multiple Order Isolation & In-Memory Session Architecture (Phase 1.1)
- **Decision**: State maintains an array of independent `PosOrder` domain objects (`orders`) identified by unique non-array-index IDs and sequential tokens (`#001`, `#002`, ...). Each customer order encapsulates its own line items, product variants, modifiers, quantities, subtotals, discounts, tax previews, payment status, payment method, and timestamps. Order switching strictly decouples active ticket presentation from underlying persistent session data.
- **Rationale**: Prevents multi-customer cart collision when counter queues form. Staff can park Customer 1's order while taking Customer 2's order without data loss.

### D-12: Three-Tier Order Status Lifecycle (Phase 1.1)
- **Decision**: Implemented formal lifecycle: `PROCESSING` -> `AWAITING_PAYMENT` -> `COMPLETED`.
  - Orders enter `PROCESSING` upon initiation, remaining freely mutable.
  - Moving to `AWAITING_PAYMENT` preserves items and totals without completing the transaction or marking it paid.
  - Orders only achieve `COMPLETED` upon explicit staff confirmation of simulated payment receipt. Completed orders become read-only to prevent counter tampering or accidental line addition.
- **Rationale**: Mirrors commercial counter reality where payment collection occurs after ticket assembly, avoiding premature or unpaid order finalization.

### D-13: Per-Order Payment Isolation (Phase 1.1)
- **Decision**: Payment method (`CASH`, `UPI`, `CARD`), cash tendered, and change returned belong exclusively to the specific order being paid. Selecting a payment mode does not apply globally or complete the ticket without explicit verification.
- **Rationale**: Ensures distinct customers in the queue can pay via different channels (e.g., Customer 1 pays Cash, Customer 2 pays UPI) without crosstalk.

### D-14: Single-Screen POS Viewport & Strict Center Scroll Architecture (Phase 1.1)
- **Decision**: The POS application shell enforces `h-[100dvh] max-h-[100dvh] overflow-hidden`. The main POS header, active orders queue, left category navigation, right cart panel, cart summary, and checkout actions remain locked into fixed viewport positions. Only the center product grid has vertical scroll (`overflow-y: auto`).
- **Rationale**: Eliminates page-level scrolling fatigue on counter tablets (1024x768, 1280x800, 1366x768), ensuring critical checkout actions are always visible and within one tap.

### D-15: Removal of Dine-in/Parcel Service Type from Immediate Scope (Phase 1.1)
- **Decision**: Removed Dine-in / Parcel selector, buttons, and display labels from the active POS billing flow. The underlying domain models retain clean extensibility so service types can be reintroduced in future phases without structural refactoring.
- **Rationale**: Simplifies counter billing velocity by eliminating unnecessary clicks for items served at the counter.

---

## 2. Unresolved Business Decisions
*(Pending client / owner input — do not assume or hardcode)*

1. **Tax Configuration & Calculation Model**:
   - Is tax inclusive or exclusive in published menu prices?
   - Are different tax slabs applicable (e.g., packaged ice cream vs. dining counter)?
2. **Order Token Numbering Scheme**:
   - Does token numbering reset to 1 daily, per shift, or continuous across time?
   - Should there be separate prefixes for dine-in vs. takeaway?
3. **Receipt Issuance Protocol**:
   - Is a printed paper receipt mandatory for every transaction, or optional on customer request?
   - Will digital receipts (SMS/WhatsApp/email) be required in Phase 4?
4. **Discounts and Staff Overrides**:
   - Are discounts allowed at the counter, and do they require manager/owner PIN authorization?
5. **Cash Drawer Reconciliation**:
   - Does the Z-report require a "blind drop" (staff enters cash count before seeing system total) or standard reconciliation?

---

## 3. Assumptions Requiring Owner Confirmation

1. **Hardware Configuration**:
   - Tablet size: Assumed 10-inch to 11-inch Android or iOS tablet in landscape orientation as the primary POS counter terminal.
   - Receipt printer: Assumed standard 80mm ESC/POS thermal printer (Bluetooth or USB/Network).
2. **Offline Requirements**:
   - Initial operational assumption: Stable Wi-Fi connection in the shop. Offline tolerance and sync will be introduced in Phase 11.
3. **User Access Model**:
   - Staff will log into the counter terminal using a quick PIN or profile selector rather than requiring email/password credential input on every transaction.
4. **Flavor & Scoop Packaging**:
   - Gelato cups/cones allow fixed combinations of scoops (e.g., Piccolo = 1 flavor, Medio = 2 flavors, Grande = 3 flavors). Confirmation needed on whether flavor splitting has price surcharges.

---

## 4. Phase 3.2.2 Engineering Decisions

### D-16: Explicit Degraded localStorage-Only Checkout Mode (2026-12-09)
- **Decision**: Retain `localStorage`-only order persistence (`PersistOrderOutcome` with `kind: 'fallback'`, `backend: 'localstorage'`) as an **explicitly communicated degraded mode** when IndexedDB is unavailable, rather than blocking counter checkout solely due to IndexedDB unavailability.
- **1. Why localStorage-only checkout is retained**: Counter operations must stay resilient when a browser context temporarily lacks IndexedDB (for example, restricted browser profiles or transient IndexedDB unavailability) while `localStorage` remains writable and all checkout validation, payment, and billing-session checks pass.
- **2. What `fallback` means**: `persistOrderDurably` returns `{ kind: 'fallback', backend: 'localstorage', warning }` strictly when `isIndexedDBAvailable()` is false and the `localStorage` write succeeds. It is distinct from `durable` (IndexedDB write succeeded), `failed` (persistence failed; cart must NOT be cleared), and `uncertain` (storage exception; cart must NOT be cleared). Callers must never collapse these discriminated outcomes into a boolean.
- **3. How it differs from IndexedDB durability**: IndexedDB (`everytime_pos_offline_db`) is the primary transactional outbox with state-machine transition enforcement and sync metadata. `localStorage` is a smaller, synchronous fallback mirror without IndexedDB transactional guarantees; an order stored only in `localStorage` is not yet confirmed in the primary IndexedDB outbox.
- **4. What the cashier is told**: When `kind: 'fallback'` occurs during offline checkout, the POS surfaces an explicit non-blocking warning in `OfflineSyncStatusBar` (`Order saved locally only (IndexedDB unavailable). Automatic synchronization is not confirmed until local storage recovery succeeds.`) and marks the offline indicator as degraded local storage. When `fallback` occurs after an already server-confirmed live checkout, the POS warns that IndexedDB is unavailable and local history was saved in browser storage only.
- **5. How recovery is expected to occur**: On subsequent `StaffPOSWorkspace` mount/rehydration when IndexedDB becomes available, `recoverLocalStorageOrdersToIndexedDB` imports completed UUID-bearing `localStorage` orders that are absent from IndexedDB. Recovery preserves the original UUID (`localId`) and `idempotencyKey`, prevents duplicate imports, retains the order's non-finalized lifecycle state (`PENDING_SYNC` / `RETRYABLE_FAILURE`), preserves recorded attribution without inventing missing store/cashier/auth identity from another actor, and routes later synchronization through the existing `syncOfflineOrderToDatabase` -> `delayed_offline_orders` -> Owner review pipeline.
- **6. What happens if recovery cannot be completed**: If an IndexedDB recovery write fails (for example, quota exhaustion or storage error), the failure is surfaced explicitly in `OfflineSyncStatusBar`, and the `localStorage` order record is **never** silently discarded or deleted. While IndexedDB remains unavailable, manual/online retry in `StaffPOSWorkspace` can still submit eligible orders via the existing `runOfflineSyncBatch` fallback path without creating a second sync engine.
- **7. Why fallback must never be reported as server synchronization**: A `localStorage` write only confirms local browser persistence. Reporting it as synced or finalized would fabricate revenue, hide unsynced counter sales, and mislead staff into assuming the order reached Supabase.
- **8. Mandatory financial and transaction guarantees**: All existing invariants remain strictly enforced in degraded mode — integer paise arithmetic only (no floats), unchanged GST/CGST/SGST and payment validation, no cart clearing on `failed` or `uncertain` outcomes, preserved original client-generated UUID and idempotency key, preserved store/terminal/billing-session/cashier/`Asia/Kolkata` business-date attribution, no credentials/PINs/tokens persisted in browser storage, no refunds, and mandatory Owner review before any offline order enters finalized sales.

### D-17: Midnight Business-Date Rollover Is Per Transaction, Not Per Session (2026-12-13)
- **Decision**: The business date advances at exactly 00:00 `Asia/Kolkata` and is assigned to each new bill/order from that record's own creation (completion) instant. **There is no 2-hour midnight grace period.** Business date is never derived from the Staff session start time, and no grace window is implemented anywhere.
- **1. Session continuity**: An active Staff billing session continues across midnight. Midnight never logs the Staff member out, never stops billing, and never silently creates a second billing session. The only age limit is the existing 12-hour `STAFF_SESSION_TTL_SECONDS` authentication rule.
- **2. Where the date comes from**: Online checkout sends `p_client_completed_at = order.completedAt` and `p_business_date = null`, so PostgreSQL resolves the date authoritatively with `resolve_business_date(store_id, completed_at)`. Offline records use `resolveBusinessDate(completedAt)` in `buildOfflineTransactionRecord`. Draft tickets carry no business date and are sanitized on restore, so an overnight draft cannot freeze yesterday's date.
- **3. Pre-midnight bills keep their date**: Synchronization time is never substituted for transaction time. The original `completedAt`, client UUID, and business date survive a delayed sync or retry, so a bill paid at 23:59:59.999 IST stays on the previous business date even when it syncs after midnight.
- **4. Delayed offline orders**: The applied schema already separates `server_received_date` from `claimed_business_date`/`claimed_business_date_valid`, and Owner approval records the chosen date explicitly. This is retained unchanged; no migration was added.
- **5. Cache validation**: `validateCachedSessionContext` treats business date as informational only. It returns `currentBusinessDate` for callers that need today's IST date, but a business-date change can never invalidate an otherwise valid session. Store, terminal, staff identity, and the 12-hour TTL remain fail-closed.
- **6. Logout outcome**: Cached continuity context is cleared only after the atomic logout route returns 2xx with `success === true`. Failed, timed-out, or uncertain logout attempts preserve the cache so the cashier can retry; the client applies a bounded 15-second timeout and fails closed.

---

## 5. Task 2.4 Engineering Decisions

### D-19: Periodic Service Worker Update Check — 60-Minute Conservative Cadence (2026-12-13)
- **Decision**: A periodic service-worker update check runs on a 60-minute interval (`SERVICE_WORKER_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000`). This is a conservative safety net layered on top of existing SW lifecycle event detection (`updatefound`), online-triggered checks, and visibility-triggered checks.
- **1. Why a periodic check is added**: The existing architecture relies on worker lifecycle events and online/visibility triggers. A long-lived tab that stays visible and online but never sees a worker lifecycle change could miss an update for an extended period. The periodic check closes that gap without creating competing update logic.
- **2. Why 60 minutes**: Update detection is already handled by `updatefound` ( fires when the browser detects a new SW version) and by online/visibility triggers. A periodic check is a low-frequency safety net. 60 minutes balances detection latency against unnecessary work and battery/cpu cost on counter tablets. It is intentionally not aggressive.
- **3. Single-flight coordination**: The periodic timer uses the same `runSingleFlightUpdateCheck()` mechanism as online and visibility triggers. If a timer tick, an online event, and a visibility event all arrive while an update check is already in flight, they all reuse the same in-flight promise. No duplicate `reg.update()` calls occur.
- **4. Visible-only, online-only**: The periodic timer only triggers a check when `document.visibilityState === 'visible'` and `navigator.onLine === true`. Hidden tabs and offline tabs do not waste resources on periodic checks.
- **5. Failure is non-blocking**: A failed periodic check (network error, timeout, server error) clears the in-flight reference and does not block the next periodic check or any event-triggered check. Failed checks do not permanently disable update detection.
- **6. Cleanup**: The interval is cleared on effect cleanup/unmount. React Strict Mode double-mounting does not create duplicate timers because the cleanup function runs between mounts and nullifies the timer reference.
- **7. Relationship to other triggers**: The periodic check does not replace `updatefound`, online, or visibility triggers. It complements them. All three paths funnel through the same single-flight mechanism.

### D-18: Cold Offline Shell Recovery — Production Builds, Bounded Settle, No False Zero (2026-12-13)
- **Decision**: Cold offline shell recovery is verified against a **production build** (`next build` + `next start`) and the shell must never report a pending count it has not actually read.
- **1. Verified root cause (2026-12-13)**: A cold offline start of `/staff` served from the cached `/offline/staff` shell stayed permanently on `Reading IndexedDB...` with `0 Pending Sync`, while raw `indexedDB.open()`/`getAll()` in the same page succeeded and no page error was reported. Instrumented Playwright runs showed the React tree was **never hydrated offline**: the shell HTML and every `/_next/static/*` chunk were served by the service worker with zero failed requests, `window.next` was defined, but no DOM node had a React fiber and clicks did nothing. `lib/offline/indexedDb.ts` was never called, so the recovery effect never ran.
- **2. Why raw IndexedDB worked**: IndexedDB is a page capability and does not depend on React. The database itself was healthy. The failure was in the client bootstrap/hydration step, not in storage, and not in the recovery logic in `StaffOfflineRecoveryShell`.
- **3. Why it happens only in `next dev`**: The Next.js dev client bootstrap needs the dev HMR/debug channel, which requires the network. Offline it never completes hydration, so the server-rendered loading placeholder stays frozen with no error. The same cached shell hydrates and settles against `next start` (verified: `Recovered: 1 Pending` with the recovered record rendered, then `Recovered: 0 Pending` on an empty database). Cold offline E2E therefore runs against a production build (`playwright.config.ts`), and never reuses an already-running server that might be a dev server.
- **4. Bounded settle**: `StaffOfflineRecoveryShell` bounds the local read with `LOCAL_RECOVERY_TIMEOUT_MS` (12s). If the read does not finish, the shell leaves the loading state and shows a controlled error instead of an endless spinner.
- **5. No false zero**: while the read is in flight nothing claims an empty outbox (`Reading Local Outbox...`, `Reading IndexedDB...`); after a read failure the UI shows `Outbox Unverified` / `Local Queue Unverified` and an explicit error, never `Outbox Clear` or `0 Pending Sync`.
- **6. Retry without duplication**: a failed or timed-out read exposes `Retry Local Read`, which re-runs the same existing recovery path (no second sync engine, no new local format). Recovery is read-only apart from the existing `recoverInterruptedSyncingTransactions` transition, so retry cannot duplicate records; original UUID, idempotency key, `completedAt`, business date and attribution are unchanged (browser-verified).
- **7. Remaining limitation**: the cached shell needs JavaScript to leave the loading state. If hydration cannot run at all (dev server offline, or a shell whose chunks are unavailable), the SSR placeholder stays; the offline shell is only guaranteed on production builds whose exact chunks were cached atomically with the shell HTML.

