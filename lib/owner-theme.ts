import {
  DEFAULT_THEME,
  THEME_COOKIE_MAX_AGE_SECONDS,
  parseTheme,
  resolveTheme,
  type Theme,
} from '@/lib/theme';

export type { Theme };
export type OwnerThemePreference = 'explicit' | 'system';

export const OWNER_DEFAULT_THEME: Theme = DEFAULT_THEME;
export const OWNER_THEME_COOKIE_NAME = 'owner_portal_theme';
export const OWNER_THEME_STORAGE_KEY = 'owner_portal_theme';

export { parseTheme, resolveTheme };

/**
 * Reads the persisted Owner Portal theme cookie from document.cookie on the client.
 * Scoped strictly to the Owner Portal (separate from global/Staff POS theme).
 */
export function readOwnerThemeCookieFromDocument(): Theme | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const pairs = document.cookie.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.slice(0, eqIndex).trim();
    if (key !== OWNER_THEME_COOKIE_NAME) continue;
    const rawValue = pair.slice(eqIndex + 1).trim();
    try {
      return parseTheme(decodeURIComponent(rawValue));
    } catch {
      return parseTheme(rawValue);
    }
  }
  return null;
}

/**
 * Persists the Owner Portal theme preference in a first-party cookie so
 * app/owner/layout.tsx can render the exact theme on SSR with zero flash.
 */
export function writeOwnerThemeCookie(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const validTheme = resolveTheme(theme);
  const isSecure =
    typeof window !== 'undefined' && window.location?.protocol === 'https:';
  const secureFlag = isSecure ? '; Secure' : '';
  document.cookie = `${OWNER_THEME_COOKIE_NAME}=${validTheme}; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax${secureFlag}`;
}

/**
 * Reads the persisted Owner Portal theme from localStorage (post-mount only).
 */
export function readOwnerThemeFromLocalStorage(): Theme | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(OWNER_THEME_STORAGE_KEY);
    return parseTheme(raw);
  } catch {
    return null;
  }
}

/**
 * Writes the Owner Portal theme preference to localStorage for cross-tab sync and resilience.
 */
export function writeOwnerThemeToLocalStorage(theme: Theme): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(OWNER_THEME_STORAGE_KEY, resolveTheme(theme));
  } catch {
    // Ignore storage errors (private browsing / restricted storage)
  }
}

/**
 * Reads the user's OS/browser color-scheme preference (used only when no explicit
 * Owner Portal theme preference has been selected).
 */
export function readSystemThemePreference(): Theme {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return OWNER_DEFAULT_THEME;
  }
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  } catch {
    return OWNER_DEFAULT_THEME;
  }
}

/**
 * Persists an explicit Owner Portal theme selection to both cookie and localStorage.
 * Intentionally does NOT touch document.documentElement or Staff POS theme storage.
 */
export function persistOwnerThemePreference(theme: Theme): void {
  const validTheme = resolveTheme(theme);
  writeOwnerThemeCookie(validTheme);
  writeOwnerThemeToLocalStorage(validTheme);
}
