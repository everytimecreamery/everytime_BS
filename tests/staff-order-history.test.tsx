import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';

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
            order: vi.fn().mockResolvedValue({
              data: null,
              error: { message: 'mocked in test' },
            }),
          }),
        }),
      })),
      channel: vi.fn(() => mockChannel),
      removeChannel: vi.fn(),
    },
  };
});

const mockPushOrderToDatabase = vi.fn();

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
    fetchOrdersFromDatabaseWithStatus: vi.fn(async () => ({ orders: [] })),
  };
});

vi.mock('@/app/actions/billing-sessions', () => ({
  getCurrentBillingSessionAction: vi.fn(async () => ({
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
  })),
  startBillingSessionAction: vi.fn(),
  stopBillingSessionAction: vi.fn(),
}));

import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import { OrderReceiptView } from '@/components/staff/pos/OrderReceiptView';
import {
  clearOrderHistory,
  loadOrderHistory,
  addOrderToHistory,
  reconcileConfirmedDatabaseOrdersInHistory,
} from '@/lib/pos/orderHistory';
import {
  resetSessionTokenCounter,
  createNewPosOrder,
  addItemToOrder,
  completeOrderPayment,
  type PosOrder,
} from '@/lib/pos/order';

describe('Staff POS Order History Feature Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    resetSessionTokenCounter(1);
    let seq = 1;
    mockPushOrderToDatabase.mockImplementation(async (order: any) => ({
      success: true,
      orderId: order.id,
      data: {
        order_id: order.id,
        token_terminal: 'T1',
        token_seq: seq++,
        subtotal_paise: order.subtotalPaise,
        discount_paise: order.discountPaise,
        tax_paise: order.taxPreviewPaise,
        cgst_paise: order.cgstPaise ?? 0,
        sgst_paise: order.sgstPaise ?? 0,
        total_paise: order.totalPaise,
        idempotent: false,
      },
    }));
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    clearOrderHistory();
  });

  it('1. Order History button appears in header next to + New Order without count badge', () => {
    render(<StaffPOSWorkspace />);

    const newOrderBtn = screen.getByRole('button', { name: /\+ New Order/i });
    const historyBtn = screen.getByRole('button', { name: /Order History/i });

    expect(newOrderBtn).toBeInTheDocument();
    expect(historyBtn).toBeInTheDocument();
    expect(historyBtn).not.toHaveTextContent(/[0-9]/);
  });

  it('2. Completing an order stores it in permanent Order History and clears it from active queue', async () => {
    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    // Add Hot Chocolate Fudge (₹149)
    fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
    fireEvent.click(screen.getByRole('article', { name: /Hot Chocolate Fudge/i }));

    // Proceed to Payment
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i }));

    const payDialog = screen.getByRole('dialog');
    fireEvent.click(within(payDialog).getByRole('button', { name: /Cash/i }));
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    // Wait for server confirmation before order clears from active queue and enters Order History
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(loadOrderHistory()).toHaveLength(1);
    });

    // Order #001 is removed from active queue since only processing orders are active
    expect(screen.queryByRole('button', { name: /Order #001/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Completed')).not.toBeInTheDocument();

    // Verify stored in permanent order history with server-confirmed token
    const stored = loadOrderHistory();
    expect(stored).toHaveLength(1);
    expect(stored[0].token).toBe('T1-001');
    expect(stored[0].paymentMethod).toBe('CASH');

    // Click Order History button in header to verify modal displays it
    const historyBtn = screen.getByRole('button', { name: /Order History/i });
    fireEvent.click(historyBtn);

    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });
    expect(historyDialog).toBeInTheDocument();
    expect(within(historyDialog).getByText('T1-001')).toBeInTheDocument();
    expect(within(historyDialog).getByText(/Hot Chocolate Fudge/i)).toBeInTheDocument();
  });

  it('3. Active queue contains exclusively Processing orders with Completed phase removed', () => {
    render(<StaffPOSWorkspace />);

    // Only Processing header appears in active orders queue
    expect(screen.getByText('Processing')).toBeInTheDocument();
    expect(screen.queryByText('Completed')).not.toBeInTheDocument();
    expect(screen.queryByText('Refreshes in 1m')).not.toBeInTheDocument();
  });

  it('4. Receipt Accuracy: Selecting a historical order displays full read-only receipt breakdown', async () => {
    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    // Add Classic Vanilla (85ml, ₹169)
    fireEvent.click(screen.getByRole('button', { name: /Gelato/i }));
    fireEvent.click(screen.getByRole('article', { name: /Classic Vanilla/i }));

    // Proceed to Payment
    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i }));

    const payDialog = screen.getByRole('dialog');
    fireEvent.click(within(payDialog).getByRole('button', { name: /Cash/i }));
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(loadOrderHistory()).toHaveLength(1);
    });

    // Open Order History
    const historyBtn = screen.getByRole('button', { name: /Order History/i });
    fireEvent.click(historyBtn);

    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });
    const orderRow = within(historyDialog).getByRole('button', { name: /View receipt for order T1-001/i });
    fireEvent.click(orderRow);

    // Verify receipt view elements after server confirmation
    expect(within(historyDialog).getByText(/ORDER CONFIRMED & PAID/i)).toBeInTheDocument();
    expect(within(historyDialog).getByText('Classic Vanilla')).toBeInTheDocument();
    expect(within(historyDialog).getByText('85ml')).toBeInTheDocument();
    expect(within(historyDialog).getAllByText('₹169').length).toBeGreaterThanOrEqual(1);
    expect(within(historyDialog).getByText(/Cash Tendered/i)).toBeInTheDocument();
    expect(within(historyDialog).getByText(/Change Returned/i)).toBeInTheDocument();

    // Click Back to History
    fireEvent.click(within(historyDialog).getByRole('button', { name: /Back to Order History/i }));
    expect(within(historyDialog).getByText(/Order History/i)).toBeInTheDocument();
  });

  it('5. Search & Date Filter in Order History modal filters orders correctly', () => {
    // Seed 2 orders into history
    let o1 = createNewPosOrder('#001');
    o1 = addItemToOrder(o1, { productId: 'p1', productName: 'Classic Vanilla', unitPricePaise: 16900 });
    o1 = completeOrderPayment(o1, 'CASH');
    o1.completedAt = '2026-11-08T10:00:00Z';
    addOrderToHistory(o1);

    let o2 = createNewPosOrder('#002');
    o2 = addItemToOrder(o2, { productId: 'p2', productName: 'Nutella Bliss', unitPricePaise: 24900 });
    o2 = completeOrderPayment(o2, 'UPI');
    o2.completedAt = '2026-11-08T12:00:00Z';
    addOrderToHistory(o2);

    render(<StaffPOSWorkspace />);

    // Open Order History
    const historyBtn = screen.getByRole('button', { name: /Order History/i });
    fireEvent.click(historyBtn);

    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });
    expect(within(historyDialog).getByText('#001')).toBeInTheDocument();
    expect(within(historyDialog).getByText('#002')).toBeInTheDocument();

    // Search by Nutella
    const searchInput = within(historyDialog).getByLabelText(/Search orders/i);
    fireEvent.change(searchInput, { target: { value: 'Nutella' } });

    expect(within(historyDialog).queryByText('#001')).not.toBeInTheDocument();
    expect(within(historyDialog).getByText('#002')).toBeInTheDocument();

    // Clear search
    fireEvent.change(searchInput, { target: { value: '' } });
    expect(within(historyDialog).getByText('#001')).toBeInTheDocument();
    expect(within(historyDialog).getByText('#002')).toBeInTheDocument();
  });

  it('6. Duplicate Prevention: Retriggering save on same order does not duplicate historical records', () => {
    let order = createNewPosOrder('#001');
    order = addItemToOrder(order, { productId: 'p1', productName: 'Test Product', unitPricePaise: 10000 });
    order = completeOrderPayment(order, 'CARD');

    addOrderToHistory(order);
    addOrderToHistory(order);
    addOrderToHistory(order);

    expect(loadOrderHistory()).toHaveLength(1);
  });

  it('7. Invariant 4: Completed orders are strictly read-only on the staff terminal', () => {
    let order = createNewPosOrder('#001');
    order = addItemToOrder(order, { productId: 'gelato-classic-vanilla', productName: 'Classic Vanilla', unitPricePaise: 16900 });
    order = completeOrderPayment(order, 'CASH', 20000, 2255);
    addOrderToHistory(order);

    render(<StaffPOSWorkspace />);

    // Open Order History modal
    fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });

    // Open receipt
    fireEvent.click(within(historyDialog).getByRole('button', { name: /View receipt for order #001/i }));

    // Verify Read-Only Receipt Preview is in receipt header actions
    expect(within(historyDialog).getByText(/Official Receipt Preview \(Read-Only\)/i)).toBeInTheDocument();

    // Verify Invariant 4: No post-completion edit button on staff terminal
    expect(within(historyDialog).queryByRole('button', { name: /Edit Order/i })).not.toBeInTheDocument();
  });

  it('8. No Refunds Business Rule: OrderReceiptView never displays refund copy even when a payment discrepancy exists', () => {
    let order = createNewPosOrder('#001');
    order = addItemToOrder(order, {
      productId: 'gelato-classic-vanilla',
      productName: 'Classic Vanilla',
      unitPricePaise: 16900,
    });
    order = completeOrderPayment(order, 'CASH', 20000, 2255);
    // Simulate a financial discrepancy where originalPayment total differs from current total
    const discrepancyOrder = {
      ...order,
      totalPaise: order.totalPaise - 500,
    };

    render(<OrderReceiptView order={discrepancyOrder} />);

    // Legitimate payment discrepancy is surfaced
    expect(screen.getByLabelText('Payment Discrepancy Notice')).toBeInTheDocument();
    expect(screen.getByText(/Overpayment Discrepancy/i)).toBeInTheDocument();

    // Strictly NO refund workflow or "Amount Requiring Refund" copy
    expect(screen.queryByText(/Amount Requiring Refund/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\(Refund\)/i)).not.toBeInTheDocument();
    expect(screen.getAllByText(/No refunds are permitted/i).length).toBeGreaterThanOrEqual(1);
  });

  it('9. Legacy Pre-Cloud Receipt View renders read-only banner with NO REFUNDS notice and no Retry Sync button', () => {
    let order = createNewPosOrder('#008');
    order = addItemToOrder(order, {
      productId: 'gelato-classic-vanilla',
      productName: 'Classic Vanilla',
      unitPricePaise: 16900,
    });
    const legacyOrder = {
      ...completeOrderPayment(order, 'CASH', 20000, 2255),
      id: 'ord_8_f96hg',
      syncStatus: undefined,
    };

    render(<OrderReceiptView order={legacyOrder} onRetrySync={vi.fn()} />);

    expect(screen.getByText(/LEGACY LOCAL RECORD \(PRE-CLOUD — READ ONLY\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Classic Vanilla/i)).toBeInTheDocument();
    expect(screen.getByText(/No refunds are permitted/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry Sync/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit Order/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/ORDER CONFIRMED & PAID/i)).not.toBeInTheDocument();
  });

  it('10. Displays split CASH + UPI tenders, individual amounts, UPI UTR, Cash Tendered, and Change Returned accurately on receipt and OrderHistoryModal', () => {
    let order = createNewPosOrder('T1-021');
    order = addItemToOrder(order, {
      productId: 'gelato-belgian-chocolate',
      productName: 'Belgian Chocolate',
      unitPricePaise: 20000,
    });
    const splitOrder: PosOrder = {
      ...completeOrderPayment(order, 'CASH', 15000, 4000, undefined, {
        upiUtr: '412345678901',
        payments: [
          { method: 'cash', amountPaise: 11000, upiUtr: null },
          { method: 'upi', amountPaise: 10000, upiUtr: '412345678901' },
        ],
      }),
      id: '11111111-1111-4111-8111-111111111021',
      syncStatus: 'SYNCED',
    };

    const unsyncedWithoutSplit: PosOrder = {
      ...splitOrder,
      payments: undefined,
      upiUtr: undefined,
      syncStatus: 'SYNC_FAILED',
    };
    addOrderToHistory(unsyncedWithoutSplit);
    const updatedFromDb = reconcileConfirmedDatabaseOrdersInHistory([splitOrder]);
    expect(updatedFromDb).toHaveLength(1);
    expect(updatedFromDb[0].payments).toHaveLength(2);
    const stored = loadOrderHistory();
    expect(stored[0].payments).toHaveLength(2);
    expect(stored[0].upiUtr).toBe('412345678901');

    const { unmount } = render(<OrderReceiptView order={splitOrder} />);
    expect(screen.getByText('SPLIT (CASH + UPI)')).toBeInTheDocument();
    expect(screen.getByText('Payment Breakdown')).toBeInTheDocument();
    expect(screen.getByText(/\(UTR: 412345678901\)/)).toBeInTheDocument();
    expect(screen.getByText('₹110')).toBeInTheDocument();
    expect(screen.getByText('₹100')).toBeInTheDocument();
    expect(screen.getByText('Total Paid')).toBeInTheDocument();
    expect(screen.getByText('₹210')).toBeInTheDocument();
    expect(screen.getByText('Cash Tendered')).toBeInTheDocument();
    expect(screen.getByText('₹150')).toBeInTheDocument();
    expect(screen.getByText('Change Returned')).toBeInTheDocument();
    expect(screen.getByText('₹40')).toBeInTheDocument();
    unmount();

    render(<StaffPOSWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });
    expect(within(historyDialog).getByText('SPLIT (CASH + UPI)')).toBeInTheDocument();
    expect(within(historyDialog).getByText(/UTR: 412345678901/)).toBeInTheDocument();
  });

  it('11. Renders non-navigable BrandLogo, dynamic split method in immutability notice, and multiple UPI UTRs in OrderHistoryModal', () => {
    let order = createNewPosOrder('T1-022');
    order = addItemToOrder(order, {
      productId: 'gelato-belgian-chocolate',
      productName: 'Belgian Chocolate',
      unitPricePaise: 20000,
    });
    const splitOrder: PosOrder = {
      ...completeOrderPayment(order, 'CASH', 11000, 0, undefined, {
        upiUtr: 'UTR-SPLIT-01',
        payments: [
          { method: 'cash', amountPaise: 11000, upiUtr: null },
          { method: 'upi', amountPaise: 5000, upiUtr: 'UTR-SPLIT-01' },
          { method: 'upi', amountPaise: 5000, upiUtr: 'UTR-SPLIT-02' },
        ],
      }),
      id: '11111111-1111-4111-8111-111111111022',
      originalPayment: {
        totalPaise: 20500,
        method: 'CASH',
        paidAt: '2026-12-04T10:00:00.000Z',
      },
      syncStatus: 'SYNCED',
    };

    const { container, unmount } = render(<OrderReceiptView order={splitOrder} />);
    expect(
      screen.getByText(/Original payment method \(SPLIT \(CASH \+ UPI\)\)/i)
    ).toBeInTheDocument();
    expect(container.querySelector('a[href="#"]')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    unmount();

    addOrderToHistory(splitOrder);
    render(<StaffPOSWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: /Order History/i }));
    const historyDialog = screen.getByRole('dialog', { name: /Order History/i });
    expect(
      within(historyDialog).getByText(/UTR: UTR-SPLIT-01, UTR-SPLIT-02/)
    ).toBeInTheDocument();
  });
});
