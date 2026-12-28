export type Theme = 'light' | 'dark';

export const DEFAULT_THEME: Theme = 'light';
export const THEME_COOKIE_NAME = 'everytime_theme';
export const THEME_STORAGE_KEY = 'everytime_theme';
export const THEME_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365; // 1 year

/**
 * Parses an unknown value into a valid Theme ('light' | 'dark'), or null if missing/invalid.
 */
export function parseTheme(value: unknown): Theme | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'light' || normalized === 'dark') {
    return normalized;
  }
  return null;
}

/**
 * Resolves an unknown value into a valid Theme, falling back safely to DEFAULT_THEME ('light').
 */
export function resolveTheme(value: unknown): Theme {
  return parseTheme(value) ?? DEFAULT_THEME;
}

/**
 * Reads the persisted theme cookie from document.cookie on the client.
 * Returns null if running on the server or if missing/invalid.
 */
export function readThemeCookieFromDocument(): Theme | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const pairs = document.cookie.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.slice(0, eqIndex).trim();
    if (key !== THEME_COOKIE_NAME) continue;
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
 * Persists the theme preference in a first-party cookie so Next.js Server Components
 * can render the exact theme deterministically on every request with zero flash.
 */
export function writeThemeCookie(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const validTheme = resolveTheme(theme);
  const isSecure =
    typeof window !== 'undefined' && window.location?.protocol === 'https:';
  const secureFlag = isSecure ? '; Secure' : '';
  document.cookie = `${THEME_COOKIE_NAME}=${validTheme}; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax${secureFlag}`;
}

/**
 * Reads the persisted theme from localStorage on the client (post-mount only).
 * Returns null if unavailable, missing, or invalid.
 */
export function readThemeFromLocalStorage(): Theme | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return parseTheme(raw);
  } catch {
    return null;
  }
}

/**
 * Writes the theme preference to localStorage for cross-tab synchronization and resilience.
 */
export function writeThemeToLocalStorage(theme: Theme): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, resolveTheme(theme));
  } catch {
    // Ignore storage errors (private browsing / restricted storage)
  }
}

/**
 * Applies the active theme class and data attribute to document.documentElement.
 */
export function applyThemeToDocument(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const validTheme = resolveTheme(theme);
  const root = document.documentElement;
  root.classList.toggle('dark', validTheme === 'dark');
  root.dataset.theme = validTheme;
}

/**
 * Applies the theme to the DOM and persists it to both cookie and localStorage.
 */
export function persistThemePreference(theme: Theme): void {
  const validTheme = resolveTheme(theme);
  applyThemeToDocument(validTheme);
  writeThemeCookie(validTheme);
  writeThemeToLocalStorage(validTheme);
}
