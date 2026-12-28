import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';

const mockGetCurrentBillingSessionAction = vi.fn();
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
  getStaffMenuCatalogAction: (...args: unknown[]) => mockGetStaffMenuCatalogAction(...args),
}));

vi.mock('@/app/actions/billing-sessions', () => ({
  getCurrentBillingSessionAction: (...args: unknown[]) =>
    mockGetCurrentBillingSessionAction(...args),
  startBillingSessionAction: vi.fn(),
  stopBillingSessionAction: vi.fn(),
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
    pushOrderToDatabase: (...args: unknown[]) => mockPushOrderToDatabase(...args),
    syncOfflineOrderToDatabase: (...args: unknown[]) => mockPushOrderToDatabase(...args),
    fetchOrdersFromDatabaseWithStatus: (...args: unknown[]) =>
      mockFetchOrdersFromDatabaseWithStatus(...args),
  };
});

import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import { ProductCard } from '@/components/staff/pos/ProductCard';
import { ProductVariantDialog } from '@/components/staff/pos/ProductVariantDialog';
import { HotChocolateDialog } from '@/components/staff/pos/HotChocolateDialog';
import {
  calculateTaxPreviewPaise,
  calculateTaxSplitPaise,
  calculateFinalPayablePaise,
  calculateDiscountPaise,
} from '@/lib/pos/calculations';
import {
  CACHED_MENU_CATALOG_KEY,
  reconcileCartItemsWithCatalog,
  saveCachedCatalog,
  loadCachedCatalog,
  transformDbItemToMenuItem,
} from '@/lib/pos/menuCatalog';
import { resetSessionTokenCounter, type PosOrder } from '@/lib/pos/order';
import { clearOrderHistory, loadOrderHistory } from '@/lib/pos/orderHistory';
import type { MenuItem } from '@/lib/mock/menu';

const STORE_ID = '00000000-0000-0000-0000-000000000001';
const TERMINAL_ID = '00000000-0000-0000-0000-000000000002';
const SESSION_ID = '55555555-5555-5555-5555-555555555551';
const STAFF_ID = '44444444-4444-4444-4444-444444444441';

const activeBillingSnapshot = {
  server_now: '2026-12-01T15:00:00.000Z',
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

function makeOptionBHotChocolateCatalogResponse(overrides?: {
  classicVariants?: Array<{ id: string; label: string; price_paise: number; is_archived?: boolean }>;
  hazelnutVariants?: Array<{ id: string; label: string; price_paise: number; is_archived?: boolean }>;
}) {
  const classicVariants = overrides?.classicVariants ?? [
    { id: 'hot-choc-classic-small', label: 'Small', price_paise: 7900 },
    { id: 'hot-choc-classic-large', label: 'Large', price_paise: 14900 },
  ];
  const hazelnutVariants = overrides?.hazelnutVariants ?? [
    { id: 'hot-choc-hazelnut-small', label: 'Small', price_paise: 7900 },
    { id: 'hot-choc-hazelnut-large', label: 'Large', price_paise: 14900 },
  ];

  return {
    success: true,
    data: {
      categories: [
        { id: 'frequent', label: 'Frequent', icon_name: 'Flame', sort_order: 1, is_archived: false },
        { id: 'hot_chocolate', label: 'Hot Chocolate', icon_name: 'Coffee', sort_order: 8, is_archived: false },
      ],
      items: [
        {
          id: 'hot-choc-classic',
          name: 'Classic Thick Hot Chocolate',
          category_id: 'hot_chocolate',
          base_price_paise: classicVariants[0]?.price_paise ?? 7900,
          interaction_type: classicVariants.length > 0 ? 'hot_chocolate_options' : 'direct',
          is_premium: false,
          is_frequent: false,
          is_available: true,
          is_archived: false,
          menu_variants: classicVariants.map((v) => ({
            ...v,
            menu_item_id: 'hot-choc-classic',
            volume_ml: null,
            is_archived: Boolean(v.is_archived),
          })),
        },
        {
          id: 'hot-choc-hazelnut',
          name: 'Hazelnut Hot Chocolate',
          category_id: 'hot_chocolate',
          base_price_paise: hazelnutVariants[0]?.price_paise ?? 7900,
          interaction_type: hazelnutVariants.length > 0 ? 'hot_chocolate_options' : 'direct',
          is_premium: true,
          is_frequent: false,
          is_available: true,
          is_archived: false,
          menu_variants: hazelnutVariants.map((v) => ({
            ...v,
            menu_item_id: 'hot-choc-hazelnut',
            volume_ml: null,
            is_archived: Boolean(v.is_archived),
          })),
        },
      ],
    },
  };
}

describe('Phase 2 Task 2 — Confirmed Hot Chocolate Catalog Configuration (Option B)', () => {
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
  });

  afterEach(() => {
    clearOrderHistory();
    localStorage.clear();
  });

  it('1. Configures Classic Thick & Hazelnut Hot Chocolate with Small (₹79) and Large (₹149), keeping both products distinct across cart, payment preview, server submission, and order history', async () => {
    // Use non-default Supabase variant IDs to verify actual DB variant IDs are always used (never hardcoded)
    mockGetStaffMenuCatalogAction.mockResolvedValue(
      makeOptionBHotChocolateCatalogResponse({
        classicVariants: [
          { id: 'sb-var-classic-small-01', label: 'Small', price_paise: 7900 },
          { id: 'sb-var-classic-large-02', label: 'Large', price_paise: 14900 },
        ],
        hazelnutVariants: [
          { id: 'sb-var-hazelnut-small-03', label: 'Small', price_paise: 7900 },
          { id: 'sb-var-hazelnut-large-04', label: 'Large', price_paise: 14900 },
        ],
      })
    );

    mockPushOrderToDatabase.mockImplementation(async (order: PosOrder) => ({
      success: true,
      orderId: order.id,
      data: {
        order_id: order.id,
        token_terminal: 'T1',
        token_seq: 1,
        subtotal_paise: order.subtotalPaise,
        discount_paise: order.discountPaise,
        tax_paise: order.taxPreviewPaise,
        cgst_paise: order.cgstPaise ?? 0,
        sgst_paise: order.sgstPaise ?? 0,
        total_paise: order.totalPaise,
      },
    }));

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Hot Chocolate/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Hot Chocolate/i }));

    // Both existing products appear separately with Small / Large (₹79 / ₹149)
    const classicCard = screen.getByRole('article', { name: /^Classic Thick Hot Chocolate$/i });
    const hazelnutCard = screen.getByRole('article', { name: /^Hazelnut Hot Chocolate$/i });
    expect(within(classicCard).getByText('Small / Large')).toBeInTheDocument();
    expect(within(classicCard).getByText('₹79 / ₹149')).toBeInTheDocument();
    expect(within(hazelnutCard).getByText('Small / Large')).toBeInTheDocument();
    expect(within(hazelnutCard).getByText('₹79 / ₹149')).toBeInTheDocument();

    // 1) Select Classic Small = ₹79
    fireEvent.click(classicCard);
    let dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Classic Thick Hot Chocolate')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Small/i })).toHaveTextContent('₹79');
    expect(within(dialog).getByRole('button', { name: /Large/i })).toHaveTextContent('₹149');
    expect(within(dialog).queryByText(/Awaiting owner confirmation/i)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /Small/i }));

    // 2) Select Classic Large = ₹149
    fireEvent.click(classicCard);
    dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Large/i }));

    // 3) Select Hazelnut Small = ₹79
    fireEvent.click(hazelnutCard);
    dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Hazelnut Hot Chocolate')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Small/i })).toHaveTextContent('₹79');
    expect(within(dialog).getByRole('button', { name: /Large/i })).toHaveTextContent('₹149');
    fireEvent.click(within(dialog).getByRole('button', { name: /Small/i }));

    // 4) Select Hazelnut Large = ₹149
    fireEvent.click(hazelnutCard);
    dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Large/i }));

    // All 4 product/variant selections MUST remain distinct lines in the cart
    const cart = screen.getByLabelText('Order Cart');
    const cartLines = within(cart).getAllByRole('listitem');
    expect(cartLines).toHaveLength(4);
    expect(cartLines[0]).toHaveAttribute('aria-label', '1x Classic Thick Hot Chocolate');
    expect(within(cartLines[0]).getByText('Small')).toBeInTheDocument();
    expect(within(cartLines[0]).getAllByText('₹79').length).toBeGreaterThanOrEqual(1);

    expect(cartLines[1]).toHaveAttribute('aria-label', '1x Classic Thick Hot Chocolate');
    expect(within(cartLines[1]).getByText('Large')).toBeInTheDocument();
    expect(within(cartLines[1]).getAllByText('₹149').length).toBeGreaterThanOrEqual(1);

    expect(cartLines[2]).toHaveAttribute('aria-label', '1x Hazelnut Hot Chocolate');
    expect(within(cartLines[2]).getByText('Small')).toBeInTheDocument();
    expect(within(cartLines[2]).getAllByText('₹79').length).toBeGreaterThanOrEqual(1);

    expect(cartLines[3]).toHaveAttribute('aria-label', '1x Hazelnut Hot Chocolate');
    expect(within(cartLines[3]).getByText('Large')).toBeInTheDocument();
    expect(within(cartLines[3]).getAllByText('₹149').length).toBeGreaterThanOrEqual(1);

    // Subtotal = 79 + 149 + 79 + 149 = ₹456 (45600 paise); 5% GST = ₹22.80 (CGST ₹11.40 + SGST ₹11.40); Total = ₹478.80 (47880 paise)
    expect(within(cart).getByText('₹456')).toBeInTheDocument();
    expect(within(cart).getByText('CGST (2.5%)')).toBeInTheDocument();
    expect(within(cart).getByText('SGST (2.5%)')).toBeInTheDocument();
    expect(within(cart).getAllByText('₹11.40').length).toBeGreaterThanOrEqual(2);
    expect(within(cart).getByText('₹478.80')).toBeInTheDocument();

    // Open Payment Preview and verify all 4 product+variant rows and exact variant-based totals
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
    const payDialog = screen.getByRole('dialog');
    expect(within(payDialog).getByText(/Classic Thick Hot Chocolate · Small/i)).toBeInTheDocument();
    expect(within(payDialog).getByText(/Classic Thick Hot Chocolate · Large/i)).toBeInTheDocument();
    expect(within(payDialog).getByText(/Hazelnut Hot Chocolate · Small/i)).toBeInTheDocument();
    expect(within(payDialog).getByText(/Hazelnut Hot Chocolate · Large/i)).toBeInTheDocument();
    expect(within(payDialog).getByText('₹456')).toBeInTheDocument();
    expect(within(payDialog).getByText('CGST (2.5%)')).toBeInTheDocument();
    expect(within(payDialog).getByText('SGST (2.5%)')).toBeInTheDocument();
    expect(within(payDialog).getAllByText('₹11.40').length).toBeGreaterThanOrEqual(2);
    expect(within(payDialog).getByText('₹478.80')).toBeInTheDocument();

    const cashInput = within(payDialog).getByLabelText(/Tendered Cash Amount/i) as HTMLInputElement;
    expect(cashInput.value).toBe('478.80');

    // Confirm checkout and verify exact product IDs & actual Supabase variant IDs are sent
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(1);
    const submittedOrder: PosOrder = mockPushOrderToDatabase.mock.calls[0][0];
    expect(submittedOrder.items).toEqual([
      expect.objectContaining({
        productId: 'hot-choc-classic',
        productName: 'Classic Thick Hot Chocolate',
        variantId: 'sb-var-classic-small-01',
        variantLabel: 'Small',
        unitPricePaise: 7900,
        quantity: 1,
        lineTotalPaise: 7900,
      }),
      expect.objectContaining({
        productId: 'hot-choc-classic',
        productName: 'Classic Thick Hot Chocolate',
        variantId: 'sb-var-classic-large-02',
        variantLabel: 'Large',
        unitPricePaise: 14900,
        quantity: 1,
        lineTotalPaise: 14900,
      }),
      expect.objectContaining({
        productId: 'hot-choc-hazelnut',
        productName: 'Hazelnut Hot Chocolate',
        variantId: 'sb-var-hazelnut-small-03',
        variantLabel: 'Small',
        unitPricePaise: 7900,
        quantity: 1,
        lineTotalPaise: 7900,
      }),
      expect.objectContaining({
        productId: 'hot-choc-hazelnut',
        productName: 'Hazelnut Hot Chocolate',
        variantId: 'sb-var-hazelnut-large-04',
        variantLabel: 'Large',
        unitPricePaise: 14900,
        quantity: 1,
        lineTotalPaise: 14900,
      }),
    ]);
    expect(submittedOrder.subtotalPaise).toBe(45600);
    expect(submittedOrder.taxPreviewPaise).toBe(2280);
    expect(submittedOrder.cgstPaise).toBe(1140);
    expect(submittedOrder.sgstPaise).toBe(1140);
    expect(submittedOrder.totalPaise).toBe(47880);

    // Order History persists and displays both products and their selected variants
    const savedHistory = loadOrderHistory();
    expect(savedHistory).toHaveLength(1);
    expect(savedHistory[0].items.map((i) => `${i.productName} (${i.variantLabel})`)).toEqual([
      'Classic Thick Hot Chocolate (Small)',
      'Classic Thick Hot Chocolate (Large)',
      'Hazelnut Hot Chocolate (Small)',
      'Hazelnut Hot Chocolate (Large)',
    ]);

    fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
    const historyDialog = await screen.findByRole('dialog', { name: /Order History/i });
    await waitFor(() => {
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenCalled();
      expect(
        within(historyDialog).getByText(
          /1x Classic Thick Hot Chocolate \(Small\), 1x Classic Thick Hot Chocolate \(Large\), 1x Hazelnut Hot Chocolate \(Small\), 1x Hazelnut Hot Chocolate \(Large\)/i
        )
      ).toBeInTheDocument();
    });

    // Open receipt detail and verify all four product + variant badges remain preserved
    fireEvent.click(within(historyDialog).getByRole('button', { name: /View receipt for order T1-001/i }));
    expect(within(historyDialog).getAllByText('Classic Thick Hot Chocolate')).toHaveLength(2);
    expect(within(historyDialog).getAllByText('Hazelnut Hot Chocolate')).toHaveLength(2);
    expect(within(historyDialog).getAllByText('Small')).toHaveLength(2);
    expect(within(historyDialog).getAllByText('Large')).toHaveLength(2);
  });

  it('2. Merges repeated selections of the same product+variant while keeping Classic Small and Hazelnut Small separate', async () => {
    mockGetStaffMenuCatalogAction.mockResolvedValue(makeOptionBHotChocolateCatalogResponse());

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Hot Chocolate/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Hot Chocolate/i }));
    const classicCard = screen.getByRole('article', { name: /^Classic Thick Hot Chocolate$/i });
    const hazelnutCard = screen.getByRole('article', { name: /^Hazelnut Hot Chocolate$/i });

    // Add Classic Small twice
    fireEvent.click(classicCard);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Small/i }));
    fireEvent.click(classicCard);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Small/i }));

    // Add Hazelnut Small once
    fireEvent.click(hazelnutCard);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Small/i }));

    const cart = screen.getByLabelText('Order Cart');
    const cartLines = within(cart).getAllByRole('listitem');
    expect(cartLines).toHaveLength(2);
    expect(cartLines[0]).toHaveAttribute('aria-label', '2x Classic Thick Hot Chocolate');
    expect(within(cartLines[0]).getByText('₹158')).toBeInTheDocument();
    expect(cartLines[1]).toHaveAttribute('aria-label', '1x Hazelnut Hot Chocolate');
    expect(within(cartLines[1]).getAllByText('₹79').length).toBeGreaterThanOrEqual(1);

    // Subtotal = 158 + 79 = ₹237 (23700 paise); 5% GST = ₹11.85 (CGST ₹5.93 + SGST ₹5.92); Total = ₹248.85 (24885 paise)
    expect(within(cart).getByText('₹237')).toBeInTheDocument();
    expect(within(cart).getByText('₹5.93')).toBeInTheDocument();
    expect(within(cart).getByText('₹5.92')).toBeInTheDocument();
    expect(within(cart).getByText('₹248.85')).toBeInTheDocument();
  });

  it('3. Contains zero hardcoded ₹79 / ₹149 assumptions in ProductCard, ProductVariantDialog, HotChocolateDialog, cart, and payment preview', async () => {
    mockGetStaffMenuCatalogAction.mockResolvedValue(
      makeOptionBHotChocolateCatalogResponse({
        classicVariants: [
          { id: 'hot-choc-classic-small', label: 'Small', price_paise: 9500 },
          { id: 'hot-choc-classic-large', label: 'Large', price_paise: 16500 },
        ],
        hazelnutVariants: [
          { id: 'hot-choc-hazelnut-small', label: 'Small', price_paise: 10500 },
          { id: 'hot-choc-hazelnut-large', label: 'Large', price_paise: 18500 },
        ],
      })
    );

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Hot Chocolate/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Hot Chocolate/i }));

    const classicCard = screen.getByRole('article', { name: /^Classic Thick Hot Chocolate$/i });
    expect(within(classicCard).getByText('₹95 / ₹165')).toBeInTheDocument();
    expect(within(classicCard).queryByText(/₹79|₹149/)).not.toBeInTheDocument();

    const hazelnutCard = screen.getByRole('article', { name: /^Hazelnut Hot Chocolate$/i });
    expect(within(hazelnutCard).getByText('₹105 / ₹185')).toBeInTheDocument();
    expect(within(hazelnutCard).queryByText(/₹79|₹149/)).not.toBeInTheDocument();

    fireEvent.click(hazelnutCard);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: /Small/i })).toHaveTextContent('₹105');
    expect(within(dialog).getByRole('button', { name: /Large/i })).toHaveTextContent('₹185');
    expect(within(dialog).queryByText(/₹79|₹149/)).not.toBeInTheDocument();

    // Select Hazelnut Large (₹185): 5% GST = ₹9.25 (CGST ₹4.63 + SGST ₹4.62), Total = ₹194.25
    fireEvent.click(within(dialog).getByRole('button', { name: /Large/i }));
    const cart = screen.getByLabelText('Order Cart');
    expect(within(cart).getAllByText('₹185').length).toBeGreaterThanOrEqual(1);
    expect(within(cart).getByText('₹4.63')).toBeInTheDocument();
    expect(within(cart).getByText('₹4.62')).toBeInTheDocument();
    expect(within(cart).getByText('₹194.25')).toBeInTheDocument();
    expect(within(cart).queryByText(/₹79|₹149/)).not.toBeInTheDocument();
  });

  it('4. HotChocolateDialog and ProductCard do NOT fall back to hardcoded ₹79 / ₹149 when a hot_chocolate item has no variants', () => {
    const variantlessHotChoc: MenuItem = {
      id: 'hot-choc-hazelnut',
      name: 'Hazelnut Hot Chocolate',
      categoryId: 'hot_chocolate',
      basePricePaise: 17900,
      interactionType: 'hot_chocolate_options',
      variants: [],
    };

    const { unmount } = render(
      <ProductCard item={variantlessHotChoc} onSelect={vi.fn()} activeCategoryId="hot_chocolate" />
    );
    expect(screen.getByText('₹179')).toBeInTheDocument();
    expect(screen.queryByText(/₹79|₹149/)).not.toBeInTheDocument();
    unmount();

    const { unmount: unmountDialog } = render(
      <HotChocolateDialog
        isOpen={true}
        item={variantlessHotChoc}
        onClose={vi.fn()}
        onSelectOption={vi.fn()}
      />
    );
    expect(
      screen.getByText(/No valid variants are currently available for this product/i)
    ).toBeInTheDocument();
    expect(screen.queryByText(/₹79|₹149|Option 1|Option 2/)).not.toBeInTheDocument();
    unmountDialog();

    render(
      <ProductVariantDialog
        isOpen={true}
        item={variantlessHotChoc}
        activeCategoryId="hot_chocolate"
        onClose={vi.fn()}
        onSelectVariant={vi.fn()}
      />
    );
    expect(screen.queryByText(/₹79|₹149|Awaiting owner confirmation/)).not.toBeInTheDocument();
  });

  it('5. Preserves exact integer-paise 5% GST and CGST/SGST split for Small (₹79), Large (₹149), and multi-product orders', () => {
    // Classic/Hazelnut Small: ₹79 (7900 paise) -> 5% GST = 395 paise (CGST 198 + SGST 197) -> Total 8295 paise (₹82.95)
    const smallTax = calculateTaxPreviewPaise(7900);
    const smallSplit = calculateTaxSplitPaise(smallTax);
    expect(smallTax).toBe(395);
    expect(smallSplit).toEqual({ cgstPaise: 198, sgstPaise: 197 });
    expect(smallSplit.cgstPaise + smallSplit.sgstPaise).toBe(smallTax);
    expect(calculateFinalPayablePaise(7900, 0, smallTax)).toBe(8295);

    // Classic/Hazelnut Large: ₹149 (14900 paise) -> 5% GST = 745 paise (CGST 373 + SGST 372) -> Total 15645 paise (₹156.45)
    const largeTax = calculateTaxPreviewPaise(14900);
    const largeSplit = calculateTaxSplitPaise(largeTax);
    expect(largeTax).toBe(745);
    expect(largeSplit).toEqual({ cgstPaise: 373, sgstPaise: 372 });
    expect(largeSplit.cgstPaise + largeSplit.sgstPaise).toBe(largeTax);
    expect(calculateFinalPayablePaise(14900, 0, largeTax)).toBe(15645);

    // Classic Small + Hazelnut Large (₹228 = 22800 paise) with 10% discount -> discount 2280, discounted 20520, 5% GST 1026, total 21546
    const discountPaise = calculateDiscountPaise(22800, { type: 'percent_10', percent: 10 });
    expect(discountPaise).toBe(2280);
    const discountedTax = calculateTaxPreviewPaise(22800 - discountPaise);
    expect(discountedTax).toBe(1026);
    const discountedSplit = calculateTaxSplitPaise(discountedTax);
    expect(discountedSplit).toEqual({ cgstPaise: 513, sgstPaise: 513 });
    expect(calculateFinalPayablePaise(22800, discountPaise, discountedTax)).toBe(21546);
  });

  it('6. Rejects cross-product Hot Chocolate variant combinations during catalog reconciliation', () => {
    const dbCatalog = makeOptionBHotChocolateCatalogResponse().data.items.map(
      transformDbItemToMenuItem
    );

    // Classic Thick Hot Chocolate paired with Hazelnut's Small variant ID MUST be rejected
    const classicWithHazelnutVariant = reconcileCartItemsWithCatalog(
      [
        {
          lineId: 'hot-choc-classic::var=hot-choc-hazelnut-small::addon=none',
          productId: 'hot-choc-classic',
          productName: 'Classic Thick Hot Chocolate',
          variantId: 'hot-choc-hazelnut-small',
          variantLabel: 'Small',
          unitPricePaise: 7900,
          quantity: 1,
          lineTotalPaise: 7900,
        },
      ],
      dbCatalog
    );
    expect(classicWithHazelnutVariant.reconciledItems).toHaveLength(0);
    expect(classicWithHazelnutVariant.unresolvedItems).toHaveLength(1);

    // Hazelnut Hot Chocolate paired with Classic's Large variant ID MUST be rejected
    const hazelnutWithClassicVariant = reconcileCartItemsWithCatalog(
      [
        {
          lineId: 'hot-choc-hazelnut::var=hot-choc-classic-large::addon=none',
          productId: 'hot-choc-hazelnut',
          productName: 'Hazelnut Hot Chocolate',
          variantId: 'hot-choc-classic-large',
          variantLabel: 'Large',
          unitPricePaise: 14900,
          quantity: 1,
          lineTotalPaise: 14900,
        },
      ],
      dbCatalog
    );
    expect(hazelnutWithClassicVariant.reconciledItems).toHaveLength(0);
    expect(hazelnutWithClassicVariant.unresolvedItems).toHaveLength(1);

    // Missing variant on either Hot Chocolate product MUST be rejected
    const missingVariant = reconcileCartItemsWithCatalog(
      [
        {
          lineId: 'hot-choc-classic::var=default::addon=none',
          productId: 'hot-choc-classic',
          productName: 'Classic Thick Hot Chocolate',
          unitPricePaise: 7900,
          quantity: 1,
          lineTotalPaise: 7900,
        },
      ],
      dbCatalog
    );
    expect(missingVariant.reconciledItems).toHaveLength(0);
    expect(missingVariant.unresolvedItems).toHaveLength(1);
  });

  it('7. Offline cached catalog preserves both Hot Chocolate products and their actual Supabase Small (₹79) and Large (₹149) variants', async () => {
    const cachedCategories = [
      { id: 'frequent' as const, label: 'Frequent', iconName: 'Flame', description: '' },
      { id: 'hot_chocolate' as const, label: 'Hot Chocolate', iconName: 'Coffee', description: '' },
    ];
    const cachedItems: MenuItem[] = [
      {
        id: 'hot-choc-classic',
        name: 'Classic Thick Hot Chocolate',
        categoryId: 'hot_chocolate',
        basePricePaise: 7900,
        interactionType: 'hot_chocolate_options',
        isAvailable: true,
        isArchived: false,
        variants: [
          { id: 'cached-sb-classic-small', label: 'Small', pricePaise: 7900 },
          { id: 'cached-sb-classic-large', label: 'Large', pricePaise: 14900 },
        ],
      },
      {
        id: 'hot-choc-hazelnut',
        name: 'Hazelnut Hot Chocolate',
        categoryId: 'hot_chocolate',
        basePricePaise: 7900,
        interactionType: 'hot_chocolate_options',
        isPremium: true,
        isAvailable: true,
        isArchived: false,
        variants: [
          { id: 'cached-sb-hazelnut-small', label: 'Small', pricePaise: 7900 },
          { id: 'cached-sb-hazelnut-large', label: 'Large', pricePaise: 14900 },
        ],
      },
    ];

    saveCachedCatalog(cachedCategories, cachedItems);
    expect(localStorage.getItem(CACHED_MENU_CATALOG_KEY)).toBeTruthy();

    const loaded = loadCachedCatalog();
    expect(loaded?.items).toHaveLength(2);
    expect(loaded?.items.find((i) => i.id === 'hot-choc-classic')?.variants).toEqual([
      { id: 'cached-sb-classic-small', label: 'Small', pricePaise: 7900 },
      { id: 'cached-sb-classic-large', label: 'Large', pricePaise: 14900 },
    ]);
    expect(loaded?.items.find((i) => i.id === 'hot-choc-hazelnut')?.variants).toEqual([
      { id: 'cached-sb-hazelnut-small', label: 'Small', pricePaise: 7900 },
      { id: 'cached-sb-hazelnut-large', label: 'Large', pricePaise: 14900 },
    ]);

    // Simulate offline network failure for Supabase catalog fetch
    mockGetStaffMenuCatalogAction.mockResolvedValue({
      success: false,
      error: 'Failed to fetch (offline)',
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Hot Chocolate/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Hot Chocolate/i }));

    // Both cached products render and open variant dialogs with cached Supabase variant IDs
    const classicCard = screen.getByRole('article', { name: /^Classic Thick Hot Chocolate$/i });
    const hazelnutCard = screen.getByRole('article', { name: /^Hazelnut Hot Chocolate$/i });
    expect(within(classicCard).getByText('₹79 / ₹149')).toBeInTheDocument();
    expect(within(hazelnutCard).getByText('₹79 / ₹149')).toBeInTheDocument();

    fireEvent.click(classicCard);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Small/i }));

    fireEvent.click(hazelnutCard);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Large/i }));

    // Verify persisted draft preserves actual cached Supabase variant IDs for both distinct products
    await waitFor(() => {
      const rawDraft = localStorage.getItem('active_pos_tickets_v1');
      expect(rawDraft).toBeTruthy();
      const parsed = JSON.parse(rawDraft!);
      expect(parsed.tickets[0].items).toEqual([
        expect.objectContaining({
          productId: 'hot-choc-classic',
          productName: 'Classic Thick Hot Chocolate',
          variantId: 'cached-sb-classic-small',
          variantLabel: 'Small',
          unitPricePaise: 7900,
        }),
        expect.objectContaining({
          productId: 'hot-choc-hazelnut',
          productName: 'Hazelnut Hot Chocolate',
          variantId: 'cached-sb-hazelnut-large',
          variantLabel: 'Large',
          unitPricePaise: 14900,
        }),
      ]);
    });
  });

  it('8. Offline fallback mock catalog (empty cache + offline) also preserves both Hot Chocolate products and Small/Large variants', async () => {
    mockGetStaffMenuCatalogAction.mockResolvedValue({
      success: false,
      error: 'Network offline',
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Hot Chocolate/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Hot Chocolate/i }));

    const classicCard = screen.getByRole('article', { name: /^Classic Thick Hot Chocolate$/i });
    const hazelnutCard = screen.getByRole('article', { name: /^Hazelnut Hot Chocolate$/i });
    expect(within(classicCard).getByText('Small / Large')).toBeInTheDocument();
    expect(within(classicCard).getByText('₹79 / ₹149')).toBeInTheDocument();
    expect(within(hazelnutCard).getByText('Small / Large')).toBeInTheDocument();
    expect(within(hazelnutCard).getByText('₹79 / ₹149')).toBeInTheDocument();
  });
});
