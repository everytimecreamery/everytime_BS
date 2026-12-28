import React, { act } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
  useSearchParams: () => ({
    get: () => null,
  }),
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('@/app/owner/login/actions', () => ({
  logoutOwnerAction: vi.fn(),
  logoutStaffAction: vi.fn(),
}));

vi.mock('@/app/actions/orders', () => ({
  correctPaymentMethodAction: vi.fn(),
  getPaymentCorrectionsAction: vi.fn().mockResolvedValue({ success: true, data: [] }),
  updateOrderAction: vi.fn(),
}));

import {
  OWNER_THEME_COOKIE_NAME,
  OWNER_THEME_STORAGE_KEY,
  readOwnerThemeCookieFromDocument,
  resolveTheme,
} from '@/lib/owner-theme';
import { THEME_COOKIE_NAME, THEME_STORAGE_KEY } from '@/lib/theme';
import { OwnerThemeProvider } from '@/components/owner/OwnerThemeProvider';
import { OwnerThemeToggle } from '@/components/owner/OwnerThemeToggle';
import { OwnerHeader } from '@/components/owner/OwnerHeader';
import { OwnerSidebar } from '@/components/owner/OwnerSidebar';
import { OwnerOrderEditModal } from '@/components/owner/OwnerOrderActionModal';
import { MenuArchiveDialog } from '@/components/owner/menu/MenuArchiveDialog';
import { MenuCategoryDialog } from '@/components/owner/menu/MenuCategoryDialog';
import { MenuItemFormDialog } from '@/components/owner/menu/MenuItemFormDialog';

function mockMatchMedia(prefersDark: boolean) {
  let listener: ((event: MediaQueryListEvent) => void) | null = null;
  const mediaQueryList = {
    matches: prefersDark,
    media: '(prefers-color-scheme: dark)',
    onchange: null,
    addEventListener: vi.fn((event: string, cb: (ev: MediaQueryListEvent) => void) => {
      if (event === 'change') listener = cb;
    }),
    removeEventListener: vi.fn((event: string, cb: (ev: MediaQueryListEvent) => void) => {
      if (event === 'change' && listener === cb) listener = null;
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  };

  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation(() => mediaQueryList),
  });

  return {
    triggerChange(nextDark: boolean) {
      mediaQueryList.matches = nextDark;
      if (listener) {
        listener({ matches: nextDark } as MediaQueryListEvent);
      }
    },
  };
}

function clearAllThemeState() {
  document.documentElement.classList.remove('dark');
  delete document.documentElement.dataset.theme;
  document.cookie = `${OWNER_THEME_COOKIE_NAME}=; Path=/; Max-Age=0`;
  document.cookie = `${THEME_COOKIE_NAME}=; Path=/; Max-Age=0`;
  window.localStorage.clear();
}

describe('Owner Portal Dark Mode — Scoped Theme Toggle, Palette & Persistence', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearAllThemeState();
    mockMatchMedia(false);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    clearAllThemeState();
  });

  it('1. Uses shadcn ghost icon Button in OwnerHeader with Moon in Light mode and Sun in Dark mode', () => {
    render(
      <OwnerThemeProvider initialTheme="light" hasServerPreference={true}>
        <OwnerHeader title="Dashboard" description="Live sales overview" />
      </OwnerThemeProvider>
    );

    const root = document.getElementById('owner-portal-root');
    expect(root).not.toBeNull();
    expect(root).toHaveClass('owner-portal');
    expect(root).not.toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-theme', 'light');

    // Light mode: shows Moon icon and accessible label to switch to Dark mode
    const toggleBtn = screen.getByRole('button', { name: 'Switch to dark mode' });
    expect(toggleBtn).toBeInTheDocument();
    expect(toggleBtn).toHaveAttribute('data-slot', 'button');
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    expect(toggleBtn).toHaveClass('size-8');
    expect(toggleBtn.querySelector('[data-theme-icon="moon"]')).not.toBeNull();
    expect(toggleBtn.querySelector('[data-theme-icon="sun"]')).toBeNull();

    // Switch Light -> Dark
    fireEvent.click(toggleBtn);

    const darkToggleBtn = screen.getByRole('button', { name: 'Switch to light mode' });
    expect(darkToggleBtn).toHaveAttribute('aria-pressed', 'true');
    expect(darkToggleBtn.querySelector('[data-theme-icon="sun"]')).not.toBeNull();
    expect(darkToggleBtn.querySelector('[data-theme-icon="moon"]')).toBeNull();
    expect(root).toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-theme', 'dark');
    expect(root).toHaveAttribute('data-owner-preference', 'explicit');
    expect(readOwnerThemeCookieFromDocument()).toBe('dark');
    expect(window.localStorage.getItem(OWNER_THEME_STORAGE_KEY)).toBe('dark');

    // Strict isolation: global documentElement & Staff POS storage are NOT mutated
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();

    // Switch Dark -> Light
    fireEvent.click(darkToggleBtn);

    expect(screen.getByRole('button', { name: 'Switch to dark mode' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
    expect(root).not.toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-theme', 'light');
    expect(readOwnerThemeCookieFromDocument()).toBe('light');
    expect(window.localStorage.getItem(OWNER_THEME_STORAGE_KEY)).toBe('light');
  });

  it('2. Uses system preference ONLY when user has not selected a preference, and lets explicit choice override it', () => {
    const media = mockMatchMedia(true);

    render(
      <OwnerThemeProvider initialTheme="light" hasServerPreference={false}>
        <OwnerHeader title="Dashboard" description="Live sales overview" />
      </OwnerThemeProvider>
    );

    const root = document.getElementById('owner-portal-root');
    // Post-mount follows system dark preference while keeping preference="system"
    expect(root).toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-theme', 'dark');
    expect(root).toHaveAttribute('data-owner-preference', 'system');
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeInTheDocument();

    // System preference changes to light while user still has no explicit preference
    act(() => {
      media.triggerChange(false);
    });
    expect(root).not.toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-theme', 'light');

    // User explicitly switches to Dark -> persists explicit preference
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark mode' }));
    expect(root).toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-preference', 'explicit');
    expect(readOwnerThemeCookieFromDocument()).toBe('dark');

    // Subsequent system preference changes must NOT override user's explicit selection
    act(() => {
      media.triggerChange(false);
    });
    expect(root).toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-theme', 'dark');
  });

  it('3. Persists preference across simulated page refresh, navigation, and cross-tab updates', () => {
    // Session 1: User chooses Dark mode
    const first = render(
      <OwnerThemeProvider initialTheme="light" hasServerPreference={false}>
        <OwnerHeader title="Dashboard" description="Live sales overview" />
      </OwnerThemeProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark mode' }));
    expect(readOwnerThemeCookieFromDocument()).toBe('dark');
    expect(window.localStorage.getItem(OWNER_THEME_STORAGE_KEY)).toBe('dark');
    first.unmount();

    // Session 2: Simulated refresh where app/owner/layout.tsx reads the cookie on the server
    const serverResolved = resolveTheme(readOwnerThemeCookieFromDocument());
    expect(serverResolved).toBe('dark');

    const refreshed = render(
      <OwnerThemeProvider initialTheme={serverResolved} hasServerPreference={true}>
        <OwnerHeader title="Sales" description="Ledger" />
      </OwnerThemeProvider>
    );
    const root = document.getElementById('owner-portal-root');
    expect(root).toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-theme', 'dark');
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeInTheDocument();

    // Cross-tab sync: another Owner Portal tab switches back to light
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: OWNER_THEME_STORAGE_KEY,
          newValue: 'light',
        })
      );
    });
    expect(root).not.toHaveClass('dark');
    expect(root).toHaveAttribute('data-owner-theme', 'light');
    expect(readOwnerThemeCookieFromDocument()).toBe('light');
    refreshed.unmount();
  });

  it('4. Hydrates deterministically in light, dark, and system-dark modes with zero hydration errors', () => {
    const ownerLayoutSrc = fs.readFileSync(
      path.join(process.cwd(), 'app/owner/layout.tsx'),
      'utf-8'
    );
    expect(ownerLayoutSrc).not.toContain('suppressHydrationWarning');

    // A) Explicit Dark cookie from SSR
    const darkTree = (
      <OwnerThemeProvider initialTheme="dark" hasServerPreference={true}>
        <OwnerThemeToggle />
      </OwnerThemeProvider>
    );
    const serverDarkHtml = renderToString(darkTree);
    expect(serverDarkHtml).toContain('owner-portal');
    expect(serverDarkHtml).toContain('data-owner-theme="dark"');
    expect(serverDarkHtml).toContain('Switch to light mode');

    const container = document.createElement('div');
    document.body.appendChild(container);
    container.innerHTML = serverDarkHtml;

    const darkErrors: unknown[] = [];
    let root!: ReturnType<typeof hydrateRoot>;

    act(() => {
      root = hydrateRoot(container, darkTree, {
        onRecoverableError: (err) => darkErrors.push(err),
      });
    });
    expect(darkErrors).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });

    // B) First visit with OS dark preference (no cookie yet) -> zero hydration mismatch
    mockMatchMedia(true);
    const systemTree = (
      <OwnerThemeProvider initialTheme="light" hasServerPreference={false}>
        <OwnerThemeToggle />
      </OwnerThemeProvider>
    );
    const serverSystemHtml = renderToString(systemTree);
    expect(serverSystemHtml).toContain('data-owner-preference="system"');

    container.innerHTML = serverSystemHtml;
    const systemErrors: unknown[] = [];

    act(() => {
      root = hydrateRoot(container, systemTree, {
        onRecoverableError: (err) => systemErrors.push(err),
      });
    });

    expect(systemErrors).toEqual([]);
    const hydrationLogs = errorSpy.mock.calls.filter((args: unknown[]) =>
      args.some((a: unknown) => /hydrat|mismatch|did not match/i.test(String(a)))
    );
    expect(hydrationLogs).toEqual([]);
    expect(container.querySelector('#owner-portal-root')?.classList.contains('dark')).toBe(
      true
    );

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('5. Defines the exact Owner Portal dark palette tokens in app/globals.css', () => {
    const css = fs.readFileSync(
      path.join(process.cwd(), 'app/globals.css'),
      'utf-8'
    );
    expect(css).toContain('.owner-portal.dark');
    expect(css).toContain('--background: #111315;');
    expect(css).toContain('--sidebar: #181B1E;');
    expect(css).toContain('--card: #202428;');
    expect(css).toContain('--border: #343A40;');
    expect(css).toContain('--foreground: #F5F5F5;');
    expect(css).toContain('--muted-foreground: #A1A1AA;');
    expect(css).toContain('--primary: #C43C1E;');
    expect(css).toContain('.owner-portal[data-owner-preference="system"]');
  });

  it('6. Renders Owner Portal sidebar, header, and dialogs cleanly in Dark mode', () => {
    const sampleOrder = {
      id: 'order-owner-dark-1',
      token_terminal: 'T1',
      token_seq: 12,
      status: 'COMPLETED',
      subtotal_paise: 20000,
      discount_paise: 0,
      tax_paise: 1000,
      total_paise: 21000,
      client_completed_at: '2026-12-04T11:30:00.000Z',
      order_items: [
        {
          id: 'oi-1',
          quantity: 1,
          product_name: 'Belgian Dark Chocolate',
          total_price_paise: 20000,
        },
      ],
      payments: [{ id: 'pay-1', method: 'upi', amount_paise: 21000 }],
    };

    const categories = [
      { id: 'gelato', label: 'Gelato', icon_name: 'IceCream', sort_order: 1 },
      { id: 'tubs', label: 'Tubs', icon_name: 'Package', sort_order: 2 },
    ];

    render(
      <OwnerThemeProvider initialTheme="dark" hasServerPreference={true}>
        <OwnerSidebar
          currentSection="dashboard"
          onSelectSection={vi.fn()}
          ownerName="Store Owner"
          userEmail="owner@everytimecreamery.com"
        />
        <OwnerHeader title="Dashboard" description="Live sales overview" />
        <OwnerOrderEditModal
          isOpen={true}
          order={sampleOrder}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />
        <MenuArchiveDialog
          isOpen={true}
          type="item"
          target={{ id: 'item-1', name: 'Pistachio' }}
          action="archive"
          onClose={vi.fn()}
          onSuccess={vi.fn()}
        />
        <MenuCategoryDialog
          isOpen={true}
          category={null}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />
        <MenuItemFormDialog
          isOpen={true}
          categories={categories}
          item={null}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />
      </OwnerThemeProvider>
    );

    const root = document.getElementById('owner-portal-root');
    expect(root).toHaveClass('dark');
    expect(screen.getByRole('navigation', { name: /Owner Back Office Navigation/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /Order Audit & Tender Correction T1-012/i })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /Archive Pistachio/i })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /New Category/i })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /New Menu Item/i })).toBeInTheDocument();
  });
});
