import React, { act } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CategorySidebar } from '@/components/staff/pos/CategorySidebar';
import {
  MENU_CATEGORIES,
  ALL_MENU_ITEMS,
  type MenuCategory,
} from '@/lib/mock/menu';
import {
  DEFAULT_CATEGORY_ICON_BY_ID,
  resolveCategoryIconName,
} from '@/lib/supabase/menu-shared';
import {
  CATEGORY_ICON_COMPONENTS,
  getCategoryIconComponent,
} from '@/lib/pos/categoryIcons';
import {
  CACHED_MENU_CATALOG_KEY,
  useStaffMenuCatalog,
} from '@/lib/pos/menuCatalog';

vi.mock('@/app/actions/catalog', () => ({
  getStaffMenuCatalogAction: vi.fn().mockResolvedValue({
    success: false,
    error: 'offline test stub',
  }),
}));

vi.mock('@/lib/supabase/client', () => {
  const channelMock = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn().mockReturnThis(),
  };
  return {
    supabase: {
      channel: vi.fn(() => channelMock),
      removeChannel: vi.fn(),
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockResolvedValue({ data: null, error: new Error('offline') }),
      })),
    },
  };
});

function CatalogBackedSidebar() {
  const { categories } = useStaffMenuCatalog();
  return (
    <CategorySidebar
      activeCategoryId="frequent"
      onSelectCategory={() => {}}
      categories={categories}
    />
  );
}

describe('CategorySidebar deterministic icon mapping & hydration regression', () => {
  let container: HTMLDivElement | null = null;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    if (container) {
      container.remove();
      container = null;
    }
    localStorage.clear();
  });

  it('1. Shared category icon mapping is deterministic and aligns thickshakes with Milk', () => {
    expect(DEFAULT_CATEGORY_ICON_BY_ID.thickshakes).toBe('Milk');

    const thickshakes = MENU_CATEGORIES.find((c) => c.id === 'thickshakes');
    expect(thickshakes?.iconName).toBe('Milk');
    expect(getCategoryIconComponent({ id: 'thickshakes', iconName: thickshakes?.iconName })).toBe(
      CATEGORY_ICON_COMPONENTS.Milk
    );

    // Unknown or empty iconName deterministically falls back to category default, then IceCream
    expect(resolveCategoryIconName('thickshakes', '')).toBe('Milk');
    expect(resolveCategoryIconName('thickshakes', 'NonExistentIcon')).toBe('Milk');
    expect(resolveCategoryIconName('custom_unknown_cat', 'NonExistentIcon')).toBe('IceCream');

    // Valid custom owner-selected approved icon is honored deterministically
    expect(resolveCategoryIconName('thickshakes', 'CupSoda')).toBe('CupSoda');
    expect(getCategoryIconComponent({ id: 'thickshakes', iconName: 'CupSoda' })).toBe(
      CATEGORY_ICON_COMPONENTS.CupSoda
    );
  });

  it('2. CategorySidebar SSR HTML hydrates cleanly on the client with zero mismatches', () => {
    const serverHtml = renderToString(
      <CategorySidebar
        activeCategoryId="frequent"
        onSelectCategory={() => {}}
        categories={MENU_CATEGORIES}
      />
    );

    expect(serverHtml).toContain('lucide-milk');
    expect(serverHtml).not.toContain('lucide-cup-soda');

    container!.innerHTML = serverHtml;
    const recoverableErrors: unknown[] = [];

    let root: ReturnType<typeof hydrateRoot>;
    act(() => {
      root = hydrateRoot(
        container!,
        <CategorySidebar
          activeCategoryId="frequent"
          onSelectCategory={() => {}}
          categories={MENU_CATEGORIES}
        />,
        {
          onRecoverableError: (err) => {
            recoverableErrors.push(err);
          },
        }
      );
    });

    expect(recoverableErrors).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();

    const thickshakesButton = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Thickshakes')
    );
    expect(thickshakesButton).toBeDefined();
    expect(thickshakesButton?.querySelector('svg')?.getAttribute('class')).toContain('lucide-milk');

    act(() => {
      root!.unmount();
    });
  });

  it('3. Hydrating useStaffMenuCatalog + CategorySidebar with differing localStorage cache produces zero hydration mismatch and applies cache post-mount', async () => {
    // 1. Render on "server" (no window/localStorage cache present during SSR)
    localStorage.clear();
    const serverHtml = renderToString(<CatalogBackedSidebar />);
    expect(serverHtml).toContain('lucide-milk');

    // 2. Simulate client browser that ALREADY has a cached catalog in localStorage
    //    with a different icon (e.g., owner customized Thickshakes to CupSoda).
    const cachedCategories: MenuCategory[] = MENU_CATEGORIES.map((c) =>
      c.id === 'thickshakes' ? { ...c, iconName: 'CupSoda' } : c
    );
    localStorage.setItem(
      CACHED_MENU_CATALOG_KEY,
      JSON.stringify({
        categories: cachedCategories,
        items: ALL_MENU_ITEMS,
        updatedAt: Date.now(),
      })
    );

    container!.innerHTML = serverHtml;
    const recoverableErrors: unknown[] = [];

    let root: ReturnType<typeof hydrateRoot>;
    await act(async () => {
      root = hydrateRoot(container!, <CatalogBackedSidebar />, {
        onRecoverableError: (err) => {
          recoverableErrors.push(err);
        },
      });
    });

    // Hydration itself must produce ZERO mismatches / recoverable errors
    expect(recoverableErrors).toEqual([]);
    const hydrationLogs = errorSpy.mock.calls.filter((args: unknown[]) =>
      args.some((a: unknown) => /hydrat|mismatch|did not match/i.test(String(a)))
    );
    expect(hydrationLogs).toEqual([]);

    // Post-mount effect cleanly applies the cached catalog for offline continuity
    const thickshakesButton = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Thickshakes')
    );
    expect(thickshakesButton?.querySelector('svg')?.getAttribute('class')).toContain(
      'lucide-cup-soda'
    );

    act(() => {
      root!.unmount();
    });
  });
});
