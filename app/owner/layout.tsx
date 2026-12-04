import React from 'react';
import { cookies } from 'next/headers';
import { OwnerThemeProvider } from '@/components/owner/OwnerThemeProvider';
import {
  OWNER_DEFAULT_THEME,
  OWNER_THEME_COOKIE_NAME,
  parseTheme,
} from '@/lib/owner-theme';

export const instant = false;

export const metadata = {
  title: 'Owner Portal — Everytime Creamery',
  description: 'Operations management, sales analytics, and configuration for Everytime Creamery',
};

export default async function OwnerLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const cookieStore = await cookies();
  const parsedCookieTheme = parseTheme(
    cookieStore.get(OWNER_THEME_COOKIE_NAME)?.value
  );
  const initialTheme = parsedCookieTheme ?? OWNER_DEFAULT_THEME;

  return (
    <OwnerThemeProvider
      initialTheme={initialTheme}
      hasServerPreference={parsedCookieTheme !== null}
    >
      {children}
    </OwnerThemeProvider>
  );
}

