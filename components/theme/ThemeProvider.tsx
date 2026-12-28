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
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  applyThemeToDocument,
  parseTheme,
  persistThemePreference,
  readThemeCookieFromDocument,
  readThemeFromLocalStorage,
  resolveTheme,
  writeThemeCookie,
  writeThemeToLocalStorage,
  type Theme,
} from '@/lib/theme';

export interface ThemeContextValue {
  theme: Theme;
  setTheme: (nextTheme: Theme) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

interface ThemeProviderProps {
  /**
   * Server-resolved theme read from the request cookie in RootLayout.
   * Ensures deterministic SSR and zero-mismatch initial client hydration.
   */
  initialTheme?: Theme;
  /**
   * True when the server read an explicit valid theme cookie on the request.
   */
  hasServerPreference?: boolean;
  children: React.ReactNode;
}

export function ThemeProvider({
  initialTheme = DEFAULT_THEME,
  hasServerPreference = false,
  children,
}: ThemeProviderProps) {
  const deterministicInitial = resolveTheme(initialTheme);
  const [theme, setThemeState] = useState<Theme>(deterministicInitial);
  const themeRef = useRef<Theme>(deterministicInitial);

  useEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  // Post-mount sync only: never reads localStorage/document.cookie during initial render.
  useEffect(() => {
    if (hasServerPreference) {
      applyThemeToDocument(deterministicInitial);
      writeThemeToLocalStorage(deterministicInitial);
      return;
    }

    const clientCookieTheme = readThemeCookieFromDocument();
    const clientStorageTheme = readThemeFromLocalStorage();
    const recoveredTheme = clientCookieTheme ?? clientStorageTheme;

    if (recoveredTheme) {
      themeRef.current = recoveredTheme;
      setThemeState(recoveredTheme);
      persistThemePreference(recoveredTheme);
    } else {
      // Missing or invalid stored preference: enforce safe default and sanitize storage
      applyThemeToDocument(deterministicInitial);
      try {
        const rawStored = window.localStorage.getItem(THEME_STORAGE_KEY);
        if (rawStored !== null && parseTheme(rawStored) === null) {
          window.localStorage.removeItem(THEME_STORAGE_KEY);
        }
      } catch {
        // Ignore storage errors
      }
    }
  }, [deterministicInitial, hasServerPreference]);

  // Keep DOM root synchronized whenever theme changes
  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  // Cross-tab synchronization (e.g., Owner Portal in one tab, Staff POS in another)
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      const nextTheme = parseTheme(event.newValue);
      if (!nextTheme || nextTheme === themeRef.current) return;
      themeRef.current = nextTheme;
      setThemeState(nextTheme);
      applyThemeToDocument(nextTheme);
      writeThemeCookie(nextTheme);
    };

    window.addEventListener('storage', handleStorageChange);
    return () => {
      window.removeEventListener('storage', handleStorageChange);
    };
  }, []);

  const setTheme = useCallback((nextTheme: Theme) => {
    const validTheme = resolveTheme(nextTheme);
    themeRef.current = validTheme;
    setThemeState(validTheme);
    persistThemePreference(validTheme);
  }, []);

  const toggleTheme = useCallback(() => {
    const nextTheme: Theme = themeRef.current === 'dark' ? 'light' : 'dark';
    themeRef.current = nextTheme;
    setThemeState(nextTheme);
    persistThemePreference(nextTheme);
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      setTheme,
      toggleTheme,
    }),
    [theme, setTheme, toggleTheme]
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

/**
 * Returns the active application theme and controls.
 * Safe when rendered outside ThemeProvider (e.g., isolated unit tests),
 * always defaulting deterministically to 'light' on initial render.
 */
export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  const [fallbackTheme, setFallbackTheme] = useState<Theme>(DEFAULT_THEME);
  const fallbackRef = useRef<Theme>(DEFAULT_THEME);

  useEffect(() => {
    fallbackRef.current = fallbackTheme;
  }, [fallbackTheme]);

  useEffect(() => {
    if (context) return;
    const recovered =
      readThemeCookieFromDocument() ?? readThemeFromLocalStorage();
    if (recovered && recovered !== fallbackRef.current) {
      fallbackRef.current = recovered;
      setFallbackTheme(recovered);
      applyThemeToDocument(recovered);
    }
  }, [context]);

  const fallbackSetTheme = useCallback((nextTheme: Theme) => {
    const validTheme = resolveTheme(nextTheme);
    fallbackRef.current = validTheme;
    setFallbackTheme(validTheme);
    persistThemePreference(validTheme);
  }, []);

  const fallbackToggleTheme = useCallback(() => {
    const nextTheme: Theme = fallbackRef.current === 'dark' ? 'light' : 'dark';
    fallbackRef.current = nextTheme;
    setFallbackTheme(nextTheme);
    persistThemePreference(nextTheme);
  }, []);

  if (context) {
    return context;
  }

  return {
    theme: fallbackTheme,
    setTheme: fallbackSetTheme,
    toggleTheme: fallbackToggleTheme,
  };
}
