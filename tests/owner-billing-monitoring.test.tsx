import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { NextRequest } from 'next/server';

const mockGetOwnerBillingMonitoringAction = vi.fn();
const mockGetBillingSessionDetailsAction = vi.fn();
const mockReviewDelayedOfflineOrderAction = vi.fn();
const mockEnsureActiveBillingSessionAction = vi.fn();
const mockStartBillingSessionAction = vi.fn();

vi.mock('@/app/actions/billing-sessions', () => ({
  getOwnerBillingMonitoringAction: (...args: any[]) =>
    mockGetOwnerBillingMonitoringAction(...args),
  getBillingSessionDetailsAction: (...args: any[]) =>
    mockGetBillingSessionDetailsAction(...args),
  reviewDelayedOfflineOrderAction: (...args: unknown[]) =>
    mockReviewDelayedOfflineOrderAction(...args),
  ensureActiveBillingSessionAction: (...args: unknown[]) =>
    mockEnsureActiveBillingSessionAction(...args),
  startBillingSessionAction: (...args: unknown[]) =>
    mockStartBillingSessionAction(...args),
}));

const mockChannelOn = vi.fn();
const mockChannelSubscribe = vi.fn();
const mockChannel = vi.fn(() => {
  const ch = {
    on: mockChannelOn,
    subscribe: mockChannelSubscribe,
  };
  mockChannelOn.mockReturnValue(ch);
  mockChannelSubscribe.mockReturnValue(ch);
  return ch;
});

vi.mock('@/utils/supabase/client', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      if (table === 'orders') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                order: vi.fn().mockResolvedValue({ data: [], error: null }),
              })),
            })),
          })),
        };
      }
      if (table === 'terminals') {
        return {
          select: vi.fn().mockResolvedValue({
            data: [
              {
                id: '00000000-0000-0000-0000-000000000002',
                terminal_number: '01',
                device_name: 'Counter Terminal #01',
                last_synced_at: new Date().toISOString(),
              },
            ],
            error: null,
          }),
        };
      }
      return { select: vi.fn().mockResolvedValue({ data: [], error: null }) };
    }),
    channel: mockChannel,
    removeChannel: vi.fn(),
  })),
}));

import { BillingMonitoringView } from '@/components/owner/BillingMonitoringView';
import { OwnerSectionView } from '@/components/owner/OwnerSectionView';
import { GET as billingStreamGET } from '@/app/api/owner/billing-stream/route';
import { createClient } from '@/utils/supabase/client';

const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
const TERMINAL_2_ID = '00000000-0000-0000-0000-000000000022';
const SESSION_ACTIVE_ID = '55555555-5555-5555-5555-555555555551';
const SESSION_STOPPED_ID = '55555555-5555-5555-5555-555555555550';

const activeSessionSummary = {
  session_id: SESSION_ACTIVE_ID,
  store_id: STORE_1_ID,
  store_name: 'Everytime Creamery - Flagship',
  terminal_id: TERMINAL_1_ID,
  terminal_number: '01',
  device_name: 'Counter Terminal #01',
  staff_member_id: '44444444-4444-4444-4444-444444444441',
  staff_member_name: 'Rohan Sharma',
  cashier_code: 'ROHAN-01',
  started_at: '2026-11-28T11:00:00.000Z',
  stopped_at: null,
  started_by: '22222222-2222-2222-2222-222222222222',
  started_by_name: 'Staff Alex',
  stopped_by: null,
  stopped_by_name: null,
  status: 'ACTIVE' as const,
  stop_reason: null,
  duration_seconds: 3600,
  order_count: 2,
  subtotal_paise: 37700,
  discount_paise: 1980,
  tax_paise: 1786,
  cgst_paise: 893,
  sgst_paise: 893,
  sales_total_paise: 37506,
  cash_paise: 18795,
  upi_paise: 18711,
  card_paise: 0,
  latest_order_staff_member_id: '44444444-4444-4444-4444-444444444443',
  latest_order_cashier_name: 'Karan Mehta',
  latest_order_cashier_code: 'KARAN-03',
};

const stoppedSessionSummary = {
  session_id: SESSION_STOPPED_ID,
  store_id: STORE_1_ID,
  store_name: 'Everytime Creamery - Flagship',
  terminal_id: TERMINAL_2_ID,
  terminal_number: '02',
  device_name: 'Counter Terminal #02',
  staff_member_id: '44444444-4444-4444-4444-444444444443',
  staff_member_name: 'Karan Mehta',
  cashier_code: 'KARAN-03',
  started_at: '2026-11-27T11:00:00.000Z',
  stopped_at: '2026-11-27T18:00:00.000Z',
  started_by: '22222222-2222-2222-2222-222222222222',
  started_by_name: 'Staff Alex',
  stopped_by: '22222222-2222-2222-2222-222222222222',
  stopped_by_name: 'Staff Alex',
  status: 'STOPPED' as const,
  stop_reason: 'Evening shift handoff',
  duration_seconds: 25200,
  order_count: 8,
  subtotal_paise: 120000,
  discount_paise: 0,
  tax_paise: 6000,
  cgst_paise: 3000,
  sgst_paise: 3000,
  sales_total_paise: 126000,
  cash_paise: 50000,
  upi_paise: 76000,
  card_paise: 0,
};

const initialMonitoringPayload = {
  server_now: '2026-11-28T12:00:00.000Z',
  terminals: [
    {
      store_id: STORE_1_ID,
      store_name: 'Everytime Creamery - Flagship',
      terminal_id: TERMINAL_1_ID,
      terminal_number: '01',
      device_name: 'Counter Terminal #01',
      billing_active: true,
      status: 'ON' as const,
      active_session: activeSessionSummary,
      last_session: null,
      last_event: {
        id: 'ev-1',
        session_id: SESSION_ACTIVE_ID,
        store_id: STORE_1_ID,
        store_name: 'Everytime Creamery - Flagship',
        terminal_id: TERMINAL_1_ID,
        terminal_number: '01',
        device_name: 'Counter Terminal #01',
        event_type: 'SESSION_STARTED' as const,
        actor_id: '22222222-2222-2222-2222-222222222222',
        actor_name: 'Staff Alex',
        staff_member_id: '44444444-4444-4444-4444-444444444441',
        staff_member_name: 'Rohan Sharma',
        cashier_code: 'ROHAN-01',
        reason: null,
        metadata: {},
        created_at: '2026-11-28T11:00:00.000Z',
      },
    },
    {
      store_id: STORE_1_ID,
      store_name: 'Everytime Creamery - Flagship',
      terminal_id: TERMINAL_2_ID,
      terminal_number: '02',
      device_name: 'Counter Terminal #02',
      billing_active: false,
      status: 'OFF' as const,
      active_session: null,
      last_session: stoppedSessionSummary,
      last_event: {
        id: 'ev-2',
        session_id: SESSION_STOPPED_ID,
        store_id: STORE_1_ID,
        store_name: 'Everytime Creamery - Flagship',
        terminal_id: TERMINAL_2_ID,
        terminal_number: '02',
        device_name: 'Counter Terminal #02',
        event_type: 'SESSION_STOPPED' as const,
        actor_id: '22222222-2222-2222-2222-222222222222',
        actor_name: 'Staff Alex',
        staff_member_id: '44444444-4444-4444-4444-444444444443',
        staff_member_name: 'Karan Mehta',
        cashier_code: 'KARAN-03',
        reason: 'Evening shift handoff',
        metadata: {},
        created_at: '2026-11-27T18:00:00.000Z',
      },
    },
  ],
  active_sessions: [activeSessionSummary],
  historical_sessions: [activeSessionSummary, stoppedSessionSummary],
  recent_events: [
    {
      id: 'ev-1',
      session_id: SESSION_ACTIVE_ID,
      store_id: STORE_1_ID,
      store_name: 'Everytime Creamery - Flagship',
      terminal_id: TERMINAL_1_ID,
      terminal_number: '01',
      device_name: 'Counter Terminal #01',
      event_type: 'SESSION_STARTED' as const,
      actor_id: '22222222-2222-2222-2222-222222222222',
      actor_name: 'Staff Alex',
      staff_member_id: '44444444-4444-4444-4444-444444444441',
      staff_member_name: 'Rohan Sharma',
      cashier_code: 'ROHAN-01',
      reason: null,
      metadata: {},
      created_at: '2026-11-28T11:00:00.000Z',
    },
    {
      id: 'ev-2',
      session_id: SESSION_STOPPED_ID,
      store_id: STORE_1_ID,
      store_name: 'Everytime Creamery - Flagship',
      terminal_id: TERMINAL_2_ID,
      terminal_number: '02',
      device_name: 'Counter Terminal #02',
      event_type: 'SESSION_STOPPED' as const,
      actor_id: '22222222-2222-2222-2222-222222222222',
      actor_name: 'Staff Alex',
      staff_member_id: '44444444-4444-4444-4444-444444444443',
      staff_member_name: 'Karan Mehta',
      cashier_code: 'KARAN-03',
      reason: 'Evening shift handoff',
      metadata: {},
      created_at: '2026-11-27T18:00:00.000Z',
    },
  ],
};

describe('Owner Portal Live Billing Monitoring, Detailed Reports & SSE/Polling Fallback (Stages E & F)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('1. Displays live store/terminal ON/OFF cards, staff member attribution, sales totals, and start/stop event log', async () => {
    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: initialMonitoringPayload,
    });

    render(<BillingMonitoringView enableSse={false} pollIntervalMs={0} />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });
    expect(screen.getByText('BILLING OFF')).toBeInTheDocument();

    // Terminal 1 active card details
    const term1Card = screen.getByLabelText(
      /Everytime Creamery - Flagship Terminal #01/i
    );
    expect(within(term1Card).getByText('Rohan Sharma')).toBeInTheDocument();
    expect(within(term1Card).getByText('ROHAN-01')).toBeInTheDocument();
    expect(within(term1Card).getByText('₹375.06')).toBeInTheDocument();

    // Terminal 2 stopped card details
    const term2Card = screen.getByLabelText(
      /Everytime Creamery - Flagship Terminal #02/i
    );
    expect(
      within(term2Card).getAllByText(/Evening shift handoff/i).length
    ).toBeGreaterThanOrEqual(1);

    // Filter sessions table
    fireEvent.click(screen.getByRole('button', { name: /Active Only/i }));
    const historySection = screen.getByLabelText('Billing Sessions History');
    expect(within(historySection).getByText('Rohan Sharma')).toBeInTheDocument();
    expect(
      within(historySection).queryByText('Karan Mehta')
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: /Historical \(Stopped\)/i })
    );
    expect(within(historySection).getByText('Karan Mehta')).toBeInTheDocument();
  });

  it('2. Opens detailed session inspection modal with every order, item, variant, add-on, discount, GST split, payment, and cashier', async () => {
    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: initialMonitoringPayload,
    });

    mockGetBillingSessionDetailsAction.mockResolvedValue({
      success: true,
      data: {
        server_now: '2026-11-28T12:05:00.000Z',
        session: activeSessionSummary,
        orders: [
          {
            id: 'ord-101',
            token: 'T1-001',
            token_terminal: 'T1',
            token_seq: 1,
            status: 'COMPLETED',
            store_id: STORE_1_ID,
            terminal_id: TERMINAL_1_ID,
            billing_session_id: SESSION_ACTIVE_ID,
            cashier_id: '22222222-2222-2222-2222-222222222222',
            cashier_profile_name: 'Staff Alex',
            staff_member_id: '44444444-4444-4444-4444-444444444441',
            staff_member_name: 'Rohan Sharma',
            cashier_code: 'ROHAN-01',
            subtotal_paise: 19800,
            discount_paise: 1980,
            discount_type: 'PERCENTAGE',
            discount_reason: '10% promo',
            tax_paise: 891,
            cgst_paise: 445,
            sgst_paise: 446,
            total_paise: 18711,
            total_quantity: 2,
            client_completed_at: '2026-11-28T11:20:00.000Z',
            server_received_at: '2026-11-28T11:20:01.000Z',
            business_date: '2026-11-28',
            items: [
              {
                id: 'line-1',
                menu_item_id: 'gelato-madagascar-vanilla',
                product_name: 'Madagascar Vanilla',
                variant_label: '85ml',
                addon_label: 'Wafer Cone',
                quantity: 2,
                unit_price_paise: 8900,
                addon_price_paise: 1000,
                effective_unit_price_paise: 9900,
                total_price_paise: 19800,
              },
            ],
            payments: [
              {
                id: 'pay-1',
                method: 'upi',
                amount_paise: 18711,
                upi_utr: 'UTR99887766',
                created_at: '2026-11-28T11:20:00.000Z',
              },
            ],
          },
        ],
        events: initialMonitoringPayload.recent_events.slice(0, 1),
      },
    });

    render(<BillingMonitoringView enableSse={false} pollIntervalMs={0} />);

    await waitFor(() => {
      expect(
        screen.getByRole('button', {
          name: /Inspect active session for Terminal #01/i,
        })
      ).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole('button', {
        name: /Inspect active session for Terminal #01/i,
      })
    );

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => {
      expect(within(dialog).getByText('Order T1-001')).toBeInTheDocument();
    });

    expect(within(dialog).getByText('Madagascar Vanilla')).toBeInTheDocument();
    expect(within(dialog).getByText('85ml')).toBeInTheDocument();
    expect(within(dialog).getByText('+ Wafer Cone')).toBeInTheDocument();
    expect(within(dialog).getByText(/UTR: UTR99887766/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/CGST ₹4\.45 \+ SGST ₹4\.46/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Total: ₹187\.11/i)).toBeInTheDocument();
  });

  it('3. Delivers instant live notifications via automatic polling fallback when billing starts, stops, or orders complete', async () => {
    // 1st snapshot: Terminal 2 is OFF, Terminal 1 has 2 orders
    mockGetOwnerBillingMonitoringAction.mockResolvedValueOnce({
      success: true,
      data: initialMonitoringPayload,
    });

    // 2nd snapshot: Terminal 2 starts billing, Terminal 1 completes a new order (3 orders)
    const updatedPayload = {
      ...initialMonitoringPayload,
      server_now: '2026-11-28T12:01:00.000Z',
      terminals: [
        {
          ...initialMonitoringPayload.terminals[0],
          active_session: {
            ...activeSessionSummary,
            order_count: 3,
            sales_total_paise: 47901,
          },
        },
        {
          ...initialMonitoringPayload.terminals[1],
          billing_active: true,
          status: 'ON' as const,
          active_session: {
            ...stoppedSessionSummary,
            session_id: '55555555-5555-5555-5555-555555555599',
            status: 'ACTIVE' as const,
            started_at: '2026-11-28T12:01:00.000Z',
            stopped_at: null,
            order_count: 0,
            sales_total_paise: 0,
          },
        },
      ],
    };

    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: updatedPayload,
    });

    render(<BillingMonitoringView enableSse={false} pollIntervalMs={80} />);

    await waitFor(() => {
      expect(screen.getByText('BILLING OFF')).toBeInTheDocument();
    });

    // Wait for polling interval to trigger and update UI + notifications without manual refresh
    await waitFor(
      () => {
        const notifRegion = screen.getByLabelText('Live Billing Notifications');
        expect(notifRegion).toHaveTextContent(
          /Billing STARTED on Everytime Creamery - Flagship · Terminal #02 by Karan Mehta/i
        );
        expect(notifRegion).toHaveTextContent(
          /1 new order\(s\) completed on Everytime Creamery - Flagship · Terminal #01/i
        );
      },
      { timeout: 2000 }
    );

    expect(screen.queryByText('BILLING OFF')).not.toBeInTheDocument();
  });

  it('4. BFF / SSE endpoint enforces Owner RBAC and supports snapshot and event-stream modes', async () => {
    // Forbidden for non-owner
    mockGetOwnerBillingMonitoringAction.mockResolvedValueOnce({
      success: false,
      error: 'Forbidden: your role does not have permission to perform this operation.',
    });

    const forbiddenReq = new NextRequest(
      'http://localhost:3000/api/owner/billing-stream?mode=snapshot'
    );
    const forbiddenRes = await billingStreamGET(forbiddenReq);
    expect(forbiddenRes.status).toBe(403);

    // Authorized owner snapshot
    mockGetOwnerBillingMonitoringAction.mockResolvedValueOnce({
      success: true,
      data: initialMonitoringPayload,
    });

    const snapReq = new NextRequest(
      'http://localhost:3000/api/owner/billing-stream?mode=snapshot'
    );
    const snapRes = await billingStreamGET(snapReq);
    expect(snapRes.status).toBe(200);
    const json = await snapRes.json();
    expect(json.success).toBe(true);
    expect(json.data.terminals).toHaveLength(2);
  });

  it('5. Owner Dashboard replaces hardcoded Alex M. / Terminal #01 Active placeholders with live terminal status, session starter, and latest order cashier attribution', async () => {
    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: initialMonitoringPayload,
    });

    render(<OwnerSectionView sectionId="dashboard" />);

    const attributionCard = await screen.findByLabelText(
      'Live Terminal Billing and Session Attribution'
    );

    await waitFor(() => {
      expect(within(attributionCard).getByText('Billing ON')).toBeInTheDocument();
    });

    // Shows actual terminal number and device name
    expect(
      within(attributionCard).getByText(/Terminal #01 · Counter Terminal #01/i)
    ).toBeInTheDocument();

    // Accurately distinguishes Session Starter (Rohan Sharma) from Latest Order Cashier (Karan Mehta)
    expect(within(attributionCard).getByText(/Session Starter:/i)).toBeInTheDocument();
    expect(
      within(attributionCard).getByText(/Rohan Sharma \(ROHAN-01\)/i)
    ).toBeInTheDocument();
    expect(within(attributionCard).getByText(/Order Cashier:/i)).toBeInTheDocument();
    expect(
      within(attributionCard).getByText(/Karan Mehta \(KARAN-03\)/i)
    ).toBeInTheDocument();

    // No hardcoded placeholders remain
    expect(screen.queryByText('Alex M.')).not.toBeInTheDocument();
    expect(screen.queryByText('Terminal #01 Active')).not.toBeInTheDocument();
  });

  it('6. Owner Dashboard displays Billing OFF and last session starter when billing is stopped across terminals', async () => {
    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: {
        ...initialMonitoringPayload,
        terminals: [
          {
            ...initialMonitoringPayload.terminals[0],
            billing_active: false,
            status: 'OFF' as const,
            active_session: null,
            last_session: stoppedSessionSummary,
          },
        ],
        active_sessions: [],
      },
    });

    render(<OwnerSectionView sectionId="dashboard" />);

    const attributionCard = await screen.findByLabelText(
      'Live Terminal Billing and Session Attribution'
    );

    await waitFor(() => {
      expect(
        within(attributionCard).getByText('Billing OFF — Counter checkout disabled')
      ).toBeInTheDocument();
    });

    expect(
      within(attributionCard).getByText(/Last Session Starter: Karan Mehta/i)
    ).toBeInTheDocument();
    expect(screen.queryByText('Alex M.')).not.toBeInTheDocument();
    expect(screen.queryByText('Terminal #01 Active')).not.toBeInTheDocument();
  });

  it('7. Displays Delayed Offline Order Review section with untrusted client timestamp warning, and supports Owner Approve and Reject with mandatory rejection reason', async () => {
    const delayedOrderPending = {
      id: 'b0000000-0000-0000-0000-000000000077',
      token: 'T2-009',
      token_terminal: 'T2',
      token_seq: 9,
      store_id: STORE_1_ID,
      store_name: 'Everytime Creamery - Flagship',
      terminal_id: TERMINAL_2_ID,
      terminal_number: '02',
      device_name: 'Counter Terminal #02',
      billing_session_id: SESSION_STOPPED_ID,
      session_started_at: '2026-11-27T11:00:00.000Z',
      session_stopped_at: '2026-11-27T18:00:00.000Z',
      session_status: 'STOPPED' as const,
      cashier_id: '22222222-2222-2222-2222-222222222222',
      cashier_profile_name: 'Staff Alex',
      staff_member_id: '44444444-4444-4444-4444-444444444443',
      staff_member_name: 'Karan Mehta',
      cashier_code: 'KARAN-03',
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
          menu_item_id: 'sundae-hot-choc-fudge',
          product_name: 'Hot Chocolate Fudge',
          variant_label: null,
          addon_label: null,
          quantity: 1,
          unit_price_paise: 14900,
          addon_price_paise: 0,
          total_price_paise: 14900,
        },
      ],
      payments: [
        {
          method: 'upi' as const,
          amount_paise: 15645,
          upi_utr: 'UTR-DELAY-77',
        },
      ],
      client_completed_at: '2026-11-27T17:45:00.000Z',
      client_timestamp_untrusted: true,
      server_received_at: '2026-11-27T19:10:00.000Z',
      business_date: '2026-11-27',
      review_status: 'PENDING_REVIEW' as const,
      reviewed_by: null,
      reviewed_by_name: null,
      reviewed_at: null,
      rejection_reason: null,
      approved_order_id: null,
      events: [],
    };

    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: {
        ...initialMonitoringPayload,
        delayed_offline_orders: [delayedOrderPending],
        pending_delayed_review_count: 1,
      },
    });

    render(<BillingMonitoringView enableSse={false} pollIntervalMs={0} />);

    const reviewSection = await screen.findByLabelText(
      'Delayed Offline Orders Review'
    );
    expect(
      within(reviewSection).getByText('1 Pending Review')
    ).toBeInTheDocument();

    // Explicit untrusted client timestamp security warning
    expect(
      within(reviewSection).getByText(
        /Security Warning — Client Completion Timestamp Is Unverified & Untrusted/i
      )
    ).toBeInTheDocument();

    // Displays Order ID, original billing session, original terminal, original cashier, and payment details
    expect(
      within(reviewSection).getByText(
        /Order ID: b0000000-0000-0000-0000-000000000077/i
      )
    ).toBeInTheDocument();
    expect(
      within(reviewSection).getByText(SESSION_STOPPED_ID)
    ).toBeInTheDocument();
    expect(
      within(reviewSection).getByText(/Karan Mehta \(KARAN-03\)/i)
    ).toBeInTheDocument();
    expect(
      within(reviewSection).getByText(/UTR: UTR-DELAY-77/i)
    ).toBeInTheDocument();

    // Reject requires a mandatory reason
    fireEvent.click(
      within(reviewSection).getByRole('button', {
        name: /Reject delayed order b0000000-0000-0000-0000-000000000077/i,
      })
    );
    fireEvent.click(
      within(reviewSection).getByRole('button', { name: /Confirm Rejection/i })
    );
    expect(
      within(reviewSection).getByText(
        /A rejection reason is required when rejecting a delayed offline order/i
      )
    ).toBeInTheDocument();
    expect(mockReviewDelayedOfflineOrderAction).not.toHaveBeenCalled();

    // Cancel rejection and click Approve Order
    fireEvent.click(
      within(reviewSection).getByRole('button', { name: /Cancel/i })
    );
    mockReviewDelayedOfflineOrderAction.mockResolvedValueOnce({
      success: true,
      data: {
        success: true,
        delayed_order_id: delayedOrderPending.id,
        review_status: 'APPROVED',
      },
    });

    fireEvent.click(
      within(reviewSection).getByRole('button', {
        name: /Approve delayed order b0000000-0000-0000-0000-000000000077/i,
      })
    );

    await waitFor(() => {
      expect(mockReviewDelayedOfflineOrderAction).toHaveBeenCalledWith({
        delayedOrderId: delayedOrderPending.id,
        decision: 'APPROVED',
        approvalDateChoice: 'SERVER_RECEIVED_DATE',
        approvedBusinessDate: delayedOrderPending.business_date,
      });
    });
  });

  it('8. BFF /api/owner/billing-stream returns 403 for cross-store requests and BillingMonitoringView scopes Realtime subscriptions strictly to store_id', async () => {
    const OTHER_STORE_ID = '00000000-0000-0000-0000-000000000099';

    mockGetOwnerBillingMonitoringAction.mockResolvedValueOnce({
      success: false,
      error: 'Forbidden: Owner does not have access to the requested store.',
    });

    const crossStoreReq = new NextRequest(
      `http://localhost:3000/api/owner/billing-stream?mode=snapshot&storeId=${OTHER_STORE_ID}`
    );
    const crossStoreRes = await billingStreamGET(crossStoreReq);
    expect(crossStoreRes.status).toBe(403);
    expect(mockGetOwnerBillingMonitoringAction).toHaveBeenCalledWith({
      storeId: OTHER_STORE_ID,
    });

    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: {
        ...initialMonitoringPayload,
        store_id: STORE_1_ID,
      },
    });

    render(
      <BillingMonitoringView enableSse={false} pollIntervalMs={0} storeId={STORE_1_ID} />
    );

    await waitFor(() => {
      expect(mockChannelOn).toHaveBeenCalled();
    });

    const subscribedConfigs = mockChannelOn.mock.calls.map((c) => c[1] as { table: string; filter?: string });
    const tables = subscribedConfigs.map((cfg) => cfg.table).sort();
    expect(tables).toEqual([
      'billing_session_events',
      'billing_sessions',
      'delayed_offline_orders',
      'orders',
    ]);
    for (const cfg of subscribedConfigs) {
      expect(cfg.filter).toBe(`store_id=eq.${STORE_1_ID}`);
    }
  });

  it('9. SalesView filters non-COMPLETED Realtime orders, prevents duplicates, and DashboardView updates Today feed label on historical date selection', async () => {
    const initialCompletedOrder = {
      id: 'ord-sales-1',
      store_id: STORE_1_ID,
      token_terminal: 'T1',
      token_seq: 1,
      status: 'COMPLETED',
      subtotal_paise: 10000,
      discount_paise: 0,
      tax_paise: 500,
      total_paise: 10500,
      client_completed_at: '2026-12-04T10:00:00.000Z',
      business_date: '2026-12-04',
      payments: [{ method: 'cash', amount_paise: 10500 }],
    };

    const salesHandlers: Record<string, (payload: any) => void> = {};
    const salesChannel = {
      on: vi.fn((_type: string, cfg: { event: string; table: string }, cb: (p: any) => void) => {
        salesHandlers[cfg.event] = cb;
        return salesChannel;
      }),
      subscribe: vi.fn(() => salesChannel),
    };

    let currentQueryData: any[] = [initialCompletedOrder];
    const makeFluentOrdersQuery = () => {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        order: vi.fn(() => chain),
        limit: vi.fn().mockImplementation(async () => ({ data: currentQueryData, error: null })),
        then: (resolve: any) =>
          Promise.resolve({ data: currentQueryData, error: null }).then(resolve),
      };
      return chain;
    };

    const prevCreateClientImpl = (createClient as any).getMockImplementation();
    (createClient as any).mockImplementation(() => ({
      from: vi.fn(() => makeFluentOrdersQuery()),
      channel: vi.fn(() => salesChannel),
      removeChannel: vi.fn(),
    }));

    try {
      const { unmount } = render(<OwnerSectionView sectionId="sales" storeId={STORE_1_ID} />);

      await waitFor(() => {
        expect(screen.getByText('T1-001')).toBeInTheDocument();
        expect(screen.getAllByText('₹105').length).toBeGreaterThanOrEqual(1);
      });

      await act(async () => {
        // Non-COMPLETED INSERT must be excluded
        salesHandlers['INSERT']({
          new: {
            ...initialCompletedOrder,
            id: 'ord-pending-review',
            token_seq: 99,
            status: 'PENDING_OWNER_REVIEW',
          },
        });
        // Cross-store INSERT must be excluded
        salesHandlers['INSERT']({
          new: {
            ...initialCompletedOrder,
            id: 'ord-other-store',
            store_id: '00000000-0000-0000-0000-000000000099',
            token_seq: 88,
            status: 'COMPLETED',
          },
        });
        // Duplicate COMPLETED INSERT must not duplicate existing row
        salesHandlers['INSERT']({
          new: initialCompletedOrder,
        });
      });

      expect(screen.queryByText('T1-099')).not.toBeInTheDocument();
      expect(screen.queryByText('T1-088')).not.toBeInTheDocument();
      expect(screen.getAllByText('T1-001')).toHaveLength(1);

      // Non-COMPLETED UPDATE removes existing order and prunes its payment total cleanly
      await act(async () => {
        salesHandlers['UPDATE']({
          new: { ...initialCompletedOrder, status: 'VOID' },
        });
      });
      expect(screen.queryByText('T1-001')).not.toBeInTheDocument();
      expect(screen.queryByText('₹105')).not.toBeInTheDocument();
      unmount();

      // DashboardView updates "Today" feed copy when viewing a historical business date
      currentQueryData = [];
      mockGetOwnerBillingMonitoringAction.mockResolvedValue({
        success: true,
        data: initialMonitoringPayload,
      });
      render(<OwnerSectionView sectionId="dashboard" storeId={STORE_1_ID} />);
      const dateInput = await screen.findByLabelText(/Business Date \(IST\):/i);
      fireEvent.change(dateInput, { target: { value: '2026-12-01' } });

      await waitFor(() => {
        expect(screen.getByText('Live Synced Orders Feed (2026-12-01)')).toBeInTheDocument();
        expect(
          screen.getByText(/No orders recorded in Supabase for 2026-12-01\./i)
        ).toBeInTheDocument();
      });
    } finally {
      if (prevCreateClientImpl) {
        (createClient as any).mockImplementation(prevCreateClientImpl);
      }
    }
  });

  it('10. Owner dashboard initialization and refresh read actual OFF/ON billing status without ever activating billing', async () => {
    const offMonitoringPayload = {
      server_now: '2026-12-05T10:00:00.000Z',
      store_id: STORE_1_ID,
      terminals: [
        {
          store_id: STORE_1_ID,
          store_name: 'Everytime Creamery - Flagship',
          terminal_id: TERMINAL_1_ID,
          terminal_number: '01',
          device_name: 'Counter Terminal #01',
          billing_active: false,
          status: 'OFF' as const,
          active_session: null,
          last_session: stoppedSessionSummary,
          last_event: null,
        },
      ],
      active_sessions: [],
      historical_sessions: [stoppedSessionSummary],
      recent_events: [],
    };

    const makeFluentTableQuery = (rows: any[]) => {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        order: vi.fn(() => chain),
        then: (resolve: any) => Promise.resolve({ data: rows, error: null }).then(resolve),
      };
      return chain;
    };

    const prevCreateClientImpl = (createClient as any).getMockImplementation();
    (createClient as any).mockImplementation(() => ({
      from: vi.fn((table: string) =>
        makeFluentTableQuery(
          table === 'terminals'
            ? [
                {
                  id: TERMINAL_1_ID,
                  terminal_number: '01',
                  device_name: 'Counter Terminal #01',
                  last_synced_at: new Date().toISOString(),
                },
              ]
            : []
        )
      ),
      channel: mockChannel,
      removeChannel: vi.fn(),
    }));

    try {
      mockGetOwnerBillingMonitoringAction.mockResolvedValue({
        success: true,
        data: offMonitoringPayload,
      });

      const { unmount } = render(
        <OwnerSectionView sectionId="dashboard" storeId={STORE_1_ID} />
      );

      const billingCard = await screen.findByLabelText(
        'Live Terminal Billing and Session Attribution'
      );
      await waitFor(() => {
        expect(within(billingCard).getByText('Billing OFF')).toBeInTheDocument();
        expect(
          within(billingCard).getByText(/Billing OFF — Counter checkout disabled/i)
        ).toBeInTheDocument();
      });

      // Manual dashboard refresh reads status again and keeps billing OFF without calling activation
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Dashboard' }));
      await waitFor(() => {
        expect(mockGetOwnerBillingMonitoringAction).toHaveBeenCalledTimes(2);
      });
      expect(within(billingCard).getByText('Billing OFF')).toBeInTheDocument();
      expect(mockEnsureActiveBillingSessionAction).not.toHaveBeenCalled();
      expect(mockStartBillingSessionAction).not.toHaveBeenCalled();

      unmount();

      // When Staff has started billing, Owner dashboard and refresh reflect Billing ON without reactivating
      mockGetOwnerBillingMonitoringAction.mockClear();
      mockGetOwnerBillingMonitoringAction.mockResolvedValue({
        success: true,
        data: initialMonitoringPayload,
      });

      render(<OwnerSectionView sectionId="dashboard" storeId={STORE_1_ID} />);
      const activeCard = await screen.findByLabelText(
        'Live Terminal Billing and Session Attribution'
      );
      await waitFor(() => {
        expect(within(activeCard).getByText('Billing ON')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Dashboard' }));
      await waitFor(() => {
        expect(mockGetOwnerBillingMonitoringAction).toHaveBeenCalledTimes(2);
      });
      expect(within(activeCard).getByText('Billing ON')).toBeInTheDocument();
      expect(mockEnsureActiveBillingSessionAction).not.toHaveBeenCalled();
      expect(mockStartBillingSessionAction).not.toHaveBeenCalled();
    } finally {
      if (prevCreateClientImpl) {
        (createClient as any).mockImplementation(prevCreateClientImpl);
      }
    }
  });

  it('11. OwnerSectionView Dashboard skips Supabase browser REST queries when auth.getSession returns null and shows session-expired alert', async () => {
    const fromSpy = vi.fn();
    const prevCreateClientImpl = (createClient as any).getMockImplementation();
    (createClient as any).mockImplementation(() => ({
      auth: {
        getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
      },
      from: fromSpy,
      channel: mockChannel,
      removeChannel: vi.fn(),
    }));

    try {
      mockGetOwnerBillingMonitoringAction.mockResolvedValue({
        success: false,
        error: 'Authentication required. Please sign in to continue.',
      });

      render(<OwnerSectionView sectionId="dashboard" storeId={STORE_1_ID} />);

      await waitFor(() => {
        expect(
          screen.getByText(/Owner session expired or signed out\. Please sign in again\./i)
        ).toBeInTheDocument();
      });
      expect(fromSpy).not.toHaveBeenCalled();
    } finally {
      if (prevCreateClientImpl) {
        (createClient as any).mockImplementation(prevCreateClientImpl);
      }
    }
  });

  it('12. BillingMonitoringView stops polling and closes EventSource cleanly on auth_error / 401 snapshot response', async () => {
    const originalEventSource = (globalThis as any).EventSource;
    const originalFetch = globalThis.fetch;

    const esInstances: Array<{
      url: string;
      listeners: Record<string, (ev: any) => void>;
      onerror: ((ev: any) => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class MockEventSource {
      url: string;
      listeners: Record<string, (ev: any) => void> = {};
      onerror: ((ev: any) => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        this.url = url;
        esInstances.push(this);
      }
      addEventListener(type: string, cb: (ev: any) => void) {
        this.listeners[type] = cb;
      }
    }

    (globalThis as any).EventSource = MockEventSource;
    const fetchMock = vi.fn().mockResolvedValue({
      status: 401,
      ok: false,
      json: async () => ({
        success: false,
        error: 'Authentication required. Please sign in to continue.',
      }),
    });
    globalThis.fetch = fetchMock as any;

    try {
      mockGetOwnerBillingMonitoringAction.mockResolvedValue({
        success: true,
        data: initialMonitoringPayload,
      });

      render(<BillingMonitoringView storeId={STORE_1_ID} />);

      await waitFor(() => {
        expect(esInstances.length).toBe(1);
      });

      await act(async () => {
        esInstances[0].listeners['auth_error']?.({
          data: JSON.stringify({
            error: 'Authentication required. Session expired or signed out.',
          }),
        });
      });

      expect(esInstances[0].close).toHaveBeenCalledTimes(1);
      expect(
        await screen.findByText(/Authentication required\. Session expired or signed out\./i)
      ).toBeInTheDocument();
    } finally {
      (globalThis as any).EventSource = originalEventSource;
      globalThis.fetch = originalFetch;
    }
  });
});
