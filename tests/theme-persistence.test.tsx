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
  loginOwnerAction: vi.fn(),
  loginStaffPinAction: vi.fn(),
  logoutOwnerAction: vi.fn(),
  logoutStaffAction: vi.fn(),
}));

vi.mock('@/app/actions/orders', () => ({
  correctPaymentMethodAction: vi.fn(),
  getPaymentCorrectionsAction: vi.fn().mockResolvedValue({ success: true, data: [] }),
  updateOrderAction: vi.fn(),
}));

import {
  DEFAULT_THEME,
  THEME_COOKIE_NAME,
  THEME_STORAGE_KEY,
  parseTheme,
  readThemeCookieFromDocument,
  resolveTheme,
} from '@/lib/theme';
import { ThemeProvider } from '@/components/theme/ThemeProvider';
import { ThemeToggle } from '@/components/theme/ThemeToggle';
import { OwnerThemeProvider } from '@/components/owner/OwnerThemeProvider';
import { OwnerHeader } from '@/components/owner/OwnerHeader';
import {
  OWNER_THEME_COOKIE_NAME,
  OWNER_THEME_STORAGE_KEY,
  readOwnerThemeCookieFromDocument,
} from '@/lib/owner-theme';
import { PosHeader } from '@/components/staff/pos/PosHeader';
import { ProductCard } from '@/components/staff/pos/ProductCard';
import { ClearCartDialog } from '@/components/staff/pos/ClearCartDialog';
import { DiscountDialog } from '@/components/staff/pos/DiscountDialog';
import { OwnerOrderEditModal } from '@/components/owner/OwnerOrderActionModal';
import { LoginPortal } from '@/components/auth/LoginPortal';
import type { MenuItem } from '@/lib/mock/menu';

function clearThemeState() {
  document.documentElement.classList.remove('dark');
  delete document.documentElement.dataset.theme;
  document.cookie = `${THEME_COOKIE_NAME}=; Path=/; Max-Age=0`;
  document.cookie = `${OWNER_THEME_COOKIE_NAME}=; Path=/; Max-Age=0`;
  window.localStorage.clear();
}

describe('Persistent Dark / Light Theme — Owner + Staff Portals Regression Suite', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearThemeState();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    clearThemeState();
  });

  it('1. Theme toggle in Owner Portal switches Owner Portal theme immediately without affecting global Staff POS theme', () => {
    render(
      <OwnerThemeProvider initialTheme="light" hasServerPreference={true}>
        <OwnerHeader title="Dashboard" description="Live sales overview" />
      </OwnerThemeProvider>
    );

    const ownerRoot = document.getElementById('owner-portal-root');
    expect(ownerRoot).not.toBeNull();
    expect(ownerRoot).not.toHaveClass('dark');
    expect(ownerRoot).toHaveAttribute('data-owner-theme', 'light');

    const toggleBtn = screen.getByRole('button', {
      name: /Switch to dark mode/i,
    });
    expect(toggleBtn).toBeInTheDocument();
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(toggleBtn);

    const darkToggleBtn = screen.getByRole('button', {
      name: /Switch to light mode/i,
    });
    expect(darkToggleBtn).toHaveAttribute('aria-pressed', 'true');
    expect(ownerRoot).toHaveClass('dark');
    expect(ownerRoot).toHaveAttribute('data-owner-theme', 'dark');
    expect(readOwnerThemeCookieFromDocument()).toBe('dark');
    expect(window.localStorage.getItem(OWNER_THEME_STORAGE_KEY)).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(false);

    // Toggle back to Light
    fireEvent.click(darkToggleBtn);
    expect(
      screen.getByRole('button', { name: /Switch to dark mode/i })
    ).toHaveAttribute('aria-pressed', 'false');
    expect(ownerRoot).not.toHaveClass('dark');
    expect(readOwnerThemeCookieFromDocument()).toBe('light');
    expect(window.localStorage.getItem(OWNER_THEME_STORAGE_KEY)).toBe('light');
  });

  it('2. Theme toggle in Staff Portal switches theme immediately without reintroducing Switch Portals button', () => {
    render(
      <ThemeProvider initialTheme="light" hasServerPreference={false}>
        <PosHeader
          activeOrderToken="T1-001"
          activeOrderStatus="PROCESSING"
          onNewOrder={vi.fn()}
          onOpenOrderHistory={vi.fn()}
        />
      </ThemeProvider>
    );

    // Must NOT reintroduce Switch Portals button
    expect(screen.queryByTitle(/Switch Portal/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Portals/i)).not.toBeInTheDocument();

    const toggleBtn = screen.getByRole('button', {
      name: /Current theme: Light\. Switch to Dark theme/i,
    });
    expect(toggleBtn).toBeInTheDocument();
    expect(toggleBtn).toHaveTextContent('Light');

    fireEvent.click(toggleBtn);

    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
    expect(toggleBtn).toHaveTextContent('Dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(readThemeCookieFromDocument()).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('3. Preference persists across simulated page refresh and browser restart (cookie + localStorage)', () => {
    // Session 1: Toggle to dark mode
    const firstRender = render(
      <ThemeProvider initialTheme="light" hasServerPreference={false}>
        <ThemeToggle />
      </ThemeProvider>
    );

    fireEvent.click(
      screen.getByRole('button', {
        name: /Current theme: Light\. Switch to Dark theme/i,
      })
    );
    expect(readThemeCookieFromDocument()).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    firstRender.unmount();

    // Session 2 (Page Refresh): Server reads persisted cookie and passes initialTheme="dark"
    const serverResolved = resolveTheme(readThemeCookieFromDocument());
    expect(serverResolved).toBe('dark');

    const refreshedRender = render(
      <ThemeProvider initialTheme={serverResolved} hasServerPreference={true}>
        <ThemeToggle />
      </ThemeProvider>
    );

    const refreshedToggle = screen.getByRole('button', {
      name: /Current theme: Dark\. Switch to Light theme/i,
    });
    expect(refreshedToggle).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('dark');
    refreshedRender.unmount();

    // Session 3 (Cookie cleared, localStorage survives): Post-mount recovery restores dark mode & re-writes cookie
    document.cookie = `${THEME_COOKIE_NAME}=; Path=/; Max-Age=0`;
    document.documentElement.classList.remove('dark');

    render(
      <ThemeProvider initialTheme="light" hasServerPreference={false}>
        <ThemeToggle />
      </ThemeProvider>
    );

    expect(
      screen.getByRole('button', {
        name: /Current theme: Dark\. Switch to Light theme/i,
      })
    ).toBeInTheDocument();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(readThemeCookieFromDocument()).toBe('dark');
  });

  it('4. Preference remains consistent across navigation and cross-tab storage events', () => {
    function PortalSwitchHarness() {
      const [view, setView] = React.useState<'home' | 'staff'>('home');
      return (
        <ThemeProvider initialTheme="light" hasServerPreference={false}>
          <button
            type="button"
            onClick={() => setView((v) => (v === 'home' ? 'staff' : 'home'))}
          >
            Navigate Portal
          </button>
          {view === 'home' ? (
            <ThemeToggle />
          ) : (
            <PosHeader
              activeOrderToken="T1-009"
              activeOrderStatus="PROCESSING"
              onNewOrder={vi.fn()}
            />
          )}
        </ThemeProvider>
      );
    }

    render(<PortalSwitchHarness />);

    // Switch to dark
    fireEvent.click(
      screen.getByRole('button', {
        name: /Current theme: Light\. Switch to Dark theme/i,
      })
    );
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    // Navigate to Staff Portal -> theme remains Dark
    fireEvent.click(screen.getByRole('button', { name: 'Navigate Portal' }));
    const staffToggle = screen.getByRole('button', {
      name: /Current theme: Dark\. Switch to Light theme/i,
    });
    expect(staffToggle).toBeInTheDocument();
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    // Simulate another tab switching back to light via StorageEvent
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: THEME_STORAGE_KEY,
          newValue: 'light',
        })
      );
    });

    expect(
      screen.getByRole('button', {
        name: /Current theme: Light\. Switch to Dark theme/i,
      })
    ).toBeInTheDocument();
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(readThemeCookieFromDocument()).toBe('light');
  });

  it('5. Hydrates deterministically in both light and dark modes with zero hydration mismatch and without suppressHydrationWarning', () => {
    // Verify RootLayout does NOT use suppressHydrationWarning as a workaround
    const rootLayoutSrc = fs.readFileSync(
      path.join(process.cwd(), 'app/layout.tsx'),
      'utf-8'
    );
    expect(rootLayoutSrc).not.toContain('suppressHydrationWarning');

    // A) Server renders dark theme from cookie -> Client hydrates with identical initialTheme="dark"
    const darkTree = (
      <ThemeProvider initialTheme="dark" hasServerPreference={true}>
        <ThemeToggle />
      </ThemeProvider>
    );
    const serverDarkHtml = renderToString(darkTree);
    expect(serverDarkHtml).toContain('Dark');
    expect(serverDarkHtml).toContain('data-current-theme="dark"');

    const container = document.createElement('div');
    document.body.appendChild(container);
    container.innerHTML = serverDarkHtml;

    const recoverableErrors: unknown[] = [];
    let root!: ReturnType<typeof hydrateRoot>;

    act(() => {
      root = hydrateRoot(container, darkTree, {
        onRecoverableError: (err) => recoverableErrors.push(err),
      });
    });

    expect(recoverableErrors).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });

    // B) Server renders default light (no cookie), while browser already has localStorage="dark".
    // Initial render MUST NOT read localStorage synchronously -> zero hydration mismatch,
    // then post-mount effect cleanly syncs to dark.
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    const lightTree = (
      <ThemeProvider initialTheme="light" hasServerPreference={false}>
        <ThemeToggle />
      </ThemeProvider>
    );
    const serverLightHtml = renderToString(lightTree);
    expect(serverLightHtml).toContain('Light');
    expect(serverLightHtml).toContain('data-current-theme="light"');

    container.innerHTML = serverLightHtml;
    const mismatchErrors: unknown[] = [];

    act(() => {
      root = hydrateRoot(container, lightTree, {
        onRecoverableError: (err) => mismatchErrors.push(err),
      });
    });

    expect(mismatchErrors).toEqual([]);
    const hydrationLogs = errorSpy.mock.calls.filter((args: unknown[]) =>
      args.some((a: unknown) => /hydrat|mismatch|did not match/i.test(String(a)))
    );
    expect(hydrationLogs).toEqual([]);

    // Post-mount effect synced to stored dark preference
    expect(container.querySelector('[data-current-theme="dark"]')).not.toBeNull();
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('6. Safely handles missing or invalid stored theme preferences without crashing', () => {
    expect(parseTheme(undefined)).toBeNull();
    expect(parseTheme(null)).toBeNull();
    expect(parseTheme('')).toBeNull();
    expect(parseTheme('sepia')).toBeNull();
    expect(parseTheme('{"theme":"dark"}')).toBeNull();
    expect(parseTheme('DARK')).toBe('dark');
    expect(parseTheme(' light ')).toBe('light');

    expect(resolveTheme(undefined)).toBe(DEFAULT_THEME);
    expect(resolveTheme('invalid-value')).toBe('light');
    expect(resolveTheme('dark')).toBe('dark');

    // Corrupt cookie & localStorage values
    document.cookie = `${THEME_COOKIE_NAME}=broken_theme_value; Path=/`;
    window.localStorage.setItem(THEME_STORAGE_KEY, 'corrupted_theme');

    render(
      <ThemeProvider initialTheme={resolveTheme('broken_theme_value')} hasServerPreference={false}>
        <ThemeToggle />
      </ThemeProvider>
    );

    const toggle = screen.getByRole('button', {
      name: /Current theme: Light\. Switch to Dark theme/i,
    });
    expect(toggle).toBeInTheDocument();
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it('7. Renders dialogs, cards, and forms cleanly in both Light and Dark themes with semantic classes', () => {
    const sampleItem: MenuItem = {
      id: 'item-1',
      name: 'Belgian Dark Chocolate',
      categoryId: 'gelato',
      basePricePaise: 14900,
      interactionType: 'direct',
      isPremium: true,
    };

    const sampleOrder = {
      id: 'order-12345678',
      token_terminal: 'T1',
      token_seq: 7,
      status: 'COMPLETED',
      subtotal_paise: 14900,
      discount_paise: 0,
      tax_paise: 745,
      total_paise: 15645,
      client_completed_at: '2026-12-04T10:00:00.000Z',
      order_items: [
        {
          id: 'oi-1',
          quantity: 1,
          product_name: 'Belgian Dark Chocolate',
          total_price_paise: 14900,
        },
      ],
      payments: [
        {
          id: 'pay-1',
          method: 'cash',
          amount_paise: 15645,
        },
      ],
    };

    const { container } = render(
      <ThemeProvider initialTheme="dark" hasServerPreference={true}>
        <ProductCard item={sampleItem} onSelect={vi.fn()} />
        <ClearCartDialog
          isOpen={true}
          onConfirm={vi.fn()}
          onClose={vi.fn()}
        />
        <DiscountDialog
          isOpen={true}
          currentDiscount={{ type: 'none', percent: 0 }}
          onApplyDiscount={vi.fn()}
          onClose={vi.fn()}
        />
        <OwnerOrderEditModal
          isOpen={true}
          order={sampleOrder}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />
        <LoginPortal defaultMode="owner" />
      </ThemeProvider>
    );

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(screen.getByRole('article', { name: 'Belgian Dark Chocolate' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /Clear Order Cart\?/i })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /Apply Order Discount/i })).toBeInTheDocument();
    expect(
      screen.getByRole('dialog', { name: /Order Audit & Tender Correction T1-007/i })
    ).toBeInTheDocument();
    expect(screen.getByRole('form', { name: /Owner Login Form/i })).toBeInTheDocument();

    // Ensure semantic surface tokens are applied instead of hardcoded light-only bg-white / bg-[#F9F7DC]
    const html = container.innerHTML;
    expect(html).toContain('bg-card');
    expect(html).toContain('text-foreground');
    expect(html).toContain('border-border');
    expect(html).not.toMatch(/\bbg-white\b/);
    expect(html).not.toContain('bg-[#F9F7DC]');
    expect(html).not.toContain('bg-[#FAF8E8]');

    // Toggle theme to Light and verify dialogs, cards, and forms remain intact
    const loginThemeToggle = screen.getByRole('button', {
      name: /Current theme: Dark\. Switch to Light theme/i,
    });
    fireEvent.click(loginThemeToggle);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(screen.getByRole('dialog', { name: /Clear Order Cart\?/i })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /Apply Order Discount/i })).toBeInTheDocument();
  });
});
