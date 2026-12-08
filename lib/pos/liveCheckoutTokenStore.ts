/**
 * Everytime Creamery — In-Memory-Only Live Checkout Authorization Token Store
 * (Revision 6)
 *
 * Security invariants:
 * - Strictly in-memory JavaScript Map only.
 * - NEVER persists tokens to localStorage, sessionStorage, IndexedDB, or cookies.
 * - Automatically invalidates and purges tokens when:
 *     1. Cart items, quantities, prices, discount, payment method, split allocation,
 *        or UPI UTR changes (fingerprint mismatch).
 *     2. Token expiry timestamp has elapsed (with safety buffer).
 *     3. Order is completed, cancelled, cleared, or queued offline.
 */

export interface LiveCheckoutTokenEntry {
  token: string;
  authorizationId?: string | null;
  orderId: string;
  payloadHash: string;
  fingerprint: string;
  issuedAt: string;
  expiresAt: string;
  billingSessionId: string | null;
  terminalId: string | null;
}

const EXPIRY_SAFETY_BUFFER_MS = 2_000;

// Module-scoped strictly in-memory Map — never serialized to Web Storage.
const inMemoryTokenMap = new Map<string, LiveCheckoutTokenEntry>();

/**
 * Stores a freshly minted live checkout token strictly in memory.
 */
export function setLiveCheckoutToken(entry: LiveCheckoutTokenEntry): void {
  if (!entry.orderId || !entry.token) return;
  inMemoryTokenMap.set(entry.orderId, { ...entry });
}

/**
 * Retrieves a valid in-memory live checkout token ONLY if:
 * - One exists for `orderId`,
 * - Its binding `fingerprint` matches the current cart/discount/payment/UTR state, AND
 * - It has not expired.
 *
 * If expired or mismatched, the stale entry is immediately invalidated and deleted.
 */
export function getValidLiveCheckoutToken(
  orderId: string,
  expectedFingerprint: string,
  nowMs: number = Date.now()
): LiveCheckoutTokenEntry | null {
  const entry = inMemoryTokenMap.get(orderId);
  if (!entry) return null;

  if (entry.fingerprint !== expectedFingerprint) {
    inMemoryTokenMap.delete(orderId);
    return null;
  }

  const expiresMs = new Date(entry.expiresAt).getTime();
  if (!Number.isFinite(expiresMs) || expiresMs - EXPIRY_SAFETY_BUFFER_MS <= nowMs) {
    inMemoryTokenMap.delete(orderId);
    return null;
  }

  return entry;
}

/**
 * Immediately invalidates any live checkout token for a specific order.
 */
export function invalidateLiveCheckoutToken(orderId: string): void {
  if (!orderId) return;
  inMemoryTokenMap.delete(orderId);
}

/**
 * Clears all in-memory live checkout tokens (e.g., on sign-out, session stop, or test reset).
 */
export function clearAllLiveCheckoutTokens(): void {
  inMemoryTokenMap.clear();
}

/**
 * Returns the count of currently held in-memory tokens (for testing/verification).
 */
export function getLiveCheckoutTokenCount(): number {
  return inMemoryTokenMap.size;
}
