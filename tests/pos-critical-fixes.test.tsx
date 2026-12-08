import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';

const mockCookieStore = {
  getAll: vi.fn().mockReturnValue([]),
  set: vi.fn(),
  delete: vi.fn(),
};

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => mockCookieStore),
}));

const mockGetUser = vi.fn();
const mockProfileMaybeSingle = vi.fn();
const mockSupabaseRpc = vi.fn();
const mockAdminRpc = vi.fn();
const mockGetCurrentBillingSessionAction = vi.fn();
const mockPushOrderToDatabase = vi.fn();

vi.mock('@/utils/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: { getUser: mockGetUser },
    from: vi.fn((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: mockProfileMaybeSingle,
            }),
          }),
        };
      }
      return {};
    }),
    rpc: mockSupabaseRpc,
  })),
}));

vi.mock('@/lib/supabase/server', () => ({
  createServerAdminClient: vi.fn(() => ({
    rpc: mockAdminRpc,
  })),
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

vi.mock('@/app/actions/billing-sessions', () => ({
  getCurrentBillingSessionAction: (...args: any[]) =>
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
    pushOrderToDatabase: (...args: any[]) => mockPushOrderToDatabase(...args),
    syncOfflineOrderToDatabase: (...args: unknown[]) => mockPushOrderToDatabase(...args),
  };
});

import { resolveBusinessDate } from '@/lib/business-day';
import {
  formatPaiseToRupeeInput,
  parseCashTenderedInputToPaise,
  validateCashTenderInput,
  calculateCashChangePaise,
} from '@/lib/pos/calculations';
import {
  createNewPosOrder,
  addItemToOrder,
  completeOrderPayment,
  sanitizeRestoredDraftOrders,
  resetSessionTokenCounter,
  type PosOrder,
} from '@/lib/pos/order';
import {
  clearOrderHistory,
  loadOrderHistory,
  markOrderSyncedInHistory,
} from '@/lib/pos/orderHistory';
import { submitOrderAction } from '@/app/actions/orders';
import { PaymentPreviewDialog } from '@/components/staff/pos/PaymentPreviewDialog';
import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';

function createFractionalTestOrder(): PosOrder {
  // 1x Hot Chocolate Fudge = ₹149.00 (14900 paise) + 5% GST (745 paise) = ₹156.45 (15645 paise)
  let order = createNewPosOrder('#001', '2026-11-30T10:00:00+05:30');
  order = addItemToOrder(order, {
    productId: 'sundae-hot-choc-fudge',
    productName: 'Hot Chocolate Fudge',
    unitPricePaise: 14900,
    quantity: 1,
  });
  return order;
}

describe('POS Critical Fixes — Task 1: Business Date Integrity (C-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    localStorage.clear();
    resetSessionTokenCounter(1);
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'staff-user-1' } },
      error: null,
    });
    mockProfileMaybeSingle.mockResolvedValue({
      data: {
        id: 'staff-user-1',
        store_id: '00000000-0000-0000-0000-000000000001',
        role: 'staff',
        full_name: 'Counter Staff',
        is_active: true,
      },
      error: null,
    });
    mockGetCurrentBillingSessionAction.mockResolvedValue({
      success: true,
      data: {
        server_now: '2026-11-30T04:30:00+05:30',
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
          started_at: '2026-11-29T23:00:00+05:30',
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
    vi.useRealTimers();
    clearOrderHistory();
    localStorage.clear();
  });

  it('1. Resolves business date boundaries accurately at midnight IST (23:59:59 vs 00:00:00 and 01:30 AM IST)', () => {
    // 11:59:59 PM IST on Nov 29 -> belongs to Nov 29 business day
    expect(resolveBusinessDate('2026-11-29T23:59:59+05:30')).toBe('2026-11-29');
    // 12:00:00 AM IST on Nov 30 -> rolls over to Nov 30 business day (Revision 6 midnight IST)
    expect(resolveBusinessDate('2026-11-30T00:00:00+05:30')).toBe('2026-11-30');
    // 1:30 AM IST on Nov 30 -> belongs to Nov 30 business day
    expect(resolveBusinessDate('2026-11-30T01:30:00+05:30')).toBe('2026-11-30');
    // 4:30 AM IST on Nov 30 -> belongs to Nov 30 business day
    expect(resolveBusinessDate('2026-11-30T04:30:00+05:30')).toBe('2026-11-30');
  });

  it('2. Draft created before midnight has no frozen businessDate and computes businessDate at payment completion after midnight', () => {
    // Draft created at 11:45 PM IST on Nov 29
    let draft = createNewPosOrder('#001', '2026-11-29T23:45:00+05:30');
    expect(draft.businessDate).toBeUndefined();

    draft = addItemToOrder(draft, {
      productId: 'sundae-hot-choc-fudge',
      productName: 'Hot Chocolate Fudge',
      unitPricePaise: 14900,
      quantity: 1,
    });
    expect(draft.businessDate).toBeUndefined();

    // Completed at 1:30 AM IST on Nov 30 (after midnight IST rollover) -> 2026-11-30
    const completedLateNight = completeOrderPayment(
      draft,
      'CASH',
      15645,
      0,
      '2026-11-30T01:30:00+05:30'
    );
    expect(completedLateNight.businessDate).toBe('2026-11-30');

    // Completed at 4:30 AM IST on Nov 30 -> 2026-11-30
    const completedMorning = completeOrderPayment(
      draft,
      'UPI',
      undefined,
      undefined,
      '2026-11-30T04:30:00+05:30'
    );
    expect(completedMorning.businessDate).toBe('2026-11-30');
  });

  it('3. Draft restored from localStorage the next morning strips stale yesterday businessDate and saves authoritative server business_date', async () => {
    // Simulate a legacy overnight draft persisted in localStorage with yesterday's businessDate
    const staleOvernightDraft: PosOrder = {
      ...createFractionalTestOrder(),
      id: '88888888-8888-4888-8888-888888888881',
      token: '#009',
      createdAt: '2026-11-29T23:30:00+05:30',
      updatedAt: '2026-11-29T23:30:00+05:30',
      businessDate: '2026-11-29', // Stale date from yesterday!
    };

    // Pure sanitizer check
    const sanitized = sanitizeRestoredDraftOrders([staleOvernightDraft]);
    expect(sanitized[0].businessDate).toBeUndefined();

    localStorage.setItem(
      'active_pos_tickets_v1',
      JSON.stringify({
        tickets: [staleOvernightDraft],
        activeOrderId: staleOvernightDraft.id,
      })
    );

    // Freeze clock at 9:30 AM IST the next morning (2026-11-30)
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T09:30:00+05:30'));

    mockPushOrderToDatabase.mockResolvedValueOnce({
      success: true,
      orderId: staleOvernightDraft.id,
      data: {
        order_id: staleOvernightDraft.id,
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

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    // Restored cart item should be active
    const cart = screen.getByLabelText('Order Cart');
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();

    // Complete payment the next morning
    fireEvent.click(within(cart).getByRole('button', { name: /PROCEED TO PAYMENT/i }));
    const payDialog = screen.getByRole('dialog');
    fireEvent.click(within(payDialog).getByRole('button', { name: /Confirm Payment Received/i }));

    await waitFor(() => {
      const history = loadOrderHistory();
      expect(history).toHaveLength(1);
      expect(history[0].syncStatus).toBe('SYNCED');
      expect(history[0].businessDate).toBe('2026-11-30');
    });

    // Verify pushed order carried today's resolved business date, never yesterday's stale date
    expect(mockPushOrderToDatabase).toHaveBeenCalledTimes(1);
    const pushedOrder: PosOrder = mockPushOrderToDatabase.mock.calls[0][0];
    expect(pushedOrder.businessDate).toBe('2026-11-30');
    expect(pushedOrder.businessDate).not.toBe('2026-11-29');

    // Verify history adopts server's authoritative business_date even if client differed
    markOrderSyncedInHistory(staleOvernightDraft.id, {
      business_date: '2026-11-30',
      total_paise: 15645,
    });
    expect(loadOrderHistory()[0].businessDate).toBe('2026-11-30');
  });

  it('4. submitOrderAction never trusts stale client order.businessDate and always sends p_business_date: null', async () => {
    mockSupabaseRpc.mockResolvedValueOnce({
      data: {
        order_id: '33333333-3333-4333-8333-333333333001',
        business_date: '2026-11-30',
        total_paise: 15645,
      },
      error: null,
    });

    const staleOrder: PosOrder = {
      ...createFractionalTestOrder(),
      id: '33333333-3333-4333-8333-333333333001',
      status: 'COMPLETED',
      completedAt: '2026-11-30T04:30:00+05:30',
      businessDate: '2026-11-28', // Stale/tampered client date
    };

    const res = await submitOrderAction({
      order: staleOrder,
      method: 'CASH',
      tenderedPaise: 15645,
      changePaise: 0,
    });

    expect(res.success).toBe(true);
    expect(res.data.business_date).toBe('2026-11-30');
    expect(mockSupabaseRpc).toHaveBeenCalledWith(
      'complete_pos_checkout',
      expect.objectContaining({
        p_client_completed_at: '2026-11-30T04:30:00+05:30',
        p_business_date: null,
      })
    );
  });
});

describe('POS Critical Fixes — Task 2: Cash Payment Validation & Exact Button (C-2, M-2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'staff-user-1' } },
      error: null,
    });
    mockProfileMaybeSingle.mockResolvedValue({
      data: {
        id: 'staff-user-1',
        store_id: '00000000-0000-0000-0000-000000000001',
        role: 'staff',
        full_name: 'Counter Staff',
        is_active: true,
      },
      error: null,
    });
  });

  it('1. Pure integer-paise cash helpers handle ₹0, insufficient, invalid, exact fractional ₹156.45, and overpayment', () => {
    expect(formatPaiseToRupeeInput(15645)).toBe('156.45');
    expect(formatPaiseToRupeeInput(15600)).toBe('156');
    expect(formatPaiseToRupeeInput(15605)).toBe('156.05');

    // Empty / invalid / NaN / negative
    expect(parseCashTenderedInputToPaise('').isValid).toBe(false);
    expect(parseCashTenderedInputToPaise('   ').isValid).toBe(false);
    expect(parseCashTenderedInputToPaise('NaN').isValid).toBe(false);
    expect(parseCashTenderedInputToPaise('abc').isValid).toBe(false);
    expect(parseCashTenderedInputToPaise('-100').isValid).toBe(false);
    expect(parseCashTenderedInputToPaise('156.456').isValid).toBe(false);

    // ₹0 against ₹156.45 bill
    const zeroCheck = validateCashTenderInput('0', 15645);
    expect(zeroCheck.isValid).toBe(false);
    expect(zeroCheck.shortfallPaise).toBe(15645);
    expect(zeroCheck.changePaise).toBe(0);

    // Below bill: ₹100 against ₹156.45 -> shortfall 5645 paise (₹56.45)
    const belowCheck = validateCashTenderInput('100', 15645);
    expect(belowCheck.isValid).toBe(false);
    expect(belowCheck.tenderedPaise).toBe(10000);
    expect(belowCheck.shortfallPaise).toBe(5645);
    expect(belowCheck.changePaise).toBe(0);

    // Exact fractional bill: ₹156.45 -> valid, 0 shortfall, 0 change
    const exactCheck = validateCashTenderInput('156.45', 15645);
    expect(exactCheck.isValid).toBe(true);
    expect(exactCheck.tenderedPaise).toBe(15645);
    expect(exactCheck.shortfallPaise).toBe(0);
    expect(exactCheck.changePaise).toBe(0);

    // Greater than bill: ₹200 against ₹156.45 -> valid, change 4355 paise (₹43.55)
    const overCheck = validateCashTenderInput('200', 15645);
    expect(overCheck.isValid).toBe(true);
    expect(overCheck.tenderedPaise).toBe(20000);
    expect(overCheck.shortfallPaise).toBe(0);
    expect(overCheck.changePaise).toBe(4355);

    expect(calculateCashChangePaise(20000, 15645)).toBe(4355);
    expect(calculateCashChangePaise(15645, 15645)).toBe(0);
    expect(calculateCashChangePaise(10000, 15645)).toBe(0);
    expect(calculateCashChangePaise(NaN, 15645)).toBe(0);
  });

  it('2. PaymentPreviewDialog initializes and sets Exact button to exact fractional ₹156.45 without rounding up to ₹157', () => {
    const onConfirmPayment = vi.fn();
    const order = createFractionalTestOrder();
    expect(order.totalPaise).toBe(15645);

    render(
      <PaymentPreviewDialog
        isOpen={true}
        order={order}
        onClose={vi.fn()}
        onConfirmPayment={onConfirmPayment}
      />
    );

    const cashInput = screen.getByLabelText(/Tendered Cash Amount/i) as HTMLInputElement;
    // Initial input MUST be exact 156.45 (not rounded up to 157!)
    expect(cashInput.value).toBe('156.45');

    // Change away to ₹500, then click Exact -> must restore exact 156.45 and ₹0 change
    fireEvent.click(screen.getByRole('button', { name: '₹500' }));
    expect(cashInput.value).toBe('500');
    expect(screen.getByText('₹343.55')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Exact' }));
    expect(cashInput.value).toBe('156.45');
    expect(screen.getByText('₹0')).toBeInTheDocument();

    const confirmBtn = screen.getByRole('button', { name: /Confirm Payment Received/i });
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    expect(onConfirmPayment).toHaveBeenCalledTimes(1);
    expect(onConfirmPayment).toHaveBeenCalledWith('CASH', 15645, 0);
  });

  it('3. PaymentPreviewDialog rejects ₹0, below-bill, empty, NaN, invalid, and negative cash, disables confirm, and shows exact outstanding amount', () => {
    const onConfirmPayment = vi.fn();
    const order = createFractionalTestOrder(); // ₹156.45 (15645 paise)

    render(
      <PaymentPreviewDialog
        isOpen={true}
        order={order}
        onClose={vi.fn()}
        onConfirmPayment={onConfirmPayment}
      />
    );

    const cashInput = screen.getByLabelText(/Tendered Cash Amount/i) as HTMLInputElement;
    const confirmBtn = screen.getByRole('button', { name: /Confirm Payment Received/i });

    // Case A: ₹0 cash
    fireEvent.change(cashInput, { target: { value: '0' } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/₹156\.45/);
    fireEvent.click(confirmBtn);
    expect(onConfirmPayment).not.toHaveBeenCalled();

    // Case B: Cash below bill (₹100 on ₹156.45 -> outstanding ₹56.45)
    fireEvent.change(cashInput, { target: { value: '100' } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/₹56\.45/);
    fireEvent.click(confirmBtn);
    expect(onConfirmPayment).not.toHaveBeenCalled();

    // Case C: Empty cash
    fireEvent.change(cashInput, { target: { value: '' } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Enter cash tendered amount/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/₹156\.45/);

    // Case D: Negative cash
    fireEvent.change(cashInput, { target: { value: '-50' } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/cannot be negative/i);

    // Case E: NaN / invalid text
    fireEvent.change(cashInput, { target: { value: 'NaN' } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/valid cash amount/i);

    fireEvent.change(cashInput, { target: { value: '156.44' } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/₹0\.01/);

    // Case F: Cash greater than bill (₹200 -> change ₹43.55)
    fireEvent.change(cashInput, { target: { value: '200' } });
    expect(confirmBtn).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('₹43.55')).toBeInTheDocument();

    fireEvent.click(confirmBtn);
    expect(onConfirmPayment).toHaveBeenCalledTimes(1);
    expect(onConfirmPayment).toHaveBeenCalledWith('CASH', 20000, 4355);
  });

  it('4. UPI and Card flows are unaffected even if cash input was cleared or ₹0', () => {
    const onConfirmPayment = vi.fn();
    const order = createFractionalTestOrder();

    render(
      <PaymentPreviewDialog
        isOpen={true}
        order={order}
        onClose={vi.fn()}
        onConfirmPayment={onConfirmPayment}
      />
    );

    const cashInput = screen.getByLabelText(/Tendered Cash Amount/i);
    const confirmBtn = screen.getByRole('button', { name: /Confirm Payment Received/i });

    // Enter insufficient cash first
    fireEvent.change(cashInput, { target: { value: '0' } });
    expect(confirmBtn).toBeDisabled();

    // Switch to UPI -> immediately enabled and confirms cleanly without cash fields
    fireEvent.click(screen.getByRole('button', { name: /UPI/i }));
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);
    expect(onConfirmPayment).toHaveBeenLastCalledWith('UPI');

    // Switch to Card -> enabled and confirms cleanly without cash fields
    fireEvent.click(screen.getByRole('button', { name: /Card/i }));
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);
    expect(onConfirmPayment).toHaveBeenLastCalledWith('CARD');
  });

  it('5. Domain completeOrderPayment and server submitOrderAction reject insufficient/invalid cash while allowing exact, overpaid, UPI, and Card', async () => {
    const order = createFractionalTestOrder(); // 15645 paise

    expect(() => completeOrderPayment(order, 'CASH', 0, 0)).toThrow(/Insufficient cash/i);
    expect(() => completeOrderPayment(order, 'CASH', 15644, 0)).toThrow(/Insufficient cash/i);
    expect(() => completeOrderPayment(order, 'CASH', -100, 0)).toThrow(/non-negative integer/i);
    expect(() => completeOrderPayment(order, 'CASH', Number.NaN, 0)).toThrow(
      /non-negative integer/i
    );

    const completedExact = completeOrderPayment(order, 'CASH', 15645, 0);
    expect(completedExact.tenderedPaise).toBe(15645);
    expect(completedExact.changePaise).toBe(0);

    const completedOver = completeOrderPayment(order, 'CASH', 20000, 999999);
    // Change is recalculated deterministically in integer paise (20000 - 15645 = 4355)
    expect(completedOver.tenderedPaise).toBe(20000);
    expect(completedOver.changePaise).toBe(4355);

    // Server action rejects insufficient cash before calling RPC
    const lowCashRes = await submitOrderAction({
      order: completedExact,
      method: 'CASH',
      tenderedPaise: 10000,
      changePaise: 0,
    });
    expect(lowCashRes.success).toBe(false);
    expect(lowCashRes.error).toMatch(/Insufficient cash/i);
    expect(mockSupabaseRpc).not.toHaveBeenCalled();

    const zeroCashRes = await submitOrderAction({
      order: completedExact,
      method: 'CASH',
      tenderedPaise: 0,
      changePaise: 0,
    });
    expect(zeroCashRes.success).toBe(false);
    expect(zeroCashRes.error).toMatch(/Insufficient cash/i);
    expect(mockSupabaseRpc).not.toHaveBeenCalled();

    const nanCashRes = await submitOrderAction({
      order: completedExact,
      method: 'CASH',
      tenderedPaise: Number.NaN,
      changePaise: 0,
    });
    expect(nanCashRes.success).toBe(false);
    expect(nanCashRes.error).toMatch(/valid non-negative integer/i);
    expect(mockSupabaseRpc).not.toHaveBeenCalled();
  });
});
