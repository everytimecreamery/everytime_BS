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
            order: vi.fn().mockResolvedValue({ data: null, error: { message: 'mocked offline' } }),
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
    fetchOrdersFromDatabaseWithStatus: (...args: any[]) =>
      mockFetchOrdersFromDatabaseWithStatus(...args),
  };
});

import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import {
  clearOrderHistory,
  loadOrderHistory,
} from '@/lib/pos/orderHistory';
import {
  resetSessionTokenCounter,
  createNewPosOrder,
  addItemToOrder,
  type PosOrder,
} from '@/lib/pos/order';
import {
  analyzeCartCatalogReconciliation,
  formatCheckoutError,
} from '@/lib/pos/checkout';
import { classifySyncError } from '@/lib/supabase/orders';
import type { MenuItem } from '@/lib/mock/menu';

const STORE_ID = '00000000-0000-0000-0000-000000000001';
const TERMINAL_ID = '00000000-0000-0000-0000-000000000002';
const SESSION_ID = '55555555-5555-5555-5555-555555555551';
const STAFF_ID = '44444444-4444-4444-4444-444444444441';

const activeBillingSnapshot = {
  server_now: '2026-11-30T12:00:00.000Z',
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
    started_at: '2026-11-30T10:00:00.000Z',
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

const stoppedBillingSnapshot = {
  ...activeBillingSnapshot,
  active: false,
  active_session: null,
  previous_session: {
    ...activeBillingSnapshot.active_session,
    status: 'STOPPED' as const,
    stopped_at: '2026-11-30T12:05:00.000Z',
    stopped_by: '22222222-2222-2222-2222-222222222222',
    stopped_by_name: 'Owner',
    stop_reason: 'Shift closed',
  },
};

function makeCatalogResponse(overrides?: {
  hotChocPricePaise?: number;
  hotChocAvailable?: boolean;
  waferConeAvailable?: boolean;
}) {
  return {
    success: true,
    data: {
      categories: [
        { id: 'frequent', label: 'Frequent', icon_name: 'Flame', sort_order: 0, is_archived: false },
        { id: 'sundaes', label: 'Sundaes', icon_name: 'Cherry', sort_order: 1, is_archived: false },
        { id: 'extra', label: 'Extra', icon_name: 'Plus', sort_order: 2, is_archived: false },
      ],
      items: [
        {
          id: 'sundae-hot-choc-fudge',
          name: 'Hot Chocolate Fudge',
          category_id: 'sundaes',
          base_price_paise: overrides?.hotChocPricePaise ?? 14900,
          interaction_type: 'direct',
          is_frequent: true,
          is_available: overrides?.hotChocAvailable ?? true,
          is_archived: false,
          menu_variants: [],
        },
        {
          id: 'extra-wafer-cone',
          name: 'Wafer Cone',
          category_id: 'extra',
          base_price_paise: 1500,
          interaction_type: 'direct',
          is_frequent: true,
          is_available: overrides?.waferConeAvailable ?? true,
          is_archived: false,
          menu_variants: [],
        },
      ],
    },
  };
}

describe('POS Implementation 2 — Server-Confirmed Checkout Regression Suite', () => {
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
    mockGetStaffMenuCatalogAction.mockResolvedValue(makeCatalogResponse());
  });

  afterEach(() => {
    clearOrderHistory();
    localStorage.clear();
  });

  it('1. Successful server-confirmed checkout clears cart ONLY after server confirms and records SYNCED order', async () => {
    let resolveCheckout!: (value: any) => void;
    mockPushOrderToDatabase.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCheckout = resolve;
        })
    );

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();

    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
    const payDialog = screen.getByRole('dialog');
    const confirmBtn = within(payDialog).getByRole('button', { name: /Confirm Payment Received/i });
    fireEvent.click(confirmBtn);

    // While server confirmation is still pending:
    // - Loading indicator is visible and Confirm button is disabled
    // - Payment dialog MUST remain open
    // - Cart MUST NOT be cleared yet
    // - Order History MUST NOT prematurely mark it completed
    await waitFor(() => {
      expect(within(payDialog).getByText(/Confirming Payment/i)).toBeInTheDocument();
      expect(within(payDialog).getByRole('button', { name: /Confirming Payment/i })).toBeDisabled();
    });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    expect(loadOrderHistory()).toHaveLength(0);

    // Now resolve the server checkout confirmation
    const submittedOrder: PosOrder = mockPushOrderToDatabase.mock.calls[0][0];
    resolveCheckout({
      success: true,
      orderId: submittedOrder.id,
      data: {
        order_id: submittedOrder.id,
        token_terminal: 'T1',
        token_seq: 1,
        business_date: '2026-11-30',
        subtotal_paise: 14900,
        discount_paise: 0,
        tax_paise: 745,
        cgst_paise: 373,
        sgst_paise: 372,
        total_paise: 15645,
        idempotent: false,
      },
    });

    // Only AFTER server confirms: dialog closes, cart resets to fresh empty ticket, history stores SYNCED
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(within(cart).getByText('Your cart is empty')).toBeInTheDocument();
    });

    const history = loadOrderHistory();
    expect(history).toHaveLength(1);
    expect(history[0].id).toBe(submittedOrder.id);
    expect(history[0].syncStatus).toBe('SYNCED');
    expect(history[0].token).toBe('T1-001');
    expect(history[0].totalPaise).toBe(15645);
  });

  it('2. Server validation rejection preserves cart, keeps payment dialog open with clear message, and allows correction', async () => {
    mockPushOrderToDatabase.mockResolvedValueOnce({
      success: false,
      error: 'Validation error: Discount policy rejected for this item.',
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    const payDialog = screen.getByRole('dialog');
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      expect(within(payDialog).getByRole('alert', { name: /Checkout Error/i })).toHaveTextContent(
        /Discount policy rejected/i
      );
    });

    // Dialog stays open, cart is strictly preserved, nothing added to completed history, no offline queue offered
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    expect(loadOrderHistory()).toHaveLength(0);
    expect(within(payDialog).queryByRole('button', { name: /Queue Offline/i })).not.toBeInTheDocument();

    // Cashier can cancel back to cart and edit items
    fireEvent.click(within(payDialog).getByRole('button', { name: /^Cancel$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();

    const increaseBtn = within(cart).getByRole('button', {
      name: /Increase quantity of Hot Chocolate Fudge/i,
    });
    fireEvent.click(increaseBtn);
    expect(within(cart).getByRole('listitem', { name: /2x Hot Chocolate Fudge/i })).toBeInTheDocument();
  });

  it('3. Price change before payment stops checkout, shows exact difference, and never silently charges new amount', async () => {
    // Initial catalog has Hot Chocolate Fudge at ₹149
    mockGetStaffMenuCatalogAction.mockResolvedValueOnce(makeCatalogResponse({ hotChocPricePaise: 14900 }));

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    expect(within(cart).getByText('₹156.45')).toBeInTheDocument();

    // Before payment confirmation, owner increases price from ₹149 -> ₹169
    mockGetStaffMenuCatalogAction.mockResolvedValue(makeCatalogResponse({ hotChocPricePaise: 16900 }));

    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
    const payDialog = screen.getByRole('dialog');

    // Checkout pauses and shows exact price difference (₹149 -> ₹169 and ₹156.45 -> ₹177.45)
    await waitFor(() => {
      const diffAlert = within(payDialog).getByRole('alert', {
        name: /Catalog Price or Availability Change/i,
      });
      expect(diffAlert).toHaveTextContent(/Menu Price Changed/i);
      expect(diffAlert).toHaveTextContent(/₹149/);
      expect(diffAlert).toHaveTextContent(/₹169/);
      expect(diffAlert).toHaveTextContent(/₹156\.45/);
      expect(diffAlert).toHaveTextContent(/₹177\.45/);
    });

    // Server checkout must NOT have been called and Confirm button is disabled until cashier accepts
    expect(mockPushOrderToDatabase).not.toHaveBeenCalled();
    expect(
      within(payDialog).getByRole('button', { name: /Confirm Payment Received/i })
    ).toBeDisabled();

    // Cashier explicitly clicks "Accept Updated Prices (₹177.45)"
    fireEvent.click(within(payDialog).getByRole('button', { name: /Accept Updated Prices/i }));

    await waitFor(() => {
      expect(
        within(payDialog).queryByRole('alert', { name: /Catalog Price or Availability Change/i })
      ).not.toBeInTheDocument();
    });

    // Payable total and Exact cash input now reflect ₹177.45
    const cashInput = within(payDialog).getByLabelText(/Tendered Cash Amount/i) as HTMLInputElement;
    expect(cashInput.value).toBe('177.45');

    // Now cashier confirms payment at the updated ₹177.45 total
    mockPushOrderToDatabase.mockImplementationOnce(async (order: PosOrder) => ({
      success: true,
      orderId: order.id,
      data: {
        order_id: order.id,
        token_terminal: 'T1',
        token_seq: 2,
        subtotal_paise: 16900,
        discount_paise: 0,
        tax_paise: 845,
        cgst_paise: 423,
        sgst_paise: 422,
        total_paise: 17745,
      },
    }));

    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(1);
    expect(mockPushOrderToDatabase.mock.calls[0][0].totalPaise).toBe(17745);
  });

  it('4. Sold-out product before payment stops checkout, preserves cart, and lets cashier remove unavailable item', async () => {
    mockGetStaffMenuCatalogAction.mockResolvedValueOnce(
      makeCatalogResponse({ waferConeAvailable: true })
    );

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Wafer Cone/i })).toBeInTheDocument();
    });

    // Add both Hot Chocolate Fudge and Wafer Cone
    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    fireEvent.click(screen.getByRole('article', { name: /Wafer Cone/i }));

    const cart = screen.getByLabelText('Order Cart');
    expect(within(cart).getByText('Wafer Cone')).toBeInTheDocument();

    // Owner marks Wafer Cone sold out before payment
    mockGetStaffMenuCatalogAction.mockResolvedValue(
      makeCatalogResponse({ waferConeAvailable: false })
    );

    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
    const payDialog = screen.getByRole('dialog');

    await waitFor(() => {
      const diffAlert = within(payDialog).getByRole('alert', {
        name: /Catalog Price or Availability Change/i,
      });
      expect(diffAlert).toHaveTextContent(/Unavailable Item Detected/i);
      expect(diffAlert).toHaveTextContent(/Wafer Cone/i);
    });

    expect(mockPushOrderToDatabase).not.toHaveBeenCalled();
    expect(
      within(payDialog).getByRole('button', { name: /Confirm Payment Received/i })
    ).toBeDisabled();

    // Remove unavailable item -> keeps Hot Chocolate Fudge intact in cart and allows checkout
    fireEvent.click(within(payDialog).getByRole('button', { name: /Remove Unavailable Items/i }));

    await waitFor(() => {
      expect(within(cart).queryByText('Wafer Cone')).not.toBeInTheDocument();
      expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
      expect(
        within(payDialog).getByRole('button', { name: /Confirm Payment Received/i })
      ).toBeEnabled();
    });
  });

  it('5. Billing session stopped during checkout preserves cart, keeps error visible in dialog, and updates billing bar', async () => {
    mockPushOrderToDatabase.mockResolvedValueOnce({
      success: false,
      error: `Billing session inactive: Billing is currently STOPPED for terminal ${TERMINAL_ID}.`,
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    // Next billing status refresh returns STOPPED
    mockGetCurrentBillingSessionAction.mockResolvedValue({
      success: true,
      data: stoppedBillingSnapshot,
    });

    const payDialog = screen.getByRole('dialog');
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      expect(within(payDialog).getByRole('alert', { name: /Checkout Error/i })).toHaveTextContent(
        /Billing Session Stopped/i
      );
      expect(screen.getByText('BILLING OFF')).toBeInTheDocument();
    });

    // Cart is strictly preserved, dialog stays open showing the error, and Confirm is disabled
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    expect(loadOrderHistory()).toHaveLength(0);
    expect(
      within(payDialog).getByRole('button', { name: /Confirm Payment Received/i })
    ).toBeDisabled();
  });

  it('6. Rapid double-click on Confirm Payment Received submits strictly once', async () => {
    let resolveCheckout!: (value: any) => void;
    mockPushOrderToDatabase.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCheckout = resolve;
        })
    );

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    const payDialog = screen.getByRole('dialog');
    const confirmBtn = within(payDialog).getByRole('button', { name: /Confirm Payment Received/i });

    // Fire 3 rapid synchronous clicks before React even re-renders
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(1);
    });

    const submittedOrder: PosOrder = mockPushOrderToDatabase.mock.calls[0][0];
    resolveCheckout({
      success: true,
      orderId: submittedOrder.id,
      data: {
        order_id: submittedOrder.id,
        token_terminal: 'T1',
        token_seq: 5,
        subtotal_paise: 14900,
        discount_paise: 0,
        tax_paise: 745,
        cgst_paise: 373,
        sgst_paise: 372,
        total_paise: 15645,
      },
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(1);
    expect(loadOrderHistory()).toHaveLength(1);
  });

  it('7. Genuine network failure preserves cart, distinguishes from validation error, and succeeds on Retry Confirmation with same order.id', async () => {
    mockPushOrderToDatabase
      .mockResolvedValueOnce({
        success: false,
        error: 'Failed to fetch: network disconnected',
      })
      .mockImplementationOnce(async (order: PosOrder) => ({
        success: true,
        orderId: order.id,
        data: {
          order_id: order.id,
          token_terminal: 'T1',
          token_seq: 8,
          subtotal_paise: order.subtotalPaise,
          discount_paise: order.discountPaise,
          tax_paise: order.taxPreviewPaise,
          cgst_paise: 373,
          sgst_paise: 372,
          total_paise: order.totalPaise,
          idempotent: false,
        },
      }));

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    const payDialog = screen.getByRole('dialog');
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    // Network failure: cart preserved, dialog open, offers both Retry Confirmation and Queue Offline
    await waitFor(() => {
      expect(within(payDialog).getByRole('alert', { name: /Checkout Error/i })).toHaveTextContent(
        /Connection Interrupted/i
      );
      expect(within(payDialog).getByRole('button', { name: /Retry Confirmation/i })).toBeInTheDocument();
      expect(
        within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i })
      ).toBeInTheDocument();
    });
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    expect(loadOrderHistory()).toHaveLength(0);

    // Click Retry Confirmation -> succeeds with identical order.id
    fireEvent.click(within(payDialog).getByRole('button', { name: /Retry Confirmation/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(within(cart).getByText('Your cart is empty')).toBeInTheDocument();
    });

    expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(2);
    expect(mockPushOrderToDatabase.mock.calls[0][0].id).toBe(
      mockPushOrderToDatabase.mock.calls[1][0].id
    );
    const history = loadOrderHistory();
    expect(history).toHaveLength(1);
    expect(history[0].syncStatus).toBe('SYNCED');
    expect(history[0].token).toBe('T1-008');
  });

  it('8. Lost response after server commit followed by idempotent retry reuses order.id & completedAt without duplicates', async () => {
    mockPushOrderToDatabase
      .mockRejectedValueOnce(new Error('Request timeout after server commit'))
      .mockImplementationOnce(async (order: PosOrder) => ({
        success: true,
        orderId: order.id,
        data: {
          order_id: order.id,
          token_terminal: 'T1',
          token_seq: 12,
          subtotal_paise: order.subtotalPaise,
          discount_paise: order.discountPaise,
          tax_paise: order.taxPreviewPaise,
          cgst_paise: 373,
          sgst_paise: 372,
          total_paise: order.totalPaise,
          idempotent: true,
        },
      }));

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    const payDialog = screen.getByRole('dialog');
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      expect(within(payDialog).getByText(/Connection Interrupted/i)).toBeInTheDocument();
    });
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    expect(loadOrderHistory()).toHaveLength(0);

    fireEvent.click(within(payDialog).getByRole('button', { name: /Retry Confirmation/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(within(cart).getByText('Your cart is empty')).toBeInTheDocument();
    });

    expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(2);
    const firstAttempt: PosOrder = mockPushOrderToDatabase.mock.calls[0][0];
    const secondAttempt: PosOrder = mockPushOrderToDatabase.mock.calls[1][0];
    expect(secondAttempt.id).toBe(firstAttempt.id);
    expect(secondAttempt.completedAt).toBe(firstAttempt.completedAt);

    const history = loadOrderHistory();
    expect(history).toHaveLength(1);
    expect(history[0].id).toBe(firstAttempt.id);
    expect(history[0].syncStatus).toBe('SYNCED');
    expect(history[0].token).toBe('T1-012');
  });

  it('9. Multiple active tickets remain independent and discount/payment state never leaks to next order', async () => {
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
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    const cart = screen.getByLabelText('Order Cart');

    // Ticket #001: Hot Chocolate Fudge + 10% discount
    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    fireEvent.click(within(cart).getByRole('button', { name: /Discount/i }));
    const discountDialog = screen.getByRole('dialog');
    fireEvent.click(within(discountDialog).getByRole('button', { name: /10% Discount/i }));
    fireEvent.click(within(discountDialog).getByRole('button', { name: /Apply Discount/i }));
    expect(within(cart).getByText(/Discount \(10% applied\)/i)).toBeInTheDocument();

    // Ticket #002: Wafer Cone (0% discount)
    fireEvent.click(screen.getByRole('button', { name: /\+ New Order/i }));
    fireEvent.click(screen.getByRole('article', { name: /Wafer Cone/i }));
    expect(within(cart).getByText('Wafer Cone')).toBeInTheDocument();
    expect(within(cart).getByText(/Discount \(Add Discount\)/i)).toBeInTheDocument();

    // Switch back to Ticket #001 and pay with CARD
    fireEvent.click(screen.getByRole('button', { name: /Order #001/i }));
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
    const payDialog1 = screen.getByRole('dialog');
    fireEvent.click(within(payDialog1).getByRole('button', { name: /Card/i }));
    fireEvent.click(within(payDialog1).getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(within(cart).getByText('Your cart is empty')).toBeInTheDocument();
    });

    // Fresh active ticket (#003) has ZERO discount leaked from #001
    expect(within(cart).getByText(/Discount \(Add Discount\)/i)).toBeInTheDocument();

    // Ticket #002 is still preserved intact in the queue
    fireEvent.click(screen.getByRole('button', { name: /Order #002/i }));
    expect(within(cart).getByText('Wafer Cone')).toBeInTheDocument();
    expect(within(cart).getByText(/Discount \(Add Discount\)/i)).toBeInTheDocument();

    // Opening Payment Preview for Ticket #002 defaults cleanly to CASH (CARD did NOT leak from #001)
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
    const payDialog2 = screen.getByRole('dialog');
    expect(within(payDialog2).getByRole('button', { name: /Cash/i })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(within(payDialog2).getByRole('button', { name: /Card/i })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
  });

  it('10. Pure checkout helpers classify errors and compute price/availability reconciliation accurately', () => {
    // Error classification distinguishes validation, auth, and genuine network errors
    expect(
      classifySyncError('Price manipulation rejected: Client price 14900 paise does not match catalog price 16900 paise for "Hot Chocolate Fudge".')
    ).toBe('validation');
    expect(
      classifySyncError('Validation error: Menu item "Wafer Cone" is currently unavailable.')
    ).toBe('validation');
    expect(
      classifySyncError('Billing session inactive: Billing is currently STOPPED for terminal T1.')
    ).toBe('validation');
    expect(classifySyncError('Authentication required. Please sign in to continue.')).toBe(
      'auth_expired'
    );
    expect(classifySyncError('Failed to fetch: network unavailable')).toBe('network');
    expect(classifySyncError('Request timeout after server commit')).toBe('network');

    // Friendly error formatting for cashier
    const formattedPrice = formatCheckoutError(
      'Price manipulation rejected: Client price 14900 paise does not match catalog price 16900 paise for "Hot Chocolate Fudge".',
      'validation'
    );
    expect(formattedPrice.title).toBe('Menu Price Changed');
    expect(formattedPrice.message).toMatch(/₹149.*₹169/);
    expect(formattedPrice.isPriceMismatch).toBe(true);

    const formattedSoldOut = formatCheckoutError(
      'Validation error: Menu item "Wafer Cone" is currently unavailable.',
      'validation'
    );
    expect(formattedSoldOut.title).toBe('Item Sold Out / Unavailable');
    expect(formattedSoldOut.isAvailabilityIssue).toBe(true);

    const formattedBilling = formatCheckoutError(
      'Billing session inactive: Billing is currently STOPPED for terminal T1.',
      'validation'
    );
    expect(formattedBilling.title).toBe('Billing Session Stopped');
    expect(formattedBilling.isBillingStopped).toBe(true);

    // Reconciliation detects both price changes and sold-out items
    let order = createNewPosOrder('#001');
    order = addItemToOrder(order, {
      productId: 'sundae-hot-choc-fudge',
      productName: 'Hot Chocolate Fudge',
      unitPricePaise: 14900,
      quantity: 1,
    });
    order = addItemToOrder(order, {
      productId: 'extra-wafer-cone',
      productName: 'Wafer Cone',
      unitPricePaise: 1500,
      quantity: 1,
    });

    const authoritative: MenuItem[] = [
      {
        id: 'sundae-hot-choc-fudge',
        name: 'Hot Chocolate Fudge',
        categoryId: 'sundaes',
        basePricePaise: 16900,
        interactionType: 'direct',
        isAvailable: true,
        isArchived: false,
      },
      {
        id: 'extra-wafer-cone',
        name: 'Wafer Cone',
        categoryId: 'extra',
        basePricePaise: 1500,
        interactionType: 'direct',
        isAvailable: false,
        isArchived: false,
      },
    ];

    const diff = analyzeCartCatalogReconciliation(order, authoritative);
    expect(diff.hasBlockingIssues).toBe(true);
    expect(diff.hasPriceChanges).toBe(true);
    expect(diff.hasUnresolvedItems).toBe(true);
    expect(diff.priceChanges).toHaveLength(1);
    expect(diff.priceChanges[0].previousUnitPricePaise).toBe(14900);
    expect(diff.priceChanges[0].currentUnitPricePaise).toBe(16900);
    expect(diff.unresolvedItems).toHaveLength(1);
    expect(diff.unresolvedItems[0].item.productId).toBe('extra-wafer-cone');
  });

  it('11. Price change occurring right before Confirm Payment Received stops submission and never silently changes amount', async () => {
    // Catalog is ₹149 on mount AND when opening Payment Preview
    mockGetStaffMenuCatalogAction
      .mockResolvedValueOnce(makeCatalogResponse({ hotChocPricePaise: 14900 }))
      .mockResolvedValueOnce(makeCatalogResponse({ hotChocPricePaise: 14900 }));

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    const payDialog = screen.getByRole('dialog');
    // Wait for background open-preview catalog refresh to finish cleanly at ₹149
    await waitFor(() => {
      expect(mockGetStaffMenuCatalogAction).toHaveBeenCalledTimes(2);
    });

    // Now owner changes price to ₹179 right before cashier clicks Confirm Payment Received
    mockGetStaffMenuCatalogAction.mockResolvedValue(makeCatalogResponse({ hotChocPricePaise: 17900 }));

    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    // Checkout MUST stop before calling pushOrderToDatabase and display ₹149 -> ₹179 difference
    await waitFor(() => {
      const diffAlert = within(payDialog).getByRole('alert', {
        name: /Catalog Price or Availability Change/i,
      });
      expect(diffAlert).toHaveTextContent(/₹149/);
      expect(diffAlert).toHaveTextContent(/₹179/);
    });
    expect(mockPushOrderToDatabase).not.toHaveBeenCalled();
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    expect(loadOrderHistory()).toHaveLength(0);
  });

  it('12. Server-side sold-out or price mismatch rejection preserves cart and formats cashier-friendly message', async () => {
    mockPushOrderToDatabase.mockResolvedValueOnce({
      success: false,
      error:
        'Price manipulation rejected: Client price 14900 paise does not match catalog price 16900 paise for "Hot Chocolate Fudge".',
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Hot Chocolate Fudge/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));

    const payDialog = screen.getByRole('dialog');
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      const errAlert = within(payDialog).getByRole('alert', { name: /Checkout Error/i });
      expect(errAlert).toHaveTextContent(/Menu Price Changed/i);
      expect(errAlert).toHaveTextContent(/₹149/);
      expect(errAlert).toHaveTextContent(/₹169/);
    });

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    expect(loadOrderHistory()).toHaveLength(0);
  });
});
