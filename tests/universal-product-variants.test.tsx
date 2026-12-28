import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';

const mockGetCurrentBillingSessionAction = vi.fn();
const mockStartBillingSessionAction = vi.fn();
const mockStopBillingSessionAction = vi.fn();
const mockPushOrderToDatabase = vi.fn();
const mockFetchOrdersFromDatabaseWithStatus = vi.fn();
const mockGetStaffMenuCatalogAction = vi.fn();

vi.mock('@/lib/supabase/client', () => {
  const mockChannel = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn().mockReturnThis(),
  };
  return {
    supabase: {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            order: vi.fn().mockResolvedValue({ data: null, error: { message: 'offline in test' } }),
          }),
        }),
      })),
      channel: vi.fn(() => mockChannel),
      removeChannel: vi.fn(),
    },
  };
});

vi.mock('@/app/actions/catalog', () => ({
  getStaffMenuCatalogAction: (...args: any[]) => mockGetStaffMenuCatalogAction(...args),
}));

vi.mock('@/app/actions/billing-sessions', () => ({
  getCurrentBillingSessionAction: (...args: any[]) =>
    mockGetCurrentBillingSessionAction(...args),
  startBillingSessionAction: (...args: any[]) => mockStartBillingSessionAction(...args),
  stopBillingSessionAction: (...args: any[]) => mockStopBillingSessionAction(...args),
}));

vi.mock('@/lib/supabase/orders', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supabase/orders')>(
    '@/lib/supabase/orders'
  );
  return {
    ...actual,
    prepareLiveCheckout: vi.fn(async () => ({
      success: true,
      token: 'test-live-checkout-token',
      payloadHash: 'test-payload-hash',
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    })),
    pushOrderToDatabase: (...args: any[]) => mockPushOrderToDatabase(...args),
    syncOfflineOrderToDatabase: (...args: unknown[]) => mockPushOrderToDatabase(...args),
    lookupOrderSyncStatus: vi.fn(async () => ({ success: true, found: false })),
    fetchOrdersFromDatabaseWithStatus: (...args: any[]) =>
      mockFetchOrdersFromDatabaseWithStatus(...args),
  };
});

import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import { ProductVariantDialog } from '@/components/staff/pos/ProductVariantDialog';
import {
  CACHED_MENU_CATALOG_KEY,
  getSelectableVariantsForProduct,
  isValidSelectableVariant,
  productHasSelectableVariants,
  reconcileCartItemsWithCatalog,
  resolveProductVariantSelection,
  transformDbItemToMenuItem,
} from '@/lib/pos/menuCatalog';
import {
  resetSessionTokenCounter,
  type PosOrder,
} from '@/lib/pos/order';
import { clearOrderHistory, loadOrderHistory } from '@/lib/pos/orderHistory';
import type { CategoryId, MenuItem } from '@/lib/mock/menu';

const STORE_ID = '00000000-0000-0000-0000-000000000001';
const TERMINAL_ID = '00000000-0000-0000-0000-000000000002';
const SESSION_ID = '55555555-5555-5555-5555-555555555551';
const STAFF_ID = '44444444-4444-4444-4444-444444444441';

// Production renders the POS with the server-verified Staff actor
// (app/staff/page.tsx -> requireStaff); offline sync requires that identity.
const TEST_AUTHENTICATED_ACTOR = {
  authType: 'staff_pin' as const,
  actorId: '22222222-2222-2222-2222-222222222222',
  staffMemberId: STAFF_ID,
  fullName: 'Rohan Sharma',
  employeeCode: 'ROHAN-01',
  role: 'staff' as const,
  storeId: STORE_ID,
};

const activeBillingSnapshot = {
  server_now: '2026-12-01T12:00:00.000Z',
  store: { id: STORE_ID, name: 'Everytime Creamery' },
  terminal: {
    id: TERMINAL_ID,
    store_id: STORE_ID,
    terminal_number: '01',
    device_name: 'Counter Terminal #01',
  },
  actor: {
    id: '22222222-2222-2222-2222-222222222222',
    full_name: 'Rohan Sharma',
    role: 'staff' as const,
    cashier_code: 'ROHAN-01',
  },
  active: true,
  active_session: {
    session_id: SESSION_ID,
    store_id: STORE_ID,
    terminal_id: TERMINAL_ID,
    staff_member_id: STAFF_ID,
    staff_member_name: 'Rohan Sharma',
    cashier_code: 'ROHAN-01',
    started_at: '2026-12-01T10:00:00.000Z',
    started_by: '22222222-2222-2222-2222-222222222222',
    started_by_name: 'Rohan Sharma',
    status: 'ACTIVE' as const,
    order_count: 0,
    sales_total_paise: 0,
  },
  previous_session: null,
  active_cashiers: [
    {
      id: STAFF_ID,
      full_name: 'Rohan Sharma',
      cashier_code: 'ROHAN-01',
      store_id: STORE_ID,
      is_active: true,
    },
  ],
};

function makeMultiCategoryCatalogResponse(overrides?: {
  shakeLargePricePaise?: number;
  shakeLargeArchived?: boolean;
}) {
  return {
    success: true,
    data: {
      categories: [
        { id: 'frequent', label: 'Frequent', icon_name: 'Flame', sort_order: 1, is_archived: false },
        { id: 'extra', label: 'Extra', icon_name: 'Layers', sort_order: 2, is_archived: false },
        { id: 'gelato', label: 'Gelato', icon_name: 'IceCream', sort_order: 3, is_archived: false },
        { id: 'sundaes', label: 'Sundaes', icon_name: 'Cherry', sort_order: 4, is_archived: false },
        { id: 'waffle', label: 'Waffle', icon_name: 'UtensilsCrossed', sort_order: 5, is_archived: false },
        { id: 'thickshakes', label: 'Thickshakes', icon_name: 'CupSoda', sort_order: 6, is_archived: false },
        { id: 'tubs', label: 'Takeaway Tubs', icon_name: 'Package', sort_order: 7, is_archived: false },
        { id: 'hot_chocolate', label: 'Hot Chocolate', icon_name: 'Coffee', sort_order: 8, is_archived: false },
        { id: 'specialty_drinks', label: 'Specialty Drinks', icon_name: 'Sparkles', sort_order: 9, is_archived: false },
      ],
      items: [
        // 1. Thickshakes item with 3 active variants + 1 archived variant (should be hidden)
        //    Notice interaction_type is 'gelato_sizes' as assigned by deriveInteractionType()!
        {
          id: 'shake-belgian-choc',
          name: 'Belgian Chocolate Shake',
          category_id: 'thickshakes',
          base_price_paise: 14900,
          interaction_type: 'gelato_sizes',
          is_frequent: true,
          is_available: true,
          is_archived: false,
          menu_variants: [
            { id: 'shake-belgian-small', label: 'Small', price_paise: 14900, volume_ml: 250, is_archived: false },
            { id: 'shake-belgian-medium', label: 'Medium', price_paise: 19900, volume_ml: 350, is_archived: false },
            {
              id: 'shake-belgian-large',
              label: 'Large',
              price_paise: overrides?.shakeLargePricePaise ?? 24900,
              volume_ml: 500,
              is_archived: overrides?.shakeLargeArchived ?? false,
            },
            { id: 'shake-belgian-retired', label: 'Jumbo Retired', price_paise: 39900, volume_ml: 750, is_archived: true },
          ],
        },
        // 2. Sundaes item WITH variants (even if interaction_type was stale 'direct')
        {
          id: 'sundae-brownie-blast',
          name: 'Brownie Gelato Blast',
          category_id: 'sundaes',
          base_price_paise: 17900,
          interaction_type: 'direct',
          is_frequent: false,
          is_available: true,
          is_archived: false,
          menu_variants: [
            { id: 'sundae-brownie-regular', label: 'Regular', price_paise: 17900, is_archived: false },
            { id: 'sundae-brownie-grande', label: 'Grande', price_paise: 25900, is_archived: false },
          ],
        },
        // 3. Sundaes item WITHOUT variants (must remain direct add)
        {
          id: 'sundae-hot-choc-fudge',
          name: 'Hot Chocolate Fudge',
          category_id: 'sundaes',
          base_price_paise: 14900,
          interaction_type: 'direct',
          is_frequent: true,
          is_available: true,
          is_archived: false,
          menu_variants: [],
        },
        // 4. Takeaway Tub item marked Frequent (must still open variant selector inside Frequent tab!)
        {
          id: 'tub-classic-vanilla',
          name: 'Classic Vanilla Tub',
          category_id: 'tubs',
          base_price_paise: 16900,
          interaction_type: 'gelato_sizes',
          is_frequent: true,
          is_available: true,
          is_archived: false,
          menu_variants: [
            { id: 'tub-classic-vanilla-250', label: '250ml', price_paise: 16900, volume_ml: 250, is_archived: false },
            { id: 'tub-classic-vanilla-500', label: '500ml', price_paise: 32900, volume_ml: 500, is_archived: false },
          ],
        },
        // 5. Waffle WITH variants AND scoop add-ons
        {
          id: 'waffle-nutella-bliss',
          name: 'Nutella Bliss Waffle',
          category_id: 'waffle',
          base_price_paise: 12900,
          interaction_type: 'waffle_scoop',
          is_frequent: false,
          is_available: true,
          is_archived: false,
          menu_variants: [
            { id: 'waffle-nutella-half', label: 'Half', price_paise: 12900, is_archived: false },
            { id: 'waffle-nutella-full', label: 'Full', price_paise: 18900, is_archived: false },
          ],
        },
        // 6. Waffle WITHOUT variants (unchanged scoop-only dialog)
        {
          id: 'waffle-plain-butter',
          name: 'Belgian Waffle Plain',
          category_id: 'waffle',
          base_price_paise: 12900,
          interaction_type: 'waffle_scoop',
          is_frequent: false,
          is_available: true,
          is_archived: false,
          menu_variants: [],
        },
        // 7. Custom owner category WITH variants
        {
          id: 'drink-matcha-latte',
          name: 'Iced Matcha Latte',
          category_id: 'specialty_drinks',
          base_price_paise: 15900,
          interaction_type: 'gelato_sizes',
          is_frequent: false,
          is_available: true,
          is_archived: false,
          menu_variants: [
            { id: 'matcha-oat', label: 'Oat Milk', price_paise: 18900, is_archived: false },
            { id: 'matcha-regular', label: 'Regular Milk', price_paise: 15900, is_archived: false },
          ],
        },
        // 8. Gelato single-scoop (Invariant 2: always direct 85g, no variants)
        {
          id: 'gelato-madagascar-vanilla',
          name: 'Madagascar Vanilla',
          category_id: 'gelato',
          base_price_paise: 9900,
          interaction_type: 'direct',
          is_frequent: false,
          is_available: true,
          is_archived: false,
          menu_variants: [],
        },
        // 9. Extra item WITHOUT variants
        {
          id: 'extra-wafer-cone',
          name: 'Wafer Cone',
          category_id: 'extra',
          base_price_paise: 1500,
          interaction_type: 'direct',
          is_frequent: true,
          is_available: true,
          is_archived: false,
          menu_variants: [],
        },
      ],
    },
  };
}

describe('Phase 2 Task 1 — Universal Product Variants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    resetSessionTokenCounter(1);
    mockFetchOrdersFromDatabaseWithStatus.mockResolvedValue({ orders: [] });
    mockGetCurrentBillingSessionAction.mockResolvedValue({
      success: true,
      data: activeBillingSnapshot,
    });
    mockGetStaffMenuCatalogAction.mockResolvedValue(makeMultiCategoryCatalogResponse());
  });

  afterEach(() => {
    clearOrderHistory();
    localStorage.clear();
  });

  describe('1. Pure Variant Resolution, Validation & Catalog Transformation', () => {
    it('enables valid variants across non-gelato categories regardless of active tab and rejects invalid/archived/unavailable variants', () => {
      const shake: MenuItem = {
        id: 'shake-1',
        name: 'Belgian Shake',
        categoryId: 'thickshakes',
        basePricePaise: 14900,
        interactionType: 'gelato_sizes',
        isAvailable: true,
        isArchived: false,
        variants: [
          { id: 'v-small', label: 'Small', pricePaise: 14900 },
          { id: 'v-large', label: 'Large', pricePaise: 22900 },
          { id: 'v-archived', label: 'Archived XL', pricePaise: 29900, isArchived: true },
          { id: 'v-soldout', label: 'Sold Out', pricePaise: 19900, isAvailable: false },
          { id: 'v-zero', label: 'Bad Free', pricePaise: 0 },
          { id: 'v-blank', label: '   ', pricePaise: 10000 },
        ],
      };

      expect(isValidSelectableVariant({ id: 'v-small', label: 'Small', pricePaise: 14900 })).toBe(true);
      expect(isValidSelectableVariant({ id: 'v-zero', label: 'Bad', pricePaise: 0 })).toBe(false);
      expect(isValidSelectableVariant({ id: 'v-neg', label: 'Neg', pricePaise: -100 })).toBe(false);

      // Works identically in 'thickshakes' tab AND in virtual 'frequent' tab
      for (const tab of ['thickshakes', 'frequent', undefined] as const) {
        const selectable = getSelectableVariantsForProduct(shake, tab);
        expect(selectable.map((v) => v.id)).toEqual(['v-small', 'v-large']);
        expect(productHasSelectableVariants(shake, tab)).toBe(true);
      }

      // Valid variant resolves cleanly
      expect(resolveProductVariantSelection(shake, 'v-large', 'thickshakes')?.pricePaise).toBe(22900);
      expect(resolveProductVariantSelection(shake, 'v-large', 'frequent')?.pricePaise).toBe(22900);

      // Invalid, archived, unavailable, and cross-product variants are rejected
      expect(resolveProductVariantSelection(shake, 'v-archived', 'thickshakes')).toBeNull();
      expect(resolveProductVariantSelection(shake, 'v-soldout', 'thickshakes')).toBeNull();
      expect(resolveProductVariantSelection(shake, 'v-zero', 'thickshakes')).toBeNull();
      expect(resolveProductVariantSelection(shake, 'other-product-variant', 'thickshakes')).toBeNull();
      expect(resolveProductVariantSelection(shake, '', 'thickshakes')).toBeNull();
    });

    it('preserves Gelato Invariant 2 (no variants outside legacy tubs fallback) and transforms DB rows safely', () => {
      const gelatoFromDb = transformDbItemToMenuItem({
        id: 'gelato-pistachio',
        name: 'Pistachio',
        category_id: 'gelato',
        base_price_paise: 9900,
        interaction_type: 'gelato_sizes',
        is_available: true,
        is_archived: false,
        menu_variants: [
          { id: 'stale-var', label: '250ml', price_paise: 19900, is_archived: false },
        ],
      });
      expect(gelatoFromDb.interactionType).toBe('direct');
      expect(gelatoFromDb.variants).toBeUndefined();
      expect(getSelectableVariantsForProduct(gelatoFromDb, 'gelato')).toEqual([]);

      // Non-gelato item with stale interaction_type='direct' in DB still gets active variants
      const sundaeFromDb = transformDbItemToMenuItem({
        id: 'sundae-1',
        name: 'Brownie Blast',
        category_id: 'sundaes',
        base_price_paise: 17900,
        interaction_type: 'direct',
        is_available: true,
        is_archived: false,
        menu_variants: [
          { id: 's-reg', label: 'Regular', price_paise: 17900, is_archived: false },
          { id: 's-lg', label: 'Grande', price_paise: 25900, is_archived: false },
          { id: 's-bad', label: 'Archived', price_paise: 30000, is_archived: true },
        ],
      });
      expect(sundaeFromDb.variants).toHaveLength(2);
      expect(sundaeFromDb.interactionType).not.toBe('direct');
      expect(productHasSelectableVariants(sundaeFromDb, 'sundaes')).toBe(true);
    });

    it('reconcileCartItemsWithCatalog rejects invalid/cross-product/missing variants even if variantLabel matches', () => {
      const catalog: MenuItem[] = [
        {
          id: 'shake-belgian-choc',
          name: 'Belgian Chocolate Shake',
          categoryId: 'thickshakes',
          basePricePaise: 14900,
          interactionType: 'gelato_sizes',
          isAvailable: true,
          isArchived: false,
          variants: [
            { id: 'shake-belgian-small', label: 'Small', pricePaise: 14900 },
            { id: 'shake-belgian-large', label: 'Large', pricePaise: 24900 },
          ],
        },
        {
          id: 'sundae-hot-choc-fudge',
          name: 'Hot Chocolate Fudge',
          categoryId: 'sundaes',
          basePricePaise: 14900,
          interactionType: 'direct',
          isAvailable: true,
          isArchived: false,
        },
      ];

      // 1. Cross-product variantId carrying a matching label must be rejected
      const crossProductResult = reconcileCartItemsWithCatalog(
        [
          {
            lineId: 'shake-belgian-choc::var=other-item-large::addon=none',
            productId: 'shake-belgian-choc',
            productName: 'Belgian Chocolate Shake',
            variantId: 'other-item-large',
            variantLabel: 'Large',
            unitPricePaise: 24900,
            quantity: 1,
            lineTotalPaise: 24900,
          },
        ],
        catalog
      );
      expect(crossProductResult.reconciledItems).toHaveLength(0);
      expect(crossProductResult.unresolvedItems).toHaveLength(1);

      // 2. Missing variantId on a variant-configured product must be rejected
      const missingVariantResult = reconcileCartItemsWithCatalog(
        [
          {
            lineId: 'shake-belgian-choc::var=default::addon=none',
            productId: 'shake-belgian-choc',
            productName: 'Belgian Chocolate Shake',
            unitPricePaise: 14900,
            quantity: 1,
            lineTotalPaise: 14900,
          },
        ],
        catalog
      );
      expect(missingVariantResult.reconciledItems).toHaveLength(0);
      expect(missingVariantResult.unresolvedItems).toHaveLength(1);

      // 3. Variant supplied on a product WITHOUT variants must be rejected
      const unexpectedVariantResult = reconcileCartItemsWithCatalog(
        [
          {
            lineId: 'sundae-hot-choc-fudge::var=bogus::addon=none',
            productId: 'sundae-hot-choc-fudge',
            productName: 'Hot Chocolate Fudge',
            variantId: 'bogus',
            variantLabel: 'Large',
            unitPricePaise: 14900,
            quantity: 1,
            lineTotalPaise: 14900,
          },
        ],
        catalog
      );
      expect(unexpectedVariantResult.reconciledItems).toHaveLength(0);
      expect(unexpectedVariantResult.unresolvedItems).toHaveLength(1);
    });

    it('ProductVariantDialog renders an unavailable alert and no fabricated fallback variants when no valid variants exist', () => {
      const brokenItem: MenuItem = {
        id: 'tub-no-valid',
        name: 'Broken Tub',
        categoryId: 'tubs',
        basePricePaise: 16900,
        interactionType: 'gelato_sizes',
        variants: [
          { id: 'old', label: '250ml', pricePaise: 16900, isArchived: true },
        ],
      };
      const onSelect = vi.fn();
      const onClose = vi.fn();

      render(
        <ProductVariantDialog
          isOpen={true}
          item={brokenItem}
          activeCategoryId="tubs"
          onClose={onClose}
          onSelectVariant={onSelect}
        />
      );

      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByRole('alert')).toHaveTextContent(/No valid variants/i);
      expect(within(dialog).queryByRole('button', { name: /250ml/i })).not.toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: /500ml/i })).not.toBeInTheDocument();
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  describe('2. Multi-Category Variant Selection, Cart Identity & Pricing in Staff POS', () => {
    it('supports variants across Thickshakes, Sundaes, Takeaway Tubs (including Frequent tab), and Custom Categories while excluding archived variants', async () => {
      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        expect(screen.getByRole('article', { name: /Classic Vanilla Tub/i })).toBeInTheDocument();
      });

      const cart = screen.getByLabelText('Order Cart');

      // A. Frequent tab: Classic Vanilla Tub (categoryId='tubs') MUST open variant dialog (never add invalid 85ml!)
      const freqTubCard = screen.getByRole('article', { name: /Classic Vanilla Tub/i });
      expect(within(freqTubCard).getByText('250ml / 500ml')).toBeInTheDocument();
      expect(within(freqTubCard).getByText('₹169 / ₹329')).toBeInTheDocument();
      expect(within(freqTubCard).getByRole('button', { name: /Add Classic Vanilla Tub/i })).toHaveTextContent('Select');

      fireEvent.click(freqTubCard);
      let dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText('Classic Vanilla Tub')).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: /500ml/i }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(within(cart).getByText('Classic Vanilla Tub')).toBeInTheDocument();
      expect(within(cart).getByText('500ml')).toBeInTheDocument();
      expect(within(cart).queryByText('85ml')).not.toBeInTheDocument();

      // B. Thickshakes tab: 3-variant product shows "3 Options" & range ₹149 – ₹249, hides archived variant
      fireEvent.click(screen.getByRole('button', { name: /Thickshakes/i }));
      const shakeCard = screen.getByRole('article', { name: /Belgian Chocolate Shake/i });
      expect(within(shakeCard).getByText('3 Options')).toBeInTheDocument();
      expect(within(shakeCard).getByText('₹149 – ₹249')).toBeInTheDocument();

      fireEvent.click(shakeCard);
      dialog = screen.getByRole('dialog');
      expect(within(dialog).getByRole('button', { name: /Small/i })).toHaveTextContent('₹149');
      expect(within(dialog).getByRole('button', { name: /Medium/i })).toHaveTextContent('₹199');
      expect(within(dialog).getByRole('button', { name: /Large/i })).toHaveTextContent('₹249');
      // Archived variant MUST NOT be shown
      expect(within(dialog).queryByText(/Jumbo Retired/i)).not.toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: /Large/i }));
      expect(within(cart).getByText('Belgian Chocolate Shake')).toBeInTheDocument();
      expect(within(cart).getByText('Large')).toBeInTheDocument();

      // C. Sundaes tab: variant product opens dialog, while variantless product adds directly
      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      const brownieCard = screen.getByRole('article', { name: /Brownie Gelato Blast/i });
      expect(within(brownieCard).getByText('Regular / Grande')).toBeInTheDocument();
      expect(within(brownieCard).getByText('₹179 / ₹259')).toBeInTheDocument();

      fireEvent.click(brownieCard);
      dialog = screen.getByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: /Grande/i }));
      expect(within(cart).getByText('Brownie Gelato Blast')).toBeInTheDocument();
      expect(within(cart).getByText('Grande')).toBeInTheDocument();

      // Variantless sundae still adds directly with no dialog
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();

      // D. Custom category ("Specialty Drinks"): opens variant dialog cleanly
      fireEvent.click(screen.getByRole('button', { name: /Specialty Drinks/i }));
      fireEvent.click(screen.getByRole('article', { name: /Iced Matcha Latte/i }));
      dialog = screen.getByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: /Oat Milk/i }));
      expect(within(cart).getByText('Iced Matcha Latte')).toBeInTheDocument();
      expect(within(cart).getByText('Oat Milk')).toBeInTheDocument();
    });

    it('keeps distinct variants of the same product as distinct cart items and merges identical variants', async () => {
      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Thickshakes/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Thickshakes/i }));
      const cart = screen.getByLabelText('Order Cart');

      // Add Small (₹149)
      fireEvent.click(screen.getByRole('article', { name: /Belgian Chocolate Shake/i }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Small/i }));

      // Add Large (₹249) -> MUST be a second distinct cart line
      fireEvent.click(screen.getByRole('article', { name: /Belgian Chocolate Shake/i }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Large/i }));

      // Add Small again -> merges with Small line (qty 2), leaving Large at qty 1
      fireEvent.click(screen.getByRole('article', { name: /Belgian Chocolate Shake/i }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Small/i }));

      const listItems = within(cart).getAllByRole('listitem');
      expect(listItems).toHaveLength(2);
      expect(listItems[0]).toHaveAttribute('aria-label', '2x Belgian Chocolate Shake');
      expect(within(listItems[0]).getByText('Small')).toBeInTheDocument();
      expect(within(listItems[0]).getByText('₹298')).toBeInTheDocument();

      expect(listItems[1]).toHaveAttribute('aria-label', '1x Belgian Chocolate Shake');
      expect(within(listItems[1]).getByText('Large')).toBeInTheDocument();
      expect(within(listItems[1]).getAllByText('₹249').length).toBeGreaterThanOrEqual(1);

      // Subtotal = 298 + 249 = ₹547 (54700 paise); 5% GST = ₹27.35; Total = ₹574.35
      expect(within(cart).getByText('₹547')).toBeInTheDocument();
      expect(within(cart).getByText('₹574.35')).toBeInTheDocument();
    });

    it('updates prices dynamically when changing variants on a variant-enabled Waffle while leaving variantless waffles unchanged', async () => {
      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Waffle/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Waffle/i }));
      const cart = screen.getByLabelText('Order Cart');

      // 1. Waffle WITH variants (Half ₹129 / Full ₹189)
      fireEvent.click(screen.getByRole('article', { name: /Nutella Bliss Waffle/i }));
      const dialog = screen.getByRole('dialog');

      // Defaults to Half (₹129) -> No Scoop ₹129, Vanilla Scoop ₹189 (+₹60)
      const halfBtn = within(dialog).getByRole('button', { name: /Half/i });
      const fullBtn = within(dialog).getByRole('button', { name: /Full/i });
      expect(halfBtn).toHaveAttribute('aria-pressed', 'true');
      expect(within(dialog).getByRole('button', { name: /No Scoop/i })).toHaveTextContent('₹129');
      expect(within(dialog).getByRole('button', { name: /Vanilla Scoop/i })).toHaveTextContent('₹189');

      // Switch variant to Full (₹189) -> prices immediately update to ₹189 / ₹249!
      fireEvent.click(fullBtn);
      expect(fullBtn).toHaveAttribute('aria-pressed', 'true');
      expect(within(dialog).getByRole('button', { name: /No Scoop/i })).toHaveTextContent('₹189');
      expect(within(dialog).getByRole('button', { name: /Vanilla Scoop/i })).toHaveTextContent('₹249');

      // Add Full + Vanilla Scoop (₹249)
      fireEvent.click(within(dialog).getByRole('button', { name: /Vanilla Scoop/i }));
      expect(within(cart).getByText('Nutella Bliss Waffle')).toBeInTheDocument();
      expect(within(cart).getByText('Full')).toBeInTheDocument();
      expect(within(cart).getByText('+ Vanilla Scoop')).toBeInTheDocument();
      expect(within(cart).getAllByText('₹249').length).toBeGreaterThanOrEqual(1);

      // 2. Waffle WITHOUT variants still opens scoop-only dialog with no variant selector
      fireEvent.click(screen.getByRole('article', { name: /Belgian Waffle Plain/i }));
      const plainDialog = screen.getByRole('dialog');
      expect(within(plainDialog).getByText('Add a scoop?')).toBeInTheDocument();
      expect(within(plainDialog).queryByRole('group', { name: /Select Variant/i })).not.toBeInTheDocument();
      fireEvent.click(within(plainDialog).getByRole('button', { name: /No Scoop/i }));
      expect(within(cart).getByText('Belgian Waffle Plain')).toBeInTheDocument();
    });
  });

  describe('3. Draft Persistence, Offline Workflow & Server Checkout Validation', () => {
    it('preserves multi-category product variants across draft persistence and unmount/remount restoration', async () => {
      const { unmount } = render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Thickshakes/i })).toBeInTheDocument();
      });

      // Add Large Thickshake (₹249)
      fireEvent.click(screen.getByRole('button', { name: /Thickshakes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Belgian Chocolate Shake/i }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Large/i }));

      // Add Grande Sundae (₹259)
      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Brownie Gelato Blast/i }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Grande/i }));

      // Verify localStorage draft saved both variants accurately
      await waitFor(() => {
        const raw = localStorage.getItem('active_pos_tickets_v1');
        expect(raw).toBeTruthy();
        const parsed = JSON.parse(raw!);
        expect(parsed.tickets[0].items).toHaveLength(2);
        expect(parsed.tickets[0].items[0]).toMatchObject({
          productId: 'shake-belgian-choc',
          variantId: 'shake-belgian-large',
          variantLabel: 'Large',
          unitPricePaise: 24900,
        });
        expect(parsed.tickets[0].items[1]).toMatchObject({
          productId: 'sundae-brownie-blast',
          variantId: 'sundae-brownie-grande',
          variantLabel: 'Grande',
          unitPricePaise: 25900,
        });
      });

      // Unmount and remount to simulate full page reload
      unmount();
      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      const restoredCart = screen.getByLabelText('Order Cart');
      await waitFor(() => {
        expect(within(restoredCart).getByText('Belgian Chocolate Shake')).toBeInTheDocument();
        expect(within(restoredCart).getByText('Large')).toBeInTheDocument();
        expect(within(restoredCart).getByText('Brownie Gelato Blast')).toBeInTheDocument();
        expect(within(restoredCart).getByText('Grande')).toBeInTheDocument();
      });

      // Subtotal 249 + 259 = ₹508; 5% tax = ₹25.40; Total = ₹533.40
      expect(within(restoredCart).getByText('₹508')).toBeInTheDocument();
      expect(within(restoredCart).getByText('₹533.40')).toBeInTheDocument();
    });

    it('works offline from cached catalog with multi-category variants and preserves variant IDs/idempotency on retry sync', async () => {
      // Seed offline cached catalog with variants across multiple categories
      localStorage.setItem(
        CACHED_MENU_CATALOG_KEY,
        JSON.stringify({
          categories: [
            { id: 'frequent', label: 'Frequent', iconName: 'Flame', description: '' },
            { id: 'thickshakes', label: 'Thickshakes', iconName: 'CupSoda', description: '' },
            { id: 'sundaes', label: 'Sundaes', iconName: 'Cherry', description: '' },
          ],
          items: [
            {
              id: 'shake-belgian-choc',
              name: 'Belgian Chocolate Shake',
              categoryId: 'thickshakes' as CategoryId,
              basePricePaise: 14900,
              interactionType: 'gelato_sizes',
              isFrequent: true,
              isAvailable: true,
              isArchived: false,
              variants: [
                { id: 'shake-belgian-small', label: 'Small', pricePaise: 14900 },
                { id: 'shake-belgian-large', label: 'Large', pricePaise: 24900 },
              ],
            },
          ],
          updatedAt: Date.now(),
        })
      );

      // Simulate offline: catalog action fails and checkout fails with network error
      mockGetStaffMenuCatalogAction.mockRejectedValue(new Error('Failed to fetch: offline'));
      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: false,
        error: 'Failed to fetch: network disconnected',
      });

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        expect(screen.getByRole('article', { name: /Belgian Chocolate Shake/i })).toBeInTheDocument();
      });

      // Select Large from Frequent tab while offline
      fireEvent.click(screen.getByRole('article', { name: /Belgian Chocolate Shake/i }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Large/i }));

      const cart = screen.getByLabelText('Order Cart');
      fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      const payDialog = screen.getByRole('dialog');
      fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

      await waitFor(() => {
        expect(within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i })).toBeInTheDocument();
      });
      fireEvent.click(within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i }));

      await waitFor(() => {
        const stored = loadOrderHistory();
        expect(stored).toHaveLength(1);
        expect(stored[0].syncStatus).toBe('SYNC_FAILED');
        expect(stored[0].items[0]).toMatchObject({
          productId: 'shake-belgian-choc',
          variantId: 'shake-belgian-large',
          variantLabel: 'Large',
          unitPricePaise: 24900,
        });
      });

      const queuedOrderId = loadOrderHistory()[0].id;

      // Connectivity returns: catalog refreshes and retry syncs with the SAME order.id and variantId
      mockGetStaffMenuCatalogAction.mockResolvedValue(makeMultiCategoryCatalogResponse());
      mockPushOrderToDatabase.mockImplementationOnce(async (order: PosOrder) => ({
        success: true,
        orderId: order.id,
        data: {
          order_id: order.id,
          token_terminal: 'T1',
          token_seq: 9,
          subtotal_paise: 24900,
          discount_paise: 0,
          tax_paise: 1245,
          cgst_paise: 623,
          sgst_paise: 622,
          total_paise: 26145,
          idempotent: false,
        },
      }));

      fireEvent.click(screen.getByRole('button', { name: /Retry Sync/i }));

      await waitFor(() => {
        const synced = loadOrderHistory();
        expect(synced).toHaveLength(1);
        expect(synced[0].id).toBe(queuedOrderId);
        expect(synced[0].syncStatus).toBe('SYNCED');
      });

      const retriedOrder: PosOrder = mockPushOrderToDatabase.mock.calls[1][0];
      expect(retriedOrder.id).toBe(queuedOrderId);
      expect(retriedOrder.items[0].variantId).toBe('shake-belgian-large');
      expect(retriedOrder.items[0].unitPricePaise).toBe(24900);
    });

    it('detects server variant price changes before checkout, updates after explicit confirmation, and submits authoritative variant payload', async () => {
      // Initial catalog: Large Thickshake is ₹249
      mockGetStaffMenuCatalogAction.mockResolvedValueOnce(
        makeMultiCategoryCatalogResponse({ shakeLargePricePaise: 24900 })
      );

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Thickshakes/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Thickshakes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Belgian Chocolate Shake/i }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Large/i }));

      // Owner reprices Large variant from ₹249 -> ₹279 before checkout
      mockGetStaffMenuCatalogAction.mockResolvedValue(
        makeMultiCategoryCatalogResponse({ shakeLargePricePaise: 27900 })
      );

      const cart = screen.getByLabelText('Order Cart');
      fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      const payDialog = screen.getByRole('dialog');

      await waitFor(() => {
        const diffAlert = within(payDialog).getByRole('alert', {
          name: /Catalog Price or Availability Change/i,
        });
        expect(diffAlert).toHaveTextContent(/Belgian Chocolate Shake \(Large\)/i);
        expect(diffAlert).toHaveTextContent(/₹249.*₹279/);
      });

      expect(mockPushOrderToDatabase).not.toHaveBeenCalled();

      // Accept updated price -> subtotal ₹279, tax ₹13.95, total ₹292.95 (29295 paise)
      fireEvent.click(within(payDialog).getByRole('button', { name: /Accept Updated Prices/i }));

      mockPushOrderToDatabase.mockImplementationOnce(async (order: PosOrder) => ({
        success: true,
        orderId: order.id,
        data: {
          order_id: order.id,
          token_terminal: 'T1',
          token_seq: 1,
          subtotal_paise: 27900,
          discount_paise: 0,
          tax_paise: 1395,
          cgst_paise: 698,
          sgst_paise: 697,
          total_paise: 29295,
        },
      }));

      fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(1);
      const submittedOrder: PosOrder = mockPushOrderToDatabase.mock.calls[0][0];
      expect(submittedOrder.items[0]).toMatchObject({
        productId: 'shake-belgian-choc',
        variantId: 'shake-belgian-large',
        variantLabel: 'Large',
        unitPricePaise: 27900,
      });
      expect(submittedOrder.totalPaise).toBe(29295);
    });
  });
});
