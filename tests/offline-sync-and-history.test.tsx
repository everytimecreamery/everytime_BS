import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const mockPushOrderToDatabase = vi.fn();
const mockFetchOrdersFromDatabaseWithStatus = vi.fn();
const mockGetCurrentBillingSessionAction = vi.fn();

vi.mock('@/app/actions/billing-sessions', () => ({
  getCurrentBillingSessionAction: (...args: any[]) =>
    mockGetCurrentBillingSessionAction(...args),
  startBillingSessionAction: vi.fn(),
  stopBillingSessionAction: vi.fn(),
}));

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

vi.mock('@/lib/supabase/orders', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supabase/orders')>('@/lib/supabase/orders');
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
    fetchOrdersFromDatabaseWithStatus: (...args: any[]) => mockFetchOrdersFromDatabaseWithStatus(...args),
    fetchOrdersFromDatabase: async () => {
      const res = await mockFetchOrdersFromDatabaseWithStatus();
      return res.orders || [];
    },
  };
});

import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import {
  clearOrderHistory,
  loadOrderHistory,
  addOrderToHistory,
  mergeDatabaseAndLocalOrders,
} from '@/lib/pos/orderHistory';
import {
  resetSessionTokenCounter,
  createNewPosOrder,
  addItemToOrder,
  completeOrderPayment,
  PosOrder,
} from '@/lib/pos/order';
import {
  reconcileCartItemsWithCatalog,
  CACHED_MENU_CATALOG_KEY,
} from '@/lib/pos/menuCatalog';
import type { MenuItem } from '@/lib/mock/menu';

// Production always renders the POS with the server-verified Staff actor
// (app/staff/page.tsx -> requireStaff). Offline synchronization requires that
// verified identity, so these offline flows must exercise the same context.
const TEST_AUTHENTICATED_ACTOR = {
  authType: 'staff_pin' as const,
  actorId: '22222222-2222-2222-2222-222222222222',
  staffMemberId: '44444444-4444-4444-4444-444444444441',
  fullName: 'Rohan Sharma',
  employeeCode: 'ROHAN-01',
  role: 'staff' as const,
  storeId: '00000000-0000-0000-0000-000000000001',
};

describe('Offline POS Reconciliation, Local Order History & Cloud Sync Recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    resetSessionTokenCounter(1);
    mockFetchOrdersFromDatabaseWithStatus.mockResolvedValue({ orders: [] });
    mockGetCurrentBillingSessionAction.mockResolvedValue({
      success: true,
      data: {
        server_now: '2026-11-28T12:00:00.000Z',
        store: {
          id: '00000000-0000-0000-0000-000000000001',
          name: 'Everytime Creamery',
        },
        terminal: {
          id: '00000000-0000-0000-0000-000000000002',
          store_id: '00000000-0000-0000-0000-000000000001',
          terminal_number: '01',
          device_name: 'Counter Terminal #01',
        },
        actor: {
          id: '22222222-2222-2222-2222-222222222222',
          full_name: 'Rohan Sharma',
          role: 'staff',
          cashier_code: 'ROHAN-01',
        },
        active: true,
        active_session: {
          session_id: '55555555-5555-5555-5555-555555555551',
          store_id: '00000000-0000-0000-0000-000000000001',
          terminal_id: '00000000-0000-0000-0000-000000000002',
          staff_member_id: '44444444-4444-4444-4444-444444444441',
          staff_member_name: 'Rohan Sharma',
          cashier_code: 'ROHAN-01',
          started_at: '2026-11-28T11:00:00.000Z',
          started_by: '22222222-2222-2222-2222-222222222222',
          started_by_name: 'Rohan Sharma',
          status: 'ACTIVE',
          order_count: 0,
          sales_total_paise: 0,
        },
        previous_session: null,
        active_cashiers: [
          {
            id: '44444444-4444-4444-4444-444444444441',
            full_name: 'Rohan Sharma',
            cashier_code: 'ROHAN-01',
            store_id: '00000000-0000-0000-0000-000000000001',
            is_active: true,
          },
        ],
      },
    });
  });

  afterEach(() => {
    clearOrderHistory();
    localStorage.clear();
  });

  describe('1. Menu ID Reconciliation & Price Authority', () => {
    const authoritativeCatalog: MenuItem[] = [
      {
        id: 'sundae-hot-choc-fudge',
        name: 'Hot Chocolate Fudge',
        categoryId: 'sundaes',
        basePricePaise: 15900, // Authoritative DB price updated from 14900 -> 15900
        interactionType: 'direct',
        isAvailable: true,
        isArchived: false,
      },
      {
        id: 'tub-classic-vanilla',
        name: 'Classic Vanilla Tub',
        categoryId: 'tubs',
        basePricePaise: 17900,
        interactionType: 'gelato_sizes',
        isAvailable: true,
        isArchived: false,
        variants: [
          { id: 'tub-classic-vanilla-250', label: '250ml', pricePaise: 17900 },
          { id: 'tub-classic-vanilla-500', label: '500ml', pricePaise: 33900 },
        ],
      },
      {
        id: 'gelato-madagascar-vanilla',
        name: 'Madagascar Vanilla',
        categoryId: 'gelato',
        basePricePaise: 9900,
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
        isAvailable: false, // Sold out in DB
        isArchived: false,
      },
    ];

    it('reconciles verified legacy mock aliases to DB IDs and adopts authoritative DB prices (never trusts offline prices)', () => {
      const offlineItems = [
        {
          lineId: 'sundae-hot-chocolate-fudge::var=default::addon=none',
          productId: 'sundae-hot-chocolate-fudge',
          productName: 'Hot Chocolate Fudge',
          unitPricePaise: 14900, // Stale offline price
          quantity: 2,
          lineTotalPaise: 29800,
        },
        {
          lineId: 'gelato-classic-vanilla::var=250ml::addon=none',
          productId: 'gelato-classic-vanilla',
          productName: 'Classic Vanilla',
          variantId: '250ml',
          variantLabel: '250ml',
          unitPricePaise: 16900, // Stale offline price
          quantity: 1,
          lineTotalPaise: 16900,
        },
      ];

      const result = reconcileCartItemsWithCatalog(offlineItems, authoritativeCatalog);

      expect(result.unresolvedItems).toHaveLength(0);
      expect(result.changed).toBe(true);
      expect(result.reconciledItems).toHaveLength(2);

      // Reconciled Sundae adopts DB ID and DB price (15900)
      expect(result.reconciledItems[0].productId).toBe('sundae-hot-choc-fudge');
      expect(result.reconciledItems[0].unitPricePaise).toBe(15900);
      expect(result.reconciledItems[0].lineTotalPaise).toBe(31800);

      // Reconciled Tub adopts DB ID, variant ID, and DB price (17900)
      expect(result.reconciledItems[1].productId).toBe('tub-classic-vanilla');
      expect(result.reconciledItems[1].variantId).toBe('tub-classic-vanilla-250');
      expect(result.reconciledItems[1].unitPricePaise).toBe(17900);
    });

    it('never silently substitutes unrelated menu items and flags unavailable items as unresolved', () => {
      const offlineItems = [
        {
          lineId: 'gelato-tender-coconut::var=85ml::addon=none',
          productId: 'gelato-tender-coconut',
          productName: 'Tender Coconut',
          variantId: '85ml',
          variantLabel: '85ml',
          unitPricePaise: 16900,
          quantity: 1,
          lineTotalPaise: 16900,
        },
        {
          lineId: 'extra-wafer-cone::var=default::addon=none',
          productId: 'extra-wafer-cone',
          productName: 'Wafer Cone',
          unitPricePaise: 1500,
          quantity: 1,
          lineTotalPaise: 1500,
        },
      ];

      const result = reconcileCartItemsWithCatalog(offlineItems, authoritativeCatalog);

      expect(result.reconciledItems).toHaveLength(0);
      expect(result.unresolvedItems).toHaveLength(2);
      expect(result.unresolvedItems[0].item.productId).toBe('gelato-tender-coconut');
      expect(result.unresolvedItems[1].item.productId).toBe('extra-wafer-cone');
      expect(result.unresolvedItems[1].reason).toMatch(/unavailable/i);
    });
  });

  describe('2. Network Disconnect, Auth Expiry, Lost Response & Duplicate Prevention', () => {
    it('marks order as SYNC_FAILED on network disconnect, does not show as DB-confirmed, and recovers on retry without duplicates', async () => {
      // Seed cached catalog with DB item IDs
      localStorage.setItem(
        CACHED_MENU_CATALOG_KEY,
        JSON.stringify({
          categories: [{ id: 'sundaes', label: 'Sundaes', iconName: 'Cherry', description: '' }],
          items: [
            {
              id: 'sundae-hot-choc-fudge',
              name: 'Hot Chocolate Fudge',
              categoryId: 'sundaes',
              basePricePaise: 14900,
              interactionType: 'direct',
              isAvailable: true,
              isArchived: false,
            },
          ],
          updatedAt: Date.now(),
        })
      );

      // 1. Network disconnect during checkout
      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: false,
        error: 'Failed to fetch: network disconnected',
      });

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));

      const cart = screen.getByLabelText('Order Cart');
      fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      const payDialog = screen.getByRole('dialog');
      fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

      // On genuine network disconnect, cart stays preserved and payment dialog offers Retry or Queue Offline
      await waitFor(() => {
        expect(within(payDialog).getByText(/Connection Interrupted/i)).toBeInTheDocument();
        expect(within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i })).toBeInTheDocument();
      });
      expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
      expect(loadOrderHistory()).toHaveLength(0);

      // Cashier explicitly queues the offline order to continue serving customers
      fireEvent.click(within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i }));

      await waitFor(() => {
        const stored = loadOrderHistory();
        expect(stored).toHaveLength(1);
        expect(stored[0].syncStatus).toBe('SYNC_FAILED');
        expect(stored[0].syncErrorKind).toBe('network');
      });

      // Open Order History — unconfirmed order must NOT show "Database" confirmed badge
      fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
      const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

      expect(within(historyDialog).queryByText('Database')).not.toBeInTheDocument();
      expect(within(historyDialog).getByText(/Sync Failed/i)).toBeInTheDocument();

      // Open receipt — must NOT falsely claim ORDER CONFIRMED & PAID
      fireEvent.click(within(historyDialog).getByRole('button', { name: /View receipt for order/i }));
      expect(within(historyDialog).queryByText(/ORDER CONFIRMED & PAID/i)).not.toBeInTheDocument();
      expect(within(historyDialog).getByText(/NOT YET CONFIRMED IN DATABASE/i)).toBeInTheDocument();

      // Go back to history list and trigger Retry Sync -> succeeds with authoritative server token T1-007
      fireEvent.click(within(historyDialog).getByRole('button', { name: /Back to Order History/i }));
      const originalOrderId = loadOrderHistory()[0].id;

      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: true,
        orderId: originalOrderId,
        data: {
          order_id: originalOrderId,
          token_terminal: 'T1',
          token_seq: 7,
          subtotal_paise: 14900,
          discount_paise: 0,
          tax_paise: 745,
          cgst_paise: 373,
          sgst_paise: 372,
          total_paise: 15645,
          idempotent: false,
        },
      });

      const retryBtn = within(historyDialog).getByRole('button', { name: /Retry Sync/i });
      fireEvent.click(retryBtn);

      await waitFor(() => {
        const updated = loadOrderHistory();
        expect(updated).toHaveLength(1);
        expect(updated[0].id).toBe(originalOrderId);
        expect(updated[0].syncStatus).toBe('SYNCED');
        expect(updated[0].token).toBe('T1-007');
      });

      // After successful sync, badge and receipt reflect DB confirmation
      expect(within(historyDialog).getByText('Database')).toBeInTheDocument();
      fireEvent.click(within(historyDialog).getByRole('button', { name: /View receipt for order T1-007/i }));
      expect(within(historyDialog).getByText(/ORDER CONFIRMED & PAID/i)).toBeInTheDocument();
    });

    it('surfaces auth_expired recovery prompt when session expires during checkout', async () => {
      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: false,
        error: 'Authentication required. Please sign in to continue.',
      });

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));

      const cart = screen.getByLabelText('Order Cart');
      fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      const payDialog = screen.getByRole('dialog');
      fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

      // Auth expiry must preserve the cart, keep payment dialog open, and surface sign-in recovery prompt
      await waitFor(() => {
        expect(within(payDialog).getByRole('alert', { name: /Checkout Error/i })).toHaveTextContent(
          /Session Expired|sign in again/i
        );
      });
      expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
      expect(loadOrderHistory()).toHaveLength(0);
      expect(within(payDialog).queryByRole('button', { name: /Queue Offline/i })).not.toBeInTheDocument();
    });

    it('handles lost HTTP response after server commit and deduplicates via same order.id on retry', async () => {
      // Simulate server committed order, but browser timed out before receiving response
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

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));

      const cart = screen.getByLabelText('Order Cart');
      fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      const payDialog = screen.getByRole('dialog');
      fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

      // Lost HTTP response keeps cart intact and offers idempotent Retry Confirmation
      await waitFor(() => {
        expect(within(payDialog).getByText(/Connection Interrupted/i)).toBeInTheDocument();
        expect(within(payDialog).getByRole('button', { name: /Retry Confirmation/i })).toBeInTheDocument();
      });
      expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
      expect(loadOrderHistory()).toHaveLength(0);

      const firstOrderId = mockPushOrderToDatabase.mock.calls[0][0].id;

      // Retry confirmation with exact same order.id -> server returns idempotent: true
      fireEvent.click(within(payDialog).getByRole('button', { name: /Retry Confirmation/i }));

      await waitFor(() => {
        const stored = loadOrderHistory();
        expect(stored).toHaveLength(1);
        expect(stored[0].id).toBe(firstOrderId);
        expect(stored[0].syncStatus).toBe('SYNCED');
        expect(stored[0].token).toBe('T1-012');
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      // Both attempts used the exact same order.id
      expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(2);
      expect(mockPushOrderToDatabase.mock.calls[0][0].id).toBe(firstOrderId);
      expect(mockPushOrderToDatabase.mock.calls[1][0].id).toBe(firstOrderId);
    });

    it('mergeDatabaseAndLocalOrders preserves unsynced local orders alongside confirmed DB orders without hiding them', () => {
      let dbOrder = createNewPosOrder('T1-001');
      dbOrder = addItemToOrder(dbOrder, { productId: 'gelato-madagascar-vanilla', productName: 'Madagascar Vanilla', unitPricePaise: 9900 });
      dbOrder = { ...completeOrderPayment(dbOrder, 'CASH'), syncStatus: 'SYNCED' };

      let failedLocalOrder = createNewPosOrder('#002');
      failedLocalOrder = addItemToOrder(failedLocalOrder, { productId: 'sundae-hot-choc-fudge', productName: 'Hot Chocolate Fudge', unitPricePaise: 14900 });
      failedLocalOrder = { ...completeOrderPayment(failedLocalOrder, 'UPI'), syncStatus: 'SYNC_FAILED', syncError: 'Offline' };

      const merged = mergeDatabaseAndLocalOrders([dbOrder], [dbOrder, failedLocalOrder]);
      expect(merged).toHaveLength(2);
      expect(merged.find((o) => o.id === dbOrder.id)?.syncStatus).toBe('SYNCED');
      expect(merged.find((o) => o.id === failedLocalOrder.id)?.syncStatus).toBe('SYNC_FAILED');
    });

    it('preserves pending offline order and original cashier attribution when billing is stopped before internet reconnects (never discards order)', async () => {
      // 1. Billing is ON; order completed offline while internet is unavailable
      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: false,
        error: 'Failed to fetch: network unavailable',
      });

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));

      const cart = screen.getByLabelText('Order Cart');
      fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      const payDialog = screen.getByRole('dialog');
      fireEvent.click(
        within(payDialog).getByRole('button', {
          name: /Confirm Payment Received/i,
        })
      );

      await waitFor(() => {
        expect(within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i })).toBeInTheDocument();
      });
      fireEvent.click(within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i }));

      await waitFor(() => {
        const stored = loadOrderHistory();
        expect(stored).toHaveLength(1);
        expect(stored[0].syncStatus).toBe('SYNC_FAILED');
        expect(stored[0].syncErrorKind).toBe('network');
        expect(stored[0].staffMemberId).toBe('44444444-4444-4444-4444-444444444441');
        expect(stored[0].billingSessionId).toBe('55555555-5555-5555-5555-555555555551');
      });

      // 2. Billing is subsequently stopped on the server; internet returns and retry runs
      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: false,
        error:
          'Billing session inactive: Billing is currently STOPPED for terminal 00000000-0000-0000-0000-000000000002.',
      });

      const retryBannerBtn = screen.getByRole('button', { name: /Retry Sync/i });
      fireEvent.click(retryBannerBtn);

      await waitFor(() => {
        const stored = loadOrderHistory();
        // Order is strictly preserved in local history (never silently discarded)
        expect(stored).toHaveLength(1);
        expect(stored[0].syncStatus).toBe('SYNC_FAILED');
        expect(stored[0].syncErrorKind).toBe('validation');
        expect(stored[0].syncError).toMatch(/Billing session inactive.*STOPPED/i);
      });

      // Verify original staffMemberId, billingSessionId, and terminalId captured at checkout time were sent on retry
      expect(mockPushOrderToDatabase).toHaveBeenLastCalledWith(
        expect.objectContaining({
          staffMemberId: '44444444-4444-4444-4444-444444444441',
          billingSessionId: '55555555-5555-5555-5555-555555555551',
        }),
        'CASH',
        expect.anything(),
        expect.anything(),
        undefined,
        {
          terminalId: '00000000-0000-0000-0000-000000000002',
          billingSessionId: '55555555-5555-5555-5555-555555555551',
          staffMemberId: '44444444-4444-4444-4444-444444444441',
        }
      );
    });

    it('routes delayed offline order to PENDING_OWNER_REVIEW when original billing session A was stopped and session B started (never marks as SYNCED and never overwrites original session ID)', async () => {
      // 1. Order completed offline during Session A (55555555-5555-5555-5555-555555555551)
      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: false,
        error: 'Failed to fetch: network disconnected',
      });

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
      fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));

      const cart = screen.getByLabelText('Order Cart');
      fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
      const payDialog = screen.getByRole('dialog');
      fireEvent.click(
        within(payDialog).getByRole('button', {
          name: /Confirm Payment Received/i,
        })
      );

      await waitFor(() => {
        expect(within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i })).toBeInTheDocument();
      });
      fireEvent.click(within(payDialog).getByRole('button', { name: /Queue Offline & Continue/i }));

      await waitFor(() => {
        const stored = loadOrderHistory();
        expect(stored).toHaveLength(1);
        expect(stored[0].syncStatus).toBe('SYNC_FAILED');
        expect(stored[0].billingSessionId).toBe('55555555-5555-5555-5555-555555555551');
      });

      const offlineOrderId = loadOrderHistory()[0].id;

      // 2. Retry synchronizes after Session A was stopped -> server returns PENDING_OWNER_REVIEW
      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: true,
        orderId: offlineOrderId,
        delayedReview: true,
        reviewStatus: 'PENDING_REVIEW',
        data: {
          order_id: offlineOrderId,
          billing_session_id: '55555555-5555-5555-5555-555555555551',
          terminal_id: '00000000-0000-0000-0000-000000000002',
          staff_member_id: '44444444-4444-4444-4444-444444444441',
          status: 'PENDING_OWNER_REVIEW',
          review_status: 'PENDING_REVIEW',
          delayed_review: true,
          client_timestamp_untrusted: true,
          subtotal_paise: 14900,
          discount_paise: 0,
          tax_paise: 745,
          cgst_paise: 373,
          sgst_paise: 372,
          total_paise: 15645,
        },
      });

      fireEvent.click(screen.getByRole('button', { name: /Retry Sync/i }));

      await waitFor(() => {
        const stored = loadOrderHistory();
        expect(stored).toHaveLength(1);
        expect(stored[0].syncStatus).toBe('PENDING_OWNER_REVIEW');
        expect(stored[0].delayedReviewStatus).toBe('PENDING_REVIEW');
        expect(stored[0].billingSessionId).toBe('55555555-5555-5555-5555-555555555551');
      });

      // Open Order History -> shows Awaiting Owner Review (NOT Database confirmed!)
      fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
      const historyDialog = screen.getByRole('dialog', { name: /Order History/i });
      expect(within(historyDialog).queryByText('Database')).not.toBeInTheDocument();
      expect(within(historyDialog).getByText('Awaiting Owner Review')).toBeInTheDocument();
      expect(
        within(historyDialog).getByText(
          /Original billing session was already stopped when this offline order synchronized/i
        )
      ).toBeInTheDocument();

      // Receipt shows DELAYED SYNC — AWAITING OWNER REVIEW
      fireEvent.click(
        within(historyDialog).getByRole('button', { name: /View receipt for order/i })
      );
      expect(
        within(historyDialog).getByText(/DELAYED SYNC — AWAITING OWNER REVIEW/i)
      ).toBeInTheDocument();
      expect(
        within(historyDialog).queryByText(/ORDER CONFIRMED & PAID/i)
      ).not.toBeInTheDocument();
    });
  });

  describe('3. Six-State Local Reconciliation & Legacy Pre-Cloud Record Preservation', () => {
    const buildSeededOrder = (
      id: string,
      token: string,
      unitPricePaise: number,
      completedAt: string,
      syncStatus?: PosOrder['syncStatus'],
      extra?: Partial<PosOrder>
    ): PosOrder => ({
      ...completeOrderPayment(
        addItemToOrder(createNewPosOrder(token), {
          productId: 'gelato-classic-vanilla',
          productName: 'Classic Vanilla',
          unitPricePaise,
        }),
        'CASH',
        undefined,
        undefined,
        completedAt
      ),
      id,
      syncStatus,
      ...extra,
    });

    it('preserves all 4 legacy ord_* records without auto-deleting, shows Cloud Live, keeps finalized totals fail-closed, and never retries them', async () => {
      const legacyRecords: PosOrder[] = [
        buildSeededOrder('ord_8_f96hg', '#008', 16900, '2026-11-08T10:00:00Z', undefined),
        buildSeededOrder('ord_1_x7vy5', '#001', 21900, '2026-11-08T11:00:00Z', 'LOCAL_ONLY'),
        buildSeededOrder('ord_1_pqtrp', '#001', 16900, '2026-11-09T10:00:00Z', 'SYNC_FAILED', {
          syncError: 'invalid input syntax for type uuid',
          syncErrorKind: 'unknown',
        }),
        buildSeededOrder('ord_3_lucyk', '#003', 21900, '2026-11-10T10:00:00Z', undefined),
      ];

      const localSyncedRecords: PosOrder[] = [
        buildSeededOrder('33333333-3333-4333-8333-333333333301', 'T1-001', 16900, '2026-12-01T10:00:00Z', 'SYNCED'),
        buildSeededOrder('33333333-3333-4333-8333-333333333302', 'T1-002', 16900, '2026-12-01T11:00:00Z', 'SYNCED'),
        buildSeededOrder('33333333-3333-4333-8333-333333333303', 'T1-003', 16900, '2026-12-01T12:00:00Z', 'SYNCED'),
        buildSeededOrder('33333333-3333-4333-8333-333333333304', 'T1-004', 16900, '2026-12-02T10:00:00Z', 'SYNCED'),
        buildSeededOrder('33333333-3333-4333-8333-333333333305', 'T1-005', 16900, '2026-12-02T11:00:00Z', 'SYNCED'),
      ];

      for (const rec of [...localSyncedRecords, ...legacyRecords]) {
        addOrderToHistory(rec);
      }

      const dbLiveOrders: PosOrder[] = [
        buildSeededOrder('44444444-4444-4444-8444-444444444408', 'T1-008', 10000, '2026-12-03T12:00:00Z', 'SYNCED'),
        buildSeededOrder('44444444-4444-4444-8444-444444444409', 'T1-009', 20000, '2026-12-03T13:00:00Z', 'SYNCED'),
      ];

      let resolveDbFetch!: (val: { orders: PosOrder[] }) => void;
      mockFetchOrdersFromDatabaseWithStatus.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDbFetch = resolve;
          })
      );

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      // 0 pending sync warnings in workspace despite 4 legacy records (including 1 previously corrupted to SYNC_FAILED)
      expect(screen.queryByRole('button', { name: /Retry Sync/i })).not.toBeInTheDocument();
      expect(screen.queryByText(/Cloud checkout sync warning/i)).not.toBeInTheDocument();

      // Online event must NEVER auto-retry legacy records
      window.dispatchEvent(new Event('online'));
      expect(mockPushOrderToDatabase).not.toHaveBeenCalled();

      // Open Order History (DB fetch still pending)
      fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
      const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

      // Even before DB resolves: shows Cloud Live (NOT "4 Unsynced"), and does NOT alarm with "+4 pending/excluded"
      expect(within(historyDialog).getByText('Cloud Live')).toBeInTheDocument();
      expect(within(historyDialog).queryByText(/Unsynced/i)).not.toBeInTheDocument();
      expect(within(historyDialog).queryByText(/pending\/excluded/i)).not.toBeInTheDocument();
      expect(within(historyDialog).getByRole('tab', { name: /Legacy Local \(4\)/i })).toBeInTheDocument();

      // Resolve live DB fetch with T1-008 (₹105) and T1-009 (₹210)
      resolveDbFetch({ orders: dbLiveOrders });

      await waitFor(() => {
        expect(within(historyDialog).getByText('T1-008')).toBeInTheDocument();
        expect(within(historyDialog).getByText('T1-009')).toBeInTheDocument();
      });

      // Active view shows Cloud Live, Finalized Orders = 2, Finalized Sales = ₹315 (excludes 4 legacy records)
      expect(within(historyDialog).getByText('Cloud Live')).toBeInTheDocument();
      expect(within(historyDialog).queryByText(/Unsynced/i)).not.toBeInTheDocument();
      expect(within(historyDialog).getByText('₹315')).toBeInTheDocument();
      expect(within(historyDialog).queryByRole('button', { name: /Retry Sync/i })).not.toBeInTheDocument();

      // Switch to Legacy Local (4) tab — read-only with NO Retry Sync buttons
      fireEvent.click(within(historyDialog).getByRole('tab', { name: /Legacy Local \(4\)/i }));
      expect(within(historyDialog).getAllByText('Legacy Local')).toHaveLength(4);
      expect(within(historyDialog).queryByRole('button', { name: /Retry Sync/i })).not.toBeInTheDocument();

      // Open a legacy receipt -> dedicated read-only banner, full details, NO REFUNDS notice, no edit/retry buttons
      fireEvent.click(within(historyDialog).getByRole('button', { name: /View receipt for order #008/i }));
      expect(
        within(historyDialog).getByText(/LEGACY LOCAL RECORD \(PRE-CLOUD — READ ONLY\)/i)
      ).toBeInTheDocument();
      expect(within(historyDialog).getByText(/No refunds are permitted/i)).toBeInTheDocument();
      expect(within(historyDialog).queryByRole('button', { name: /Retry Sync/i })).not.toBeInTheDocument();
      expect(within(historyDialog).queryByRole('button', { name: /Edit Order/i })).not.toBeInTheDocument();
      expect(within(historyDialog).queryByText(/ORDER CONFIRMED & PAID/i)).not.toBeInTheDocument();

      // localStorage MUST still retain all 9 records verbatim (never auto-cleared/deleted)
      const persistedAfterModal = loadOrderHistory();
      expect(persistedAfterModal).toHaveLength(9);
      expect(persistedAfterModal.filter((o) => o.id.startsWith('ord_'))).toHaveLength(4);
    });

    it('keeps a legitimate UUID offline order visible and retryable alongside the 4 legacy records', async () => {
      const legacyIds = ['ord_8_f96hg', 'ord_1_x7vy5', 'ord_1_pqtrp', 'ord_3_lucyk'];
      for (const id of legacyIds) {
        addOrderToHistory(buildSeededOrder(id, '#008', 16900, '2026-11-08T10:00:00Z', undefined));
      }

      const offlineUuid = '55555555-5555-4555-8555-555555555599';
      addOrderToHistory(
        buildSeededOrder(offlineUuid, '#015', 14900, '2026-12-03T12:30:00Z', 'SYNC_FAILED', {
          syncError: 'Failed to fetch: offline',
          syncErrorKind: 'network',
          storeId: TEST_AUTHENTICATED_ACTOR.storeId,
          terminalId: '00000000-0000-0000-0000-000000000002',
          billingSessionId: '55555555-5555-5555-5555-555555555551',
          staffMemberId: '44444444-4444-4444-4444-444444444441',
        })
      );

      mockFetchOrdersFromDatabaseWithStatus.mockResolvedValue({ orders: [] });
      mockPushOrderToDatabase.mockResolvedValueOnce({
        success: true,
        orderId: offlineUuid,
        data: {
          order_id: offlineUuid,
          token_terminal: 'T1',
          token_seq: 15,
          subtotal_paise: 14900,
          discount_paise: 0,
          tax_paise: 745,
          cgst_paise: 373,
          sgst_paise: 372,
          total_paise: 15645,
        },
      });

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      await waitFor(() => {
        expect(screen.getByText('BILLING ON')).toBeInTheDocument();
      });

      // Workspace banner counts ONLY the 1 legitimate UUID offline order (not the 4 legacy records)
      expect(screen.getByRole('button', { name: /Retry Sync \(1\)/i })).toBeInTheDocument();

      // Open Order History -> shows "1 Unsynced" (not 5) and renders Retry Sync only for the UUID order
      fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
      const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

      await waitFor(() => {
        expect(within(historyDialog).getByText('1 Unsynced')).toBeInTheDocument();
      });
      expect(within(historyDialog).getByText('#015')).toBeInTheDocument();
      expect(within(historyDialog).getAllByRole('button', { name: /Retry Sync/i })).toHaveLength(1);

      // Click Retry Sync -> syncs ONLY the UUID order; legacy records are never pushed and remain intact
      fireEvent.click(within(historyDialog).getByRole('button', { name: /Retry Sync/i }));

      await waitFor(() => {
        const stored = loadOrderHistory();
        expect(stored).toHaveLength(5);
        expect(stored.find((o) => o.id === offlineUuid)?.syncStatus).toBe('SYNCED');
        expect(stored.find((o) => o.id === offlineUuid)?.token).toBe('T1-015');
      });

      expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(1);
      expect(mockPushOrderToDatabase.mock.calls[0][0].id).toBe(offlineUuid);
    });

    it('handles Supabase fetch failure without losing cached SYNCED, pending UUID, or legacy records', async () => {
      const cachedSyncedId = '66666666-6666-4666-8666-666666666601';
      const pendingUuidId = '66666666-6666-4666-8666-666666666602';

      addOrderToHistory(buildSeededOrder(cachedSyncedId, 'T1-020', 10000, '2026-12-03T10:00:00Z', 'SYNCED'));
      addOrderToHistory(buildSeededOrder(pendingUuidId, '#021', 20000, '2026-12-03T11:00:00Z', 'PENDING_SYNC'));
      addOrderToHistory(buildSeededOrder('ord_8_f96hg', '#008', 16900, '2026-11-08T10:00:00Z', undefined));

      mockFetchOrdersFromDatabaseWithStatus.mockResolvedValueOnce({
        orders: [],
        error: 'Failed to fetch: Supabase unreachable',
      });

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
      const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

      await waitFor(() => {
        expect(within(historyDialog).getByText('Offline / Local')).toBeInTheDocument();
      });

      // Cached SYNCED order and PENDING_SYNC order remain visible; legacy tab preserved; localStorage intact
      expect(within(historyDialog).getByText('T1-020')).toBeInTheDocument();
      expect(within(historyDialog).getByText('#021')).toBeInTheDocument();
      expect(within(historyDialog).getByRole('tab', { name: /Legacy Local \(1\)/i })).toBeInTheDocument();
      expect(loadOrderHistory()).toHaveLength(3);
    });

    it('reconciles an Owner-approved PENDING_OWNER_REVIEW order to SYNCED when confirmed in DB fetch', async () => {
      const reviewUuid = '77777777-7777-4777-8777-777777777701';
      addOrderToHistory(
        buildSeededOrder(reviewUuid, '#030', 10000, '2026-12-03T10:00:00Z', 'PENDING_OWNER_REVIEW')
      );
      addOrderToHistory(buildSeededOrder('ord_1_x7vy5', '#001', 16900, '2026-11-08T10:00:00Z', undefined));

      const confirmedDbOrder = buildSeededOrder(
        reviewUuid,
        'T1-030',
        10000,
        '2026-12-03T10:00:00Z',
        'SYNCED'
      );
      mockFetchOrdersFromDatabaseWithStatus.mockResolvedValueOnce({
        orders: [confirmedDbOrder],
      });

      render(<StaffPOSWorkspace authenticatedActor={TEST_AUTHENTICATED_ACTOR} />);

      // Initially shows Delayed Offline Order Review alert banner
      expect(screen.getByText(/Delayed Offline Order Review/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
      const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

      await waitFor(() => {
        expect(within(historyDialog).getByText('T1-030')).toBeInTheDocument();
        expect(within(historyDialog).getByText('Cloud Live')).toBeInTheDocument();
      });

      // LocalStorage record promoted to SYNCED and workspace banner cleared; legacy record preserved
      const stored = loadOrderHistory();
      expect(stored).toHaveLength(2);
      expect(stored.find((o) => o.id === reviewUuid)?.syncStatus).toBe('SYNCED');
      expect(stored.find((o) => o.id === 'ord_1_x7vy5')).toBeDefined();
      expect(screen.queryByText(/Delayed Offline Order Review/i)).not.toBeInTheDocument();
    });
  });
});
