import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

const mockGetCurrentBillingSessionAction = vi.fn();
const mockEnsureActiveBillingSessionAction = vi.fn();
const mockGetBusinessDayOverviewAction = vi.fn();
const mockListBusinessDaysAction = vi.fn();
const mockCloseBusinessDayWithBillingStopAction = vi.fn();
const mockPushOrderToDatabase = vi.fn();
let realtimeCallback: (() => void) | null = null;

vi.mock('@/lib/supabase/client', () => {
  const mockChannel = {
    on: vi.fn((_event: string, _filter: unknown, cb?: () => void) => {
      if (typeof cb === 'function') {
        realtimeCallback = cb;
      }
      return mockChannel;
    }),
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

vi.mock('@/utils/supabase/client', () => {
  const mockOwnerChannel = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn().mockReturnThis(),
  };
  return {
    createClient: vi.fn(() => ({
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: [], error: null }),
        then: (resolve: (val: { data: never[]; error: null }) => void) =>
          Promise.resolve({ data: [], error: null }).then(resolve),
      })),
      channel: vi.fn(() => mockOwnerChannel),
      removeChannel: vi.fn(),
    })),
  };
});

vi.mock('@/app/actions/billing-sessions', () => ({
  getCurrentBillingSessionAction: (...args: any[]) =>
    mockGetCurrentBillingSessionAction(...args),
  ensureActiveBillingSessionAction: (...args: any[]) =>
    mockEnsureActiveBillingSessionAction(...args),
  getBusinessDayOverviewAction: (...args: any[]) =>
    mockGetBusinessDayOverviewAction(...args),
  listBusinessDaysAction: (...args: any[]) =>
    mockListBusinessDaysAction(...args),
  closeBusinessDayWithBillingStopAction: (...args: any[]) =>
    mockCloseBusinessDayWithBillingStopAction(...args),
  openBusinessDayAction: vi.fn().mockResolvedValue({ success: true, data: {} }),
  recordCashReconciliationAction: vi.fn().mockResolvedValue({ success: true, data: {} }),
  getOwnerBillingMonitoringAction: vi.fn().mockResolvedValue({
    success: true,
    data: { terminals: [], active_sessions: [], historical_sessions: [], recent_events: [] },
  }),
}));

vi.mock('@/lib/supabase/orders', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supabase/orders')>(
    '@/lib/supabase/orders'
  );
  return {
    ...actual,
    pushOrderToDatabase: (...args: any[]) => mockPushOrderToDatabase(...args),
  };
});

import { StaffPOSWorkspace } from '@/components/staff/pos/StaffPOSWorkspace';
import { OwnerDailyClosureView } from '@/components/owner/OwnerDailyClosureView';
import { OwnerPortalClient } from '@/components/owner/OwnerPortalClient';
import { resetSessionTokenCounter } from '@/lib/pos/order';
import { clearOrderHistory } from '@/lib/pos/orderHistory';

const STORE_1_ID = '00000000-0000-0000-0000-000000000001';
const TERMINAL_1_ID = '00000000-0000-0000-0000-000000000002';
const SESSION_1_ID = '55555555-5555-5555-5555-555555555551';
const EMP_ROHAN_ID = '44444444-4444-4444-4444-444444444441';
const EMP_KARAN_ID = '44444444-4444-4444-4444-444444444443';

const baseOffSnapshot = {
  server_now: '2026-12-04T11:00:00.000Z',
  store: { id: STORE_1_ID, name: 'Everytime Creamery - Flagship' },
  terminal: {
    id: TERMINAL_1_ID,
    store_id: STORE_1_ID,
    terminal_number: '01',
    device_name: 'Counter Terminal #01',
  },
  actor: {
    id: '22222222-2222-2222-2222-222222222222',
    full_name: 'Staff Alex',
    role: 'staff' as const,
    cashier_code: 'ALEX-01',
  },
  active: false,
  active_session: null,
  previous_session: {
    session_id: '55555555-5555-5555-5555-555555555550',
    store_id: STORE_1_ID,
    terminal_id: TERMINAL_1_ID,
    staff_member_id: EMP_ROHAN_ID,
    staff_member_name: 'Rohan Sharma',
    cashier_code: 'ROHAN-01',
    started_at: '2026-12-03T11:00:00.000Z',
    stopped_at: '2026-12-03T20:30:00.000Z',
    started_by: '22222222-2222-2222-2222-222222222222',
    started_by_name: 'Staff Alex',
    stopped_by: '11111111-1111-1111-1111-111111111111',
    stopped_by_name: 'Owner Boss',
    stop_reason: 'Authorized business closing',
    status: 'STOPPED' as const,
    order_count: 14,
    sales_total_paise: 425000,
  },
  active_cashiers: [
    {
      id: EMP_ROHAN_ID,
      full_name: 'Rohan Sharma',
      cashier_code: 'ROHAN-01',
      store_id: STORE_1_ID,
      is_active: true,
    },
    {
      id: EMP_KARAN_ID,
      full_name: 'Karan Mehta',
      cashier_code: 'KARAN-03',
      store_id: STORE_1_ID,
      is_active: true,
    },
  ],
};

const baseOnSnapshot = {
  ...baseOffSnapshot,
  active: true,
  active_session: {
    session_id: SESSION_1_ID,
    store_id: STORE_1_ID,
    terminal_id: TERMINAL_1_ID,
    staff_member_id: EMP_ROHAN_ID,
    staff_member_name: 'Rohan Sharma',
    cashier_code: 'ROHAN-01',
    started_at: '2026-12-04T09:00:00.000Z',
    started_by: EMP_ROHAN_ID,
    started_by_name: 'Rohan Sharma',
    status: 'ACTIVE' as const,
    order_count: 5,
    sales_total_paise: 125000,
  },
};

describe('Staff Portal Automatic Billing Status Bar (Manual Controls Removed)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    realtimeCallback = null;
    localStorage.clear();
    clearOrderHistory();
    resetSessionTokenCounter(1);
  });

  it('1. Renders read-only BILLING ON status with session metrics and ZERO manual Start/Stop buttons or stop-reason inputs', async () => {
    mockGetCurrentBillingSessionAction.mockResolvedValue({
      success: true,
      data: baseOnSnapshot,
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    // Session metrics & employee attribution remain visible
    expect(screen.getByLabelText('Current session duration')).toBeInTheDocument();
    expect(screen.getByLabelText('Session order count')).toHaveTextContent('5 orders');
    expect(screen.getByLabelText('Session sales total')).toHaveTextContent(/1,250/);
    expect(screen.getByLabelText('Selected Employee')).toBeInTheDocument();

    // No manual Start/Stop billing controls or stop-reason inputs exist
    expect(screen.queryByRole('button', { name: /START BILLING/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /STOP BILLING/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/stop billing reason/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/START BILLING/i)).not.toBeInTheDocument();
  });

  it('2. Displays read-only BILLING OFF state, previous session info, blocks checkout, and shows NO manual START BILLING prompts or buttons', async () => {
    mockGetCurrentBillingSessionAction.mockResolvedValue({
      success: true,
      data: baseOffSnapshot,
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING OFF')).toBeInTheDocument();
    });

    expect(screen.getByText(/Billing is currently closed/i)).toBeInTheDocument();
    expect(
      screen.getByLabelText('Previous billing session summary')
    ).toHaveTextContent(/14 orders/i);
    expect(
      screen.getByLabelText('Previous billing session summary')
    ).toHaveTextContent(/Authorized business closing/i);

    // Zero manual Start/Stop buttons
    expect(screen.queryByRole('button', { name: /START BILLING/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /STOP BILLING/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/START BILLING TO CHECKOUT/i)).not.toBeInTheDocument();

    // Safe Refresh Status button is available
    expect(screen.getByRole('button', { name: /Refresh Billing Status/i })).toBeInTheDocument();

    // Add an item to cart while Billing is OFF (draft cart building remains enabled)
    fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
    fireEvent.click(
      screen.getByRole('article', { name: /Hot Chocolate Fudge/i })
    );

    const cart = screen.getByLabelText('Order Cart');
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
    expect(within(cart).getByText(/BILLING CLOSED — CHECKOUT BLOCKED/i)).toBeInTheDocument();

    const proceedBtn = within(cart).getByRole('button', {
      name: /PROCEED TO PAYMENT|CONTINUE/i,
    });
    expect(proceedBtn).toBeDisabled();
  });

  it('3. Displays login activation warning banner when automatic activation failed and clears it once server confirms active billing', async () => {
    mockGetCurrentBillingSessionAction.mockResolvedValueOnce({
      success: true,
      data: baseOffSnapshot,
    });

    render(
      <StaffPOSWorkspace
        initialBillingWarning="Signed in, but billing could not activate because no terminal is registered for this store."
      />
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Billing Activation Warning')).toBeInTheDocument();
    });

    expect(screen.getByLabelText('Billing Activation Warning')).toHaveTextContent(
      /no terminal is registered/i
    );
    expect(screen.getByRole('link', { name: /Sign In Again/i })).toBeInTheDocument();

    // Refreshing status once server confirms ACTIVE clears the warning
    mockGetCurrentBillingSessionAction.mockResolvedValueOnce({
      success: true,
      data: baseOnSnapshot,
    });
    fireEvent.click(screen.getByRole('button', { name: /Refresh Billing Status/i }));

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });
    expect(screen.queryByLabelText('Billing Activation Warning')).not.toBeInTheDocument();
  });

  it('4. Blocks checkout while initial billing status is still loading and never shows stale START BILLING text', async () => {
    let resolveStatus!: (value: unknown) => void;
    mockGetCurrentBillingSessionAction.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStatus = resolve;
      })
    );

    render(<StaffPOSWorkspace />);

    fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
    fireEvent.click(
      screen.getByRole('article', { name: /Hot Chocolate Fudge/i })
    );

    const cart = screen.getByLabelText('Order Cart');
    expect(within(cart).getByText(/VERIFYING BILLING STATUS/i)).toBeInTheDocument();
    expect(within(cart).queryByText(/START BILLING/i)).not.toBeInTheDocument();
    expect(
      within(cart).getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i })
    ).toBeDisabled();

    resolveStatus({ success: true, data: baseOnSnapshot });
    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });
  });

  it('5. Treats failed billing-status request as unavailable (never ON) and blocks checkout', async () => {
    mockGetCurrentBillingSessionAction.mockResolvedValueOnce({
      success: false,
      error: 'Database temporarily unreachable',
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText(/Database temporarily unreachable/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
    fireEvent.click(
      screen.getByRole('article', { name: /Hot Chocolate Fudge/i })
    );

    const cart = screen.getByLabelText('Order Cart');
    expect(
      within(cart).getByText(/BILLING STATUS UNAVAILABLE — CHECKOUT BLOCKED/i)
    ).toBeInTheDocument();
    expect(
      within(cart).getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i })
    ).toBeDisabled();
  });

  it('6. Closes payment preview if Owner Daily Closure stops billing via realtime while preview is open, preserving draft cart', async () => {
    mockGetCurrentBillingSessionAction.mockResolvedValueOnce({
      success: true,
      data: baseOnSnapshot,
    });

    render(<StaffPOSWorkspace />);

    await waitFor(() => {
      expect(screen.getByText('BILLING ON')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Sundaes/i }));
    fireEvent.click(
      screen.getByRole('article', { name: /Hot Chocolate Fudge/i })
    );

    const cart = screen.getByLabelText('Order Cart');
    fireEvent.click(
      within(cart).getByRole('button', { name: /PROCEED TO PAYMENT|CONTINUE/i })
    );

    await waitFor(() => {
      expect(screen.getByText(/Confirm Payment/i)).toBeInTheDocument();
    });

    // Simulate Owner authorized Daily Closure broadcasting STOPPED via realtime
    mockGetCurrentBillingSessionAction.mockResolvedValueOnce({
      success: true,
      data: baseOffSnapshot,
    });
    expect(realtimeCallback).toBeTypeOf('function');
    realtimeCallback?.();

    await waitFor(() => {
      expect(screen.getByText('BILLING OFF')).toBeInTheDocument();
    });
    expect(screen.queryByText(/Confirm Payment/i)).not.toBeInTheDocument();
    // Draft cart preserved
    expect(within(cart).getByText('Hot Chocolate Fudge')).toBeInTheDocument();
  });

  it('7. Owner Daily Closure workflow requires acknowledgement + authorization confirmation and calls closeBusinessDayWithBillingStopAction', async () => {
    mockGetBusinessDayOverviewAction.mockResolvedValue({
      success: true,
      data: {
        server_now: '2026-12-04T18:00:00.000Z',
        store_id: STORE_1_ID,
        store_name: 'Everytime Creamery - Flagship',
        current_business_date: '2026-12-04',
        business_date: '2026-12-04',
        business_day: {
          id: '99999999-9999-4999-8999-999999999999',
          store_id: STORE_1_ID,
          business_date: '2026-12-04',
          status: 'OPEN',
          opening_float_paise: 100000,
          opened_at: '2026-12-04T04:00:00.000Z',
          opened_by: '11111111-1111-1111-1111-111111111111',
          opened_by_name: 'Owner Boss',
          opening_notes: null,
          closed_at: null,
          closed_by: null,
          closed_by_name: null,
          closing_notes: null,
          close_acknowledgements: [],
          amendment_pending: false,
        },
        has_open_day: true,
        open_business_date: '2026-12-04',
        financials: {
          active_billing_sessions: 1,
          sales: {
            order_count: 5,
            gross_sales_paise: 120000,
            discount_paise: 0,
            taxable_sales_paise: 120000,
            tax_paise: 6000,
            cgst_paise: 3000,
            sgst_paise: 3000,
            net_sales_paise: 126000,
            average_order_value_paise: 25200,
          },
          payments: {
            cash_paise: 126000,
            upi_paise: 0,
            card_paise: 0,
            total_collected_paise: 126000,
            payment_count: 5,
            discrepancy_count: 0,
          },
          delayed: { pending_count: 0, pending_total_paise: 0 },
        },
        cash_position: {
          status: 'NOT_RECONCILED',
          opening_float_paise: 100000,
          cash_sales_paise: 126000,
          expected_closing_cash_paise: 226000,
          counted_cash_paise: null,
          difference_paise: null,
        },
        unresolved_items: [
          {
            code: 'ACTIVE_BILLING_SESSIONS',
            severity: 'BLOCKING',
            count: 1,
            message: 'Billing is still ON for 1 terminal(s).',
          },
          {
            code: 'CASH_NOT_RECONCILED',
            severity: 'ACKNOWLEDGE',
            count: 1,
            message: 'No cash count has been recorded for this business day.',
          },
        ],
        z_reports: [],
      },
    });
    mockListBusinessDaysAction.mockResolvedValue({ success: true, data: [] });
    mockCloseBusinessDayWithBillingStopAction.mockResolvedValue({
      success: true,
      data: {
        status: 'CLOSED',
        stopped_billing_session_count: 1,
      },
    });

    const { unmount } = render(<OwnerDailyClosureView storeId={STORE_1_ID} />);

    await waitFor(() => {
      expect(screen.getByText(/Authorized Daily Closure/i)).toBeInTheDocument();
    });

    const closeBtn = screen.getByRole('button', {
      name: /Authorize & Close Business Day/i,
    });
    expect(closeBtn).toBeDisabled();

    // Check both unresolved acknowledgement and closure authorization boxes
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes.length).toBe(2);
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    expect(closeBtn).not.toBeDisabled();

    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(mockCloseBusinessDayWithBillingStopAction).toHaveBeenCalledWith(
        expect.objectContaining({
          businessDayId: '99999999-9999-4999-8999-999999999999',
          acknowledgeUnresolved: true,
        })
      );
    });
  });

  it('8. OwnerPortalClient is billing-lifecycle-neutral and never renders Retry Activation or triggers ensureActiveBillingSessionAction', async () => {
    render(
      <OwnerPortalClient
        user={{ id: '11111111-1111-1111-1111-111111111111', email: 'owner@everytimecreamery.com' }}
        profile={{ full_name: 'Store Owner', role: 'owner', store_id: STORE_1_ID }}
      />
    );

    expect(screen.queryByLabelText('Billing Activation Warning')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry Activation/i })).not.toBeInTheDocument();
    expect(mockEnsureActiveBillingSessionAction).not.toHaveBeenCalled();
  });

  it('9. OwnerDailyClosureView resets confirmation, acknowledgement, cash count, and notes when business date changes while preserving same-date state', async () => {
    const baseClosureOverview = {
      business_date: '2026-12-04',
      store_id: STORE_1_ID,
      business_day: {
        id: '99999999-9999-4999-8999-999999999999',
        business_date: '2026-12-04',
        status: 'OPEN',
        opening_float_paise: 100000,
        opened_at: '2026-12-04T00:05:00.000Z',
        opened_by_name: 'Store Owner',
      },
      financials: {
        sales: {
          order_count: 5,
          gross_sales_paise: 120000,
          discount_paise: 0,
          taxable_sales_paise: 120000,
          tax_paise: 6000,
          cgst_paise: 3000,
          sgst_paise: 3000,
          net_sales_paise: 126000,
          average_order_value_paise: 25200,
        },
        payments: {
          cash_paise: 126000,
          upi_paise: 0,
          card_paise: 0,
          total_collected_paise: 126000,
          payment_count: 5,
          discrepancy_count: 0,
        },
        delayed: { pending_count: 0, pending_total_paise: 0 },
      },
      cash_position: {
        status: 'NOT_RECONCILED',
        opening_float_paise: 100000,
        cash_sales_paise: 126000,
        expected_closing_cash_paise: 226000,
        counted_cash_paise: null,
        difference_paise: null,
      },
      unresolved_items: [
        {
          code: 'ACTIVE_BILLING_SESSIONS',
          severity: 'BLOCKING',
          count: 1,
          message: 'Billing is still ON for 1 terminal(s).',
        },
        {
          code: 'CASH_NOT_RECONCILED',
          severity: 'ACKNOWLEDGE',
          count: 1,
          message: 'No cash count has been recorded for this business day.',
        },
      ],
      z_reports: [],
    };

    mockGetBusinessDayOverviewAction.mockImplementation(async (opts?: { businessDate?: string }) => ({
      success: true,
      data: {
        ...baseClosureOverview,
        business_date: opts?.businessDate || '2026-12-04',
        business_day: {
          ...baseClosureOverview.business_day,
          business_date: opts?.businessDate || '2026-12-04',
        },
      },
    }));
    mockListBusinessDaysAction.mockResolvedValue({ success: true, data: [] });

    const { unmount } = render(<OwnerDailyClosureView storeId={STORE_1_ID} />);

    await waitFor(() => {
      expect(screen.getByText(/Authorized Daily Closure/i)).toBeInTheDocument();
    });

    const dateInput = screen.getByLabelText(/Business Date/i) as HTMLInputElement;
    const countedCashInput = screen.getByLabelText(/Actual Counted Cash/i) as HTMLInputElement;
    const closingNotesInput = screen.getByLabelText(
      /Closing Notes \(optional\)/i
    ) as HTMLInputElement;

    fireEvent.change(countedCashInput, { target: { value: '1234.50' } });
    fireEvent.change(closingNotesInput, { target: { value: 'Shift A handoff notes' } });
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);

    expect(countedCashInput.value).toBe('1234.50');
    expect(closingNotesInput.value).toBe('Shift A handoff notes');
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[1].checked).toBe(true);

    // Selecting the exact same date does NOT clear state
    fireEvent.change(dateInput, { target: { value: dateInput.value } });
    expect(countedCashInput.value).toBe('1234.50');
    expect(closingNotesInput.value).toBe('Shift A handoff notes');
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[1].checked).toBe(true);

    // Switching to another business date resets confirmation, acknowledgement, cash count, and notes
    fireEvent.change(dateInput, { target: { value: '2026-12-03' } });

    await waitFor(() => {
      expect(countedCashInput.value).toBe('');
      expect(closingNotesInput.value).toBe('');
      const refreshedCheckboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
      expect(refreshedCheckboxes[0].checked).toBe(false);
      expect(refreshedCheckboxes[1].checked).toBe(false);
    });
    unmount();
  });

  it('10. Ignores stale business date overview responses resolved out of order', async () => {
    const baseOverview = {
      business_date: '2026-12-04',
      store_id: STORE_1_ID,
      business_day: {
        id: '99999999-9999-4999-8999-999999999999',
        business_date: '2026-12-04',
        status: 'OPEN',
        opening_float_paise: 100000,
        opened_at: '2026-12-04T00:05:00.000Z',
        opened_by_name: 'Store Owner',
      },
      financials: {
        sales: {
          order_count: 5,
          gross_sales_paise: 120000,
          discount_paise: 0,
          taxable_sales_paise: 120000,
          tax_paise: 6000,
          cgst_paise: 3000,
          sgst_paise: 3000,
          net_sales_paise: 126000,
          average_order_value_paise: 25200,
        },
        payments: {
          cash_paise: 126000,
          upi_paise: 0,
          card_paise: 0,
          total_collected_paise: 126000,
          payment_count: 5,
          discrepancy_count: 0,
        },
        delayed: { pending_count: 0, pending_total_paise: 0 },
      },
      cash_position: {
        status: 'NOT_RECONCILED',
        opening_float_paise: 100000,
        cash_sales_paise: 126000,
        expected_closing_cash_paise: 226000,
        counted_cash_paise: null,
        difference_paise: null,
      },
      unresolved_items: [],
      z_reports: [],
    };
    let resolveSlowDate: ((value: any) => void) | null = null;
    mockListBusinessDaysAction.mockResolvedValue({ success: true, data: [] });
    mockGetBusinessDayOverviewAction.mockImplementation(
      (opts?: { businessDate?: string | null }) => {
        if (opts?.businessDate === '2026-12-03') {
          return new Promise((resolve) => {
            resolveSlowDate = resolve;
          });
        }
        return Promise.resolve({
          success: true,
          data: {
            ...baseOverview,
            business_date: opts?.businessDate || '2026-12-04',
            business_day: {
              ...baseOverview.business_day,
              business_date: opts?.businessDate || '2026-12-04',
            },
          },
        });
      }
    );

    const { unmount } = render(<OwnerDailyClosureView storeId={STORE_1_ID} />);
    await waitFor(() => {
      expect(screen.getByText(/Authorized Daily Closure/i)).toBeInTheDocument();
    });

    const dateInput = screen.getByLabelText(/Business Date/i) as HTMLInputElement;
    // Switch to slow date 2026-12-03, then immediately switch to 2026-12-02
    fireEvent.change(dateInput, { target: { value: '2026-12-03' } });
    fireEvent.change(dateInput, { target: { value: '2026-12-02' } });

    await waitFor(() => {
      expect(dateInput.value).toBe('2026-12-02');
    });

    // Resolve stale 2026-12-03 response late -> should NOT overwrite active 2026-12-02 view
    await act(async () => {
      resolveSlowDate?.({
        success: true,
        data: {
          ...baseOverview,
          business_date: '2026-12-03',
          business_day: {
            ...baseOverview.business_day,
            business_date: '2026-12-03',
          },
        },
      });
    });

    expect(dateInput.value).toBe('2026-12-02');
    unmount();
  });
});
