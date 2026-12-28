/**
 * Every Playwright spec in this repository drives one shared local store and
 * one deterministic primary terminal, so two workers can start/reuse and then
 * stop each other's billing session. Until per-test terminals exist, only one
 * worker is safe. Fail loudly instead of silently accepting a larger value.
 */
export const REQUIRED_PLAYWRIGHT_WORKERS = 1;

export function resolvePlaywrightWorkers(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return REQUIRED_PLAYWRIGHT_WORKERS;

  const requested = Number(raw);
  if (!Number.isInteger(requested) || requested !== REQUIRED_PLAYWRIGHT_WORKERS) {
    throw new Error(
      `Unsafe PLAYWRIGHT_WORKERS=${JSON.stringify(raw)}. The E2E suite shares one local ` +
        'store and one deterministic primary terminal, so only 1 worker is supported.'
    );
  }

  return REQUIRED_PLAYWRIGHT_WORKERS;
}
