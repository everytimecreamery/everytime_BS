import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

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
const mockGetOwnerBillingMonitoringAction = vi.fn();
const mockGetBillingSessionDetailsAction = vi.fn();
const mockReviewDelayedOfflineOrderAction = vi.fn();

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

vi.mock('@/utils/supabase/client', () => ({
  createClient: vi.fn(() => ({
    channel: vi.fn(() => ({
      on: vi.fn().mockReturnThis(),
      subscribe: vi.fn().mockReturnThis(),
    })),
    removeChannel: vi.fn(),
  })),
}));

vi.mock('@/app/actions/billing-sessions', async () => {
  const actual = await vi.importActual<typeof import('@/app/actions/billing-sessions')>(
    '@/app/actions/billing-sessions'
  );
  return {
    ...actual,
    getOwnerBillingMonitoringAction: (...args: unknown[]) =>
      mockGetOwnerBillingMonitoringAction(...args),
    getBillingSessionDetailsAction: (...args: unknown[]) =>
      mockGetBillingSessionDetailsAction(...args),
    reviewDelayedOfflineOrderAction: (...args: unknown[]) =>
      mockReviewDelayedOfflineOrderAction(...args),
  };
});

import {
  normalizeAndValidatePayments,
  normalizeUpiUtr,
  computeCheckoutBindingFingerprint,
} from '@/lib/pos/payments';
import {
  setLiveCheckoutToken,
  getValidLiveCheckoutToken,
  invalidateLiveCheckoutToken,
  clearAllLiveCheckoutTokens,
  getLiveCheckoutTokenCount,
} from '@/lib/pos/liveCheckoutTokenStore';
import {
  resolveBusinessDate,
  validateOwnerApprovalDateSelection,
} from '@/lib/business-day';
import {
  createNewPosOrder,
  addItemToOrder,
  completeOrderPayment,
  resetSessionTokenCounter,
  type PosOrder,
} from '@/lib/pos/order';
import {
  calculateHistoryRevenuePaise,
  isOrderFinalizedForReporting,
  isOrderInDateRange,
} from '@/lib/pos/orderHistory';
import {
  prepareLiveCheckoutAction,
  submitOrderAction,
  syncOfflineOrderAction,
  getFinalizedSalesSummaryAction,
} from '@/app/actions/orders';
import { PaymentPreviewDialog } from '@/components/staff/pos/PaymentPreviewDialog';
import { BillingMonitoringView } from '@/components/owner/BillingMonitoringView';

function buildSampleOrder(): PosOrder {
  let order = createNewPosOrder('T1-001', '2026-12-01T00:05:00+05:30');
  order = addItemToOrder(order, {
    productId: 'gelato-belgian-chocolate',
    productName: 'Belgian Chocolate',
    unitPricePaise: 14900,
    quantity: 1,
  });
  return order;
}

describe('Revision 6 — Application Logic, Token Store, Midnight IST, Owner Approval & Reporting Parity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllLiveCheckoutTokens();
    localStorage.clear();
    sessionStorage.clear();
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
  });

  afterEach(() => {
    clearAllLiveCheckoutTokens();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('1. Shared payment normalization validates single/split tenders, UPI UTRs, and changes fingerprint on any tamper', () => {
    // Reject UTR on CASH/CARD
    const badCash = normalizeAndValidatePayments(
      [{ method: 'CASH', amountPaise: 15645, upiUtr: '412345678901' }],
      undefined,
      15645
    );
    expect(badCash.valid).toBe(false);

    // Reject control characters and overly long UTR; accept valid UTR
    expect(normalizeUpiUtr('bad\u0007utr').valid).toBe(false);
    expect(normalizeUpiUtr('x'.repeat(101)).valid).toBe(false);
    expect(normalizeUpiUtr('412345678901').valid).toBe(true);

    // Valid split payment (sorted canonically regardless of input order)
    const splitA = normalizeAndValidatePayments(
      [
        { method: 'UPI', amountPaise: 5645, upiUtr: '  412345678901  ' },
        { method: 'CASH', amountPaise: 10000, upiUtr: null },
      ],
      undefined,
      15645
    );
    const splitB = normalizeAndValidatePayments(
      [
        { method: 'cash', amountPaise: 10000 },
        { method: 'upi', amountPaise: 5645, upiUtr: '412345678901' },
      ],
      undefined,
      15645
    );
    expect(splitA.valid).toBe(true);
    expect(splitB.valid).toBe(true);
    if (!splitA.valid || !splitB.valid) return;

    const baseCtx = {
      orderId: 'ord-1',
      terminalId: 'term-1',
      billingSessionId: 'sess-1',
      staffMemberId: 'sm-1',
      discountPercent: 0,
      subtotalPaise: 14900,
      totalPaise: 15645,
      items: [{ productId: 'p1', quantity: 1, unitPricePaise: 14900 }],
    };

    const fpA = computeCheckoutBindingFingerprint({ ...baseCtx, payments: splitA.payments });
    const fpB = computeCheckoutBindingFingerprint({ ...baseCtx, payments: splitB.payments });
    expect(fpA).toBe(fpB);

    // Changing UPI UTR changes fingerprint
    const splitDiffUtr = normalizeAndValidatePayments(
      [
        { method: 'cash', amountPaise: 10000 },
        { method: 'upi', amountPaise: 5645, upiUtr: '499999999999' },
      ],
      undefined,
      15645
    );
    expect(splitDiffUtr.valid).toBe(true);
    if (!splitDiffUtr.valid) return;
    const fpDiffUtr = computeCheckoutBindingFingerprint({
      ...baseCtx,
      payments: splitDiffUtr.payments,
    });
    expect(fpDiffUtr).not.toBe(fpA);

    // Changing split allocation changes fingerprint
    const splitDiffAmt = normalizeAndValidatePayments(
      [
        { method: 'cash', amountPaise: 9000 },
        { method: 'upi', amountPaise: 6645, upiUtr: '412345678901' },
      ],
      undefined,
      15645
    );
    expect(splitDiffAmt.valid).toBe(true);
    if (!splitDiffAmt.valid) return;
    expect(
      computeCheckoutBindingFingerprint({ ...baseCtx, payments: splitDiffAmt.payments })
    ).not.toBe(fpA);
  });

  it('2. In-memory-only live checkout token store NEVER writes to localStorage or sessionStorage and invalidates on fingerprint mismatch or expiry', () => {
    const now = 1_700_000_000_000;
    setLiveCheckoutToken({
      orderId: 'ord-mem-1',
      token: 'secret-live-token-123',
      payloadHash: 'hash-abc',
      fingerprint: 'fp-1',
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      billingSessionId: 'sess-1',
      terminalId: 'term-1',
    });

    // Zero persistence in Web Storage
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(getLiveCheckoutTokenCount()).toBe(1);

    // Valid retrieval with matching fingerprint
    expect(getValidLiveCheckoutToken('ord-mem-1', 'fp-1', now + 10_000)?.token).toBe(
      'secret-live-token-123'
    );

    // Mismatched fingerprint invalidates and returns null
    expect(getValidLiveCheckoutToken('ord-mem-1', 'fp-tampered', now + 10_000)).toBeNull();
    expect(getLiveCheckoutTokenCount()).toBe(0);

    // Expiry invalidates automatically
    setLiveCheckoutToken({
      orderId: 'ord-mem-2',
      token: 'secret-live-token-456',
      payloadHash: 'hash-def',
      fingerprint: 'fp-2',
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 1_000).toISOString(),
      billingSessionId: 'sess-1',
      terminalId: 'term-1',
    });
    expect(getValidLiveCheckoutToken('ord-mem-2', 'fp-2', now + 2_000)).toBeNull();

    // Explicit invalidation works
    setLiveCheckoutToken({
      orderId: 'ord-mem-3',
      token: 'secret-live-token-789',
      payloadHash: 'hash-ghi',
      fingerprint: 'fp-3',
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      billingSessionId: 'sess-1',
      terminalId: 'term-1',
    });
    invalidateLiveCheckoutToken('ord-mem-3');
    expect(getValidLiveCheckoutToken('ord-mem-3', 'fp-3', now)).toBeNull();
  });

  it('3. Resolves Midnight IST business date accurately and rejects arbitrary Owner approval dates', () => {
    expect(resolveBusinessDate('2026-11-30T23:59:59+05:30')).toBe('2026-11-30');
    expect(resolveBusinessDate('2026-12-01T00:00:00+05:30')).toBe('2026-12-01');
    expect(resolveBusinessDate('2026-12-01T01:30:00+05:30')).toBe('2026-12-01');
    expect(resolveBusinessDate('2026-12-01T03:59:59+05:30')).toBe('2026-12-01');

    // Strict two-choice owner approval date helper
    expect(
      validateOwnerApprovalDateSelection({
        choice: 'SERVER_RECEIVED_DATE',
        serverReceivedDate: '2026-12-02',
        claimedBusinessDate: '2026-12-01',
        claimedBusinessDateValid: true,
        explicitApprovedDate: '2026-11-15', // arbitrary date!
      }).valid
    ).toBe(false);

    expect(
      validateOwnerApprovalDateSelection({
        choice: 'CLAIMED_DATE',
        serverReceivedDate: '2026-12-02',
        claimedBusinessDate: '2026-11-01',
        claimedBusinessDateValid: false,
      }).valid
    ).toBe(false);

    const validClaimed = validateOwnerApprovalDateSelection({
      choice: 'CLAIMED_DATE',
      serverReceivedDate: '2026-12-02',
      claimedBusinessDate: '2026-12-01',
      claimedBusinessDateValid: true,
    });
    expect(validClaimed).toEqual({
      valid: true,
      choice: 'CLAIMED_DATE',
      resolvedDate: '2026-12-01',
    });
  });

  it('4. Server actions wire prepareLiveCheckoutAction, separate syncOfflineOrderAction from live tokens, and call finalized sales summary', async () => {
    const order = buildSampleOrder();

    mockSupabaseRpc.mockResolvedValueOnce({
      data: {
        live_checkout_token: 'live-tok-abc',
        payload_hash: 'sha256-hash',
        expires_at: '2026-12-01T00:10:00+05:30',
      },
      error: null,
    });

    const prepRes = await prepareLiveCheckoutAction({
      order,
      method: 'UPI',
      upiUtr: '412345678901',
      terminalId: 'term-1',
      billingSessionId: 'sess-1',
    });
    expect(prepRes.success).toBe(true);
    expect(mockSupabaseRpc).toHaveBeenCalledWith(
      'prepare_live_checkout',
      expect.objectContaining({
        p_order_id: order.id,
        p_payments: [{ method: 'upi', amount_paise: order.totalPaise, upi_utr: '412345678901' }],
      })
    );

    // Reject live token in OFFLINE_SYNC mode
    const badOffline = await submitOrderAction({
      order,
      method: 'CASH',
      tenderedPaise: order.totalPaise,
      changePaise: 0,
      liveCheckoutToken: 'live-tok-abc',
      submissionMode: 'OFFLINE_SYNC',
    });
    expect(badOffline.success).toBe(false);
    expect(badOffline.error).toMatch(/cannot carry a live checkout authorization token/i);

    // syncOfflineOrderAction always sends OFFLINE_SYNC with null liveCheckoutToken
    mockSupabaseRpc.mockResolvedValueOnce({
      data: { delayed_review: true, status: 'PENDING_OWNER_REVIEW', review_status: 'PENDING_REVIEW' },
      error: null,
    });
    const offlineSyncRes = await syncOfflineOrderAction({
      order,
      method: 'CASH',
      tenderedPaise: order.totalPaise,
      changePaise: 0,
    });
    expect(offlineSyncRes.success).toBe(true);
    expect(mockSupabaseRpc).toHaveBeenCalledWith(
      'complete_pos_checkout',
      expect.objectContaining({
        p_submission_mode: 'OFFLINE_SYNC',
        p_live_checkout_token: null,
      })
    );

    // Finalized sales summary action
    mockSupabaseRpc.mockResolvedValueOnce({
      data: { order_count: 3, total_sales_paise: 46935, pending_offline_review_count: 1 },
      error: null,
    });
    const sumRes = await getFinalizedSalesSummaryAction({
      startDate: '2026-12-01',
      endDate: '2026-12-01',
    });
    expect(sumRes.success).toBe(true);
    expect(sumRes.data.total_sales_paise).toBe(46935);
  });

  it('5. PaymentPreviewDialog notifies token invalidation on payment method, UPI UTR, and split changes', () => {
    const order = buildSampleOrder();
    const onPaymentDetailsChanged = vi.fn();
    const onConfirmPayment = vi.fn();

    render(
      <PaymentPreviewDialog
        isOpen={true}
        order={order}
        onClose={vi.fn()}
        onConfirmPayment={onConfirmPayment}
        onPaymentDetailsChanged={onPaymentDetailsChanged}
      />
    );

    // Switch to UPI -> invalidates token
    fireEvent.click(screen.getByRole('button', { name: /UPI/i }));
    expect(onPaymentDetailsChanged).toHaveBeenCalledTimes(1);

    // Enter UPI UTR -> invalidates token
    const utrInput = screen.getByLabelText(/UPI UTR/i);
    fireEvent.change(utrInput, { target: { value: '412345678901' } });
    expect(onPaymentDetailsChanged).toHaveBeenCalledTimes(2);

    // Confirm submits normalized UPI UTR
    fireEvent.click(screen.getByRole('button', { name: /Confirm Payment Received/i }));
    expect(onConfirmPayment).toHaveBeenCalledWith('UPI', undefined, undefined, {
      upiUtr: '412345678901',
    });

    // Toggle Split Payment -> invalidates token
    fireEvent.click(screen.getByRole('button', { name: /Split Payment/i }));
    expect(onPaymentDetailsChanged).toHaveBeenCalledTimes(3);
  });

  it('6. BillingMonitoringView renders strict two-choice Owner approval UI (no arbitrary date picker)', async () => {
    const delayedOrderValid = {
      id: 'd0000000-0000-4000-8000-000000000001',
      token: 'T1-PENDING',
      token_terminal: 'T1',
      token_seq: null,
      store_id: '00000000-0000-0000-0000-000000000001',
      store_name: 'Everytime Creamery',
      terminal_id: '00000000-0000-0000-0000-000000000002',
      terminal_number: '01',
      device_name: 'Counter Terminal #01',
      billing_session_id: '55555555-5555-5555-5555-555555555551',
      session_started_at: '2026-12-01T10:00:00+05:30',
      session_stopped_at: '2026-12-01T22:00:00+05:30',
      session_status: 'STOPPED',
      cashier_id: '22222222-2222-2222-2222-222222222222',
      cashier_profile_name: 'Counter Staff',
      staff_member_id: null,
      staff_member_name: 'Counter Staff',
      cashier_code: 'CS-01',
      subtotal_paise: 14900,
      discount_paise: 0,
      discount_percent: 0,
      discount_type: null,
      discount_reason: null,
      tax_paise: 745,
      cgst_paise: 373,
      sgst_paise: 372,
      total_paise: 15645,
      items: [
        {
          menu_item_id: 'gelato-belgian-chocolate',
          product_name: 'Belgian Chocolate',
          variant_label: null,
          addon_label: null,
          quantity: 1,
          unit_price_paise: 14900,
          addon_price_paise: 0,
          total_price_paise: 14900,
        },
      ],
      payments: [{ method: 'cash' as const, amount_paise: 15645, upi_utr: null }],
      client_completed_at: '2026-12-01T21:55:00+05:30',
      client_timestamp_untrusted: true,
      server_received_at: '2026-12-02T09:00:00+05:30',
      server_received_date: '2026-12-02',
      claimed_business_date: '2026-12-01',
      claimed_business_date_valid: true,
      approved_business_date_choice: null,
      approved_business_date: null,
      queue_reason_code: 'OFFLINE_SYNC_REQUIRES_REVIEW',
      business_date: '2026-12-02',
      review_status: 'PENDING_REVIEW' as const,
      reviewed_by: null,
      reviewed_by_name: null,
      reviewed_at: null,
      rejection_reason: null,
      approved_order_id: null,
      events: [],
    };

    const delayedOrderInvalidClaimed = {
      ...delayedOrderValid,
      id: 'd0000000-0000-4000-8000-000000000002',
      claimed_business_date: '2026-10-01',
      claimed_business_date_valid: false,
    };

    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: {
        server_now: '2026-12-02T09:05:00+05:30',
        terminals: [],
        active_sessions: [],
        historical_sessions: [],
        recent_events: [],
        delayed_offline_orders: [delayedOrderValid, delayedOrderInvalidClaimed],
        pending_delayed_review_count: 2,
      },
    });
    mockReviewDelayedOfflineOrderAction.mockResolvedValue({
      success: true,
      data: { review_status: 'APPROVED' },
    });

    const { container } = render(
      <BillingMonitoringView enableSse={false} pollIntervalMs={0} />
    );

    await waitFor(() => {
      expect(screen.getAllByText(/Strict Two-Choice Policy/i).length).toBeGreaterThan(0);
    });

    // Ensure NO arbitrary <input type="date"> exists in the delayed review section
    const reviewSection = screen.getByLabelText('Delayed Offline Orders Review');
    expect(reviewSection.querySelectorAll('input[type="date"]').length).toBe(0);

    // Order 1 has validated claimed date -> owner can select CLAIMED_DATE and approve
    const radiosOrder1 = container.querySelectorAll<HTMLInputElement>(
      `input[name="approval-date-choice-${delayedOrderValid.id}"]`
    );
    expect(radiosOrder1.length).toBe(2);
    expect(radiosOrder1[1].disabled).toBe(false);
    fireEvent.click(radiosOrder1[1]);

    fireEvent.click(
      screen.getByRole('button', { name: `Approve delayed order ${delayedOrderValid.id}` })
    );

    await waitFor(() => {
      expect(mockReviewDelayedOfflineOrderAction).toHaveBeenCalledWith({
        delayedOrderId: delayedOrderValid.id,
        decision: 'APPROVED',
        approvalDateChoice: 'CLAIMED_DATE',
        approvedBusinessDate: '2026-12-01',
      });
    });

    // Order 2 has invalid claimed date -> CLAIMED_DATE radio is strictly disabled
    const radiosOrder2 = container.querySelectorAll<HTMLInputElement>(
      `input[name="approval-date-choice-${delayedOrderInvalidClaimed.id}"]`
    );
    expect(radiosOrder2[0].checked).toBe(true);
    expect(radiosOrder2[1].disabled).toBe(true);
  });

  it('7. Order history excludes pending/rejected offline orders from finalized sales totals and filters by Midnight IST date', () => {
    const base = buildSampleOrder();
    const finalizedToday: PosOrder = {
      ...completeOrderPayment(base, 'CASH', base.totalPaise, 0, '2026-12-01T00:15:00+05:30'),
      syncStatus: 'SYNCED',
    };
    const pendingReviewToday: PosOrder = {
      ...completeOrderPayment(
        buildSampleOrder(),
        'UPI',
        undefined,
        undefined,
        '2026-12-01T00:30:00+05:30'
      ),
      syncStatus: 'PENDING_OWNER_REVIEW',
    };
    const rejectedToday: PosOrder = {
      ...completeOrderPayment(
        buildSampleOrder(),
        'CARD',
        undefined,
        undefined,
        '2026-12-01T01:00:00+05:30'
      ),
      syncStatus: 'REJECTED',
    };
    const previousDayBeforeMidnight: PosOrder = {
      ...completeOrderPayment(
        buildSampleOrder(),
        'CASH',
        base.totalPaise,
        0,
        '2026-11-30T23:55:00+05:30'
      ),
      syncStatus: 'SYNCED',
    };

    expect(isOrderFinalizedForReporting(finalizedToday)).toBe(true);
    expect(isOrderFinalizedForReporting(pendingReviewToday)).toBe(false);
    expect(isOrderFinalizedForReporting(rejectedToday)).toBe(false);
    expect(isOrderFinalizedForReporting({ ...finalizedToday, syncStatus: undefined })).toBe(false);
    expect(isOrderFinalizedForReporting({ ...finalizedToday, syncStatus: 'LOCAL_ONLY' })).toBe(false);
    expect(
      isOrderFinalizedForReporting({
        ...finalizedToday,
        id: 'ord_8_f96hg',
        syncStatus: 'LEGACY_LOCAL_ONLY',
      })
    ).toBe(false);

    // Total excludes pendingReviewToday & rejectedToday
    expect(
      calculateHistoryRevenuePaise([finalizedToday, pendingReviewToday, rejectedToday])
    ).toBe(finalizedToday.totalPaise);

    // Midnight IST date filtering: 00:15 AM IST Dec 1 is 'today', 23:55 PM IST Nov 30 is 'yesterday'
    const refDec1 = new Date('2026-12-01T02:00:00+05:30');
    expect(isOrderInDateRange(finalizedToday, 'today', undefined, undefined, refDec1)).toBe(true);
    expect(
      isOrderInDateRange(previousDayBeforeMidnight, 'today', undefined, undefined, refDec1)
    ).toBe(false);
    expect(
      isOrderInDateRange(previousDayBeforeMidnight, 'yesterday', undefined, undefined, refDec1)
    ).toBe(true);
  });

  it('8. Disables Queue Offline when UPI UTR or split-payment validation fails and blocks offline callback execution', () => {
    const sampleOrder = buildSampleOrder();
    const onQueueOffline = vi.fn();

    render(
      <PaymentPreviewDialog
        isOpen={true}
        order={sampleOrder}
        onClose={vi.fn()}
        onConfirmPayment={vi.fn()}
        onQueueOffline={onQueueOffline}
        checkoutError={{
          kind: 'network',
          title: 'Network Error',
          message: 'Connection lost during live checkout.',
        }}
      />
    );

    const queueBtn = screen.getByRole('button', { name: /Queue Offline & Continue/i });
    expect(queueBtn).toBeEnabled();

    // Switch to UPI with invalid UTR (control character)
    fireEvent.click(screen.getByRole('button', { name: /^UPI$/i }));
    const utrInput = screen.getByLabelText(/UPI UTR \/ Reference/i);
    fireEvent.change(utrInput, { target: { value: 'BAD\u0007UTR' } });

    expect(queueBtn).toBeDisabled();
    fireEvent.click(queueBtn);
    expect(onQueueOffline).not.toHaveBeenCalled();

    // Fix UPI UTR -> Queue Offline re-enables
    fireEvent.change(utrInput, { target: { value: '412345678901' } });
    expect(queueBtn).toBeEnabled();

    // Switch to Split Payment with identical first/second methods -> Queue Offline disabled
    fireEvent.click(screen.getByRole('button', { name: /Split Payment/i }));
    const firstMethodSelect = screen.getByLabelText(/First Tender/i);
    const secondMethodSelect = screen.getByLabelText(/Second Tender/i);
    fireEvent.change(firstMethodSelect, { target: { value: 'CASH' } });
    fireEvent.change(secondMethodSelect, { target: { value: 'CASH' } });

    expect(queueBtn).toBeDisabled();
    fireEvent.click(queueBtn);
    expect(onQueueOffline).not.toHaveBeenCalled();
  });

  it('9. Enforces symmetric split cash tendered validation across Confirm, Queue Offline, and completeOrderPayment', () => {
    const sampleOrder = buildSampleOrder();
    const onConfirmPayment = vi.fn();
    const onQueueOffline = vi.fn();

    render(
      <PaymentPreviewDialog
        isOpen={true}
        order={sampleOrder}
        onClose={vi.fn()}
        onConfirmPayment={onConfirmPayment}
        onQueueOffline={onQueueOffline}
        checkoutError={{
          kind: 'network',
          title: 'Network Error',
          message: 'Connection lost during live checkout.',
        }}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Split Payment/i }));
    const firstAmountInput = screen.getByLabelText(/First Amount/i);
    fireEvent.change(firstAmountInput, { target: { value: '100' } });

    const confirmBtn = screen.getByRole('button', { name: /Retry Confirmation|Confirm Payment Received/i });
    const queueBtn = screen.getByRole('button', { name: /Queue Offline & Continue/i });
    const splitCashInput = screen.getByLabelText(/Cash Tendered \(₹\)/i) as HTMLInputElement;

    expect(splitCashInput.value).toBe('100');
    expect(confirmBtn).toBeEnabled();
    expect(queueBtn).toBeEnabled();

    // Insufficient cash tendered for the ₹100 cash split leg disables both Confirm and Queue Offline
    fireEvent.change(splitCashInput, { target: { value: '80' } });
    expect(confirmBtn).toBeDisabled();
    expect(queueBtn).toBeDisabled();

    // Over-tendered cash calculates change due and forwards symmetrically to both handlers
    fireEvent.change(splitCashInput, { target: { value: '150' } });
    expect(confirmBtn).toBeEnabled();
    expect(queueBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    expect(onConfirmPayment).toHaveBeenCalledWith(
      'CASH',
      15000,
      5000,
      expect.objectContaining({
        payments: [
          { method: 'CASH', amountPaise: 10000, upiUtr: null },
          { method: 'UPI', amountPaise: 5645, upiUtr: null },
        ],
      })
    );

    fireEvent.click(queueBtn);
    expect(onQueueOffline).toHaveBeenCalledWith(
      'CASH',
      15000,
      5000,
      expect.objectContaining({
        payments: [
          { method: 'CASH', amountPaise: 10000, upiUtr: null },
          { method: 'UPI', amountPaise: 5645, upiUtr: null },
        ],
      })
    );

    // completeOrderPayment ignores fallback CASH method when split legs are strictly cashless
    const cashlessSplit = completeOrderPayment(
      sampleOrder,
      'CASH',
      undefined,
      undefined,
      undefined,
      {
        payments: [
          { method: 'upi', amountPaise: 5645, upiUtr: '412345678901' },
          { method: 'card', amountPaise: 10000, upiUtr: null },
        ],
      }
    );
    expect(cashlessSplit.tenderedPaise).toBeUndefined();
    expect(cashlessSplit.changePaise).toBeUndefined();

    // completeOrderPayment rejects split cash tendered below the cash leg
    expect(() =>
      completeOrderPayment(sampleOrder, 'UPI', 8000, 0, undefined, {
        payments: [
          { method: 'cash', amountPaise: 10000, upiUtr: null },
          { method: 'upi', amountPaise: 5645, upiUtr: '412345678901' },
        ],
      })
    ).toThrow(/Insufficient cash tendered/i);
  });
});
