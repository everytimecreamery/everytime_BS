'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  OWNER_DEFAULT_THEME,
  OWNER_THEME_STORAGE_KEY,
  parseTheme,
  persistOwnerThemePreference,
  readOwnerThemeCookieFromDocument,
  readOwnerThemeFromLocalStorage,
  readSystemThemePreference,
  resolveTheme,
  writeOwnerThemeCookie,
  writeOwnerThemeToLocalStorage,
  type OwnerThemePreference,
  type Theme,
} from '@/lib/owner-theme';

export interface OwnerThemeContextValue {
  theme: Theme;
  preference: OwnerThemePreference;
  setTheme: (nextTheme: Theme) => void;
  toggleTheme: () => void;
}

const OwnerThemeContext = createContext<OwnerThemeContextValue | null>(null);

interface OwnerThemeProviderProps {
  /**
   * Server-resolved Owner Portal theme read from the request cookie in app/owner/layout.tsx.
   * Ensures deterministic SSR and zero-mismatch initial client hydration.
   */
  initialTheme?: Theme;
  /**
   * True when the server read an explicit valid owner_portal_theme cookie on the request.
   * When false, CSS @media (prefers-color-scheme: dark) prevents flash before hydration
   * and post-mount sync resolves stored or system preference cleanly.
   */
  hasServerPreference?: boolean;
  children: React.ReactNode;
}

export function OwnerThemeProvider({
  initialTheme = OWNER_DEFAULT_THEME,
  hasServerPreference = false,
  children,
}: OwnerThemeProviderProps) {
  const deterministicInitial = resolveTheme(initialTheme);
  const [theme, setThemeState] = useState<Theme>(deterministicInitial);
  const [preference, setPreference] = useState<OwnerThemePreference>(
    hasServerPreference ? 'explicit' : 'system'
  );

  const themeRef = useRef<Theme>(deterministicInitial);
  const preferenceRef = useRef<OwnerThemePreference>(
    hasServerPreference ? 'explicit' : 'system'
  );

  useEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  useEffect(() => {
    preferenceRef.current = preference;
  }, [preference]);

  // Post-mount synchronization only: never reads localStorage/matchMedia/document.cookie during render.
  useEffect(() => {
    if (hasServerPreference) {
      writeOwnerThemeToLocalStorage(deterministicInitial);
      return;
    }

    const clientCookieTheme = readOwnerThemeCookieFromDocument();
    const clientStorageTheme = readOwnerThemeFromLocalStorage();
    const recoveredTheme = clientCookieTheme ?? clientStorageTheme;

    if (recoveredTheme) {
      preferenceRef.current = 'explicit';
      themeRef.current = recoveredTheme;
      setPreference('explicit');
      setThemeState(recoveredTheme);
      persistOwnerThemePreference(recoveredTheme);
      return;
    }

    // Sanitize any invalid stored value without throwing
    try {
      const rawStored = window.localStorage.getItem(OWNER_THEME_STORAGE_KEY);
      if (rawStored !== null && parseTheme(rawStored) === null) {
        window.localStorage.removeItem(OWNER_THEME_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }

    // No explicit user preference: follow system preference
    const systemTheme = readSystemThemePreference();
    preferenceRef.current = 'system';
    themeRef.current = systemTheme;
    setPreference('system');
    setThemeState(systemTheme);
  }, [deterministicInitial, hasServerPreference]);

  // Listen to OS/system preference changes only while user has not selected an explicit preference
  useEffect(() => {
    if (
      preference !== 'system' ||
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }

    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleMediaChange = (event: MediaQueryListEvent) => {
      if (preferenceRef.current !== 'system') return;
      const nextTheme: Theme = event.matches ? 'dark' : 'light';
      themeRef.current = nextTheme;
      setThemeState(nextTheme);
    };

    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleMediaChange);
      return () => {
        mediaQuery.removeEventListener('change', handleMediaChange);
      };
    }

    return undefined;
  }, [preference]);

  // Cross-tab synchronization across Owner Portal tabs
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key !== OWNER_THEME_STORAGE_KEY) return;
      const nextTheme = parseTheme(event.newValue);
      if (!nextTheme) return;
      preferenceRef.current = 'explicit';
      themeRef.current = nextTheme;
      setPreference('explicit');
      setThemeState(nextTheme);
      writeOwnerThemeCookie(nextTheme);
    };

    window.addEventListener('storage', handleStorageChange);
    return () => {
      window.removeEventListener('storage', handleStorageChange);
    };
  }, []);

  const setTheme = useCallback((nextTheme: Theme) => {
    const validTheme = resolveTheme(nextTheme);
    preferenceRef.current = 'explicit';
    themeRef.current = validTheme;
    setPreference('explicit');
    setThemeState(validTheme);
    persistOwnerThemePreference(validTheme);
  }, []);

  const toggleTheme = useCallback(() => {
    const nextTheme: Theme = themeRef.current === 'dark' ? 'light' : 'dark';
    preferenceRef.current = 'explicit';
    themeRef.current = nextTheme;
    setPreference('explicit');
    setThemeState(nextTheme);
    persistOwnerThemePreference(nextTheme);
  }, []);

  const value = useMemo<OwnerThemeContextValue>(
    () => ({
      theme,
      preference,
      setTheme,
      toggleTheme,
    }),
    [theme, preference, setTheme, toggleTheme]
  );

  const isDarkClassActive = theme === 'dark';

  return (
    <OwnerThemeContext.Provider value={value}>
      <div
        id="owner-portal-root"
        data-owner-theme={theme}
        data-owner-preference={preference}
        className={`owner-portal min-h-screen bg-background text-foreground font-sans${
          isDarkClassActive ? ' dark' : ''
        }`}
      >
        {children}
      </div>
    </OwnerThemeContext.Provider>
  );
}

/**
 * Returns the active Owner Portal theme and controls.
 * Safe when rendered outside OwnerThemeProvider (e.g., isolated unit tests),
 * defaulting deterministically to 'light' on initial render.
 */
export function useOwnerTheme(): OwnerThemeContextValue {
  const context = useContext(OwnerThemeContext);
  const [fallbackTheme, setFallbackTheme] = useState<Theme>(OWNER_DEFAULT_THEME);
  const [fallbackPreference, setFallbackPreference] =
    useState<OwnerThemePreference>('system');
  const fallbackRef = useRef<Theme>(OWNER_DEFAULT_THEME);

  useEffect(() => {
    fallbackRef.current = fallbackTheme;
  }, [fallbackTheme]);

  useEffect(() => {
    if (context) return;
    const recovered =
      readOwnerThemeCookieFromDocument() ?? readOwnerThemeFromLocalStorage();
    if (recovered) {
      fallbackRef.current = recovered;
      setFallbackPreference('explicit');
      setFallbackTheme(recovered);
      return;
    }
    const systemTheme = readSystemThemePreference();
    if (systemTheme !== fallbackRef.current) {
      fallbackRef.current = systemTheme;
      setFallbackTheme(systemTheme);
    }
  }, [context]);

  const fallbackSetTheme = useCallback((nextTheme: Theme) => {
    const validTheme = resolveTheme(nextTheme);
    fallbackRef.current = validTheme;
    setFallbackPreference('explicit');
    setFallbackTheme(validTheme);
    persistOwnerThemePreference(validTheme);
  }, []);

  const fallbackToggleTheme = useCallback(() => {
    const nextTheme: Theme = fallbackRef.current === 'dark' ? 'light' : 'dark';
    fallbackRef.current = nextTheme;
    setFallbackPreference('explicit');
    setFallbackTheme(nextTheme);
    persistOwnerThemePreference(nextTheme);
  }, []);

  if (context) {
    return context;
  }

  return {
    theme: fallbackTheme,
    preference: fallbackPreference,
    setTheme: fallbackSetTheme,
    toggleTheme: fallbackToggleTheme,
  };
}
