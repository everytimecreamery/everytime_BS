import type { Metadata, Viewport } from 'next';
import { cookies } from 'next/headers';
import { Geist, Geist_Mono } from 'next/font/google';
import { ThemeProvider } from '@/components/theme/ThemeProvider';
import { DevServiceWorkerReset } from '@/components/pwa/DevServiceWorkerReset';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  DEFAULT_THEME,
  THEME_COOKIE_NAME,
  parseTheme,
} from '@/lib/theme';
import './globals.css';

export const instant = false;

const geistSans = Geist({
  variable: '--font-sans',
  subsets: ['latin'],
});

const geistMono = Geist_Mono({
  variable: '--font-mono',
  subsets: ['latin'],
});

export const metadata: Metadata = {
  title: 'Everytime Creamery — Gelato POS & Management',
  description: 'Artisan Gelato point of sale billing and operations management system',
  applicationName: 'Everytime Creamery POS',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'Everytime Creamery POS',
  },
  icons: {
    icon: [
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { url: '/icons/icon.svg', type: 'image/svg+xml' },
    ],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#7A1C32' },
    { media: '(prefers-color-scheme: dark)', color: '#161312' },
  ],
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const cookieStore = await cookies();
  const parsedCookieTheme = parseTheme(cookieStore.get(THEME_COOKIE_NAME)?.value);
  const initialTheme = parsedCookieTheme ?? DEFAULT_THEME;
  const htmlClassName = `${geistSans.variable} ${geistMono.variable} h-full antialiased${
    initialTheme === 'dark' ? ' dark' : ''
  }`;

  return (
    <html lang="en" data-theme={initialTheme} className={htmlClassName}>
      <body className="min-h-full flex flex-col bg-background text-foreground">
        <ThemeProvider
          initialTheme={initialTheme}
          hasServerPreference={parsedCookieTheme !== null}
        >
          <TooltipProvider>
            {process.env.NODE_ENV === 'development' ? (
              <DevServiceWorkerReset />
            ) : null}
            {children}
          </TooltipProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
