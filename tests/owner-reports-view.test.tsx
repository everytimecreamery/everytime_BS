import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { OwnerSalesReportPayload } from '@/lib/reporting/types';

const mockGetOwnerSalesReportAction = vi.fn();

vi.mock('@/app/actions/reports', () => ({
  getOwnerSalesReportAction: (...args: unknown[]) =>
    mockGetOwnerSalesReportAction(...args),
}));

vi.mock('@/app/actions/billing-sessions', () => ({
  getBusinessDayOverviewAction: vi.fn().mockResolvedValue({
    success: false,
    error: 'Daily closure not loaded in this test',
  }),
  listBusinessDaysAction: vi.fn().mockResolvedValue({ success: true, data: [] }),
  openBusinessDayAction: vi.fn(),
  recordCashReconciliationAction: vi.fn(),
  closeBusinessDayWithBillingStopAction: vi.fn(),
}));

import { OwnerReportsView } from '@/components/owner/OwnerReportsView';

const CURRENT_BUSINESS_DATE = '2026-12-22';

function sampleReport(
  overrides: Partial<OwnerSalesReportPayload> = {}
): OwnerSalesReportPayload {
  return {
    server_now: '2026-12-22T10:00:00.000Z',
    store_id: '00000000-0000-0000-0000-000000000001',
    current_business_date: CURRENT_BUSINESS_DATE,
    start_date: '2026-12-01',
    end_date: '2026-12-02',
    finalized_sales: {
      order_count: 3,
      gross_sales_paise: 28000,
      discount_paise: 1300,
      taxable_sales_paise: 26700,
      tax_paise: 1335,
      cgst_paise: 668,
      sgst_paise: 667,
      net_sales_paise: 28035,
      average_order_value_paise: 9345,
    },
    finalized_payments: {
      cash_paise: 10000,
      upi_paise: 12785,
      card_paise: 5250,
      total_collected_paise: 28035,
      payment_count: 4,
    },
    pending_offline_review: {
      pending_count: 1,
      pending_total_paise: 5250,
      rejected_count: 1,
      rejected_total_paise: 3150,
      excluded_from_finalized_sales: true,
    },
    daily_breakdown: [
      {
        business_date: '2026-12-02',
        order_count: 1,
        gross_sales_paise: 3000,
        discount_paise: 300,
        taxable_sales_paise: 2700,
        tax_paise: 135,
        cgst_paise: 68,
        sgst_paise: 67,
        net_sales_paise: 2835,
        average_order_value_paise: 2835,
        cash_paise: 0,
        upi_paise: 2835,
        card_paise: 0,
        total_collected_paise: 2835,
      },
      {
        business_date: '2026-12-01',
        order_count: 2,
        gross_sales_paise: 25000,
        discount_paise: 1000,
        taxable_sales_paise: 24000,
        tax_paise: 1200,
        cgst_paise: 600,
        sgst_paise: 600,
        net_sales_paise: 25200,
        average_order_value_paise: 12600,
        cash_paise: 10000,
        upi_paise: 9950,
        card_paise: 5250,
        total_collected_paise: 25200,
      },
    ],
    gst_summary: {
      taxable_sales_paise: 26700,
      cgst_paise: 668,
      sgst_paise: 667,
      total_gst_paise: 1335,
      net_sales_paise: 28035,
      tax_split_mismatch_count: 0,
      order_total_mismatch_count: 0,
    },
    payment_summary: {
      cash_paise: 10000,
      upi_paise: 12785,
      card_paise: 5250,
      total_collected_paise: 28035,
      payment_count: 4,
      cash_payment_count: 1,
      upi_payment_count: 2,
      card_payment_count: 1,
      paid_order_count: 3,
      split_payment_order_count: 1,
      split_payment_total_paise: 19950,
      collected_minus_net_paise: 0,
    },
    product_performance: [
      {
        menu_item_id: 'prod-y',
        product_name: 'Historic Product Y',
        quantity_sold: 3,
        gross_sales_paise: 17000,
        allocated_discount_paise: 1000,
        discounted_sales_paise: 16000,
        order_count: 2,
      },
      {
        menu_item_id: 'prod-x',
        product_name: 'Historic Product X',
        quantity_sold: 2,
        gross_sales_paise: 11000,
        allocated_discount_paise: 300,
        discounted_sales_paise: 10700,
        order_count: 2,
      },
    ],
    product_performance_totals: {
      quantity_sold: 5,
      gross_sales_paise: 28000,
      allocated_discount_paise: 1300,
      discounted_sales_paise: 26700,
    },
    category_performance: {
      supported: false,
      reason:
        'Historical order items do not store the product category at the time of sale.',
    },
    business_day_cutoff_hour: 0,
    ...overrides,
  };
}

type ReportRequest = { startDate?: string | null; endDate?: string | null };

function reportForRequest(
  options: ReportRequest | undefined,
  overrides: Partial<OwnerSalesReportPayload> = {}
): OwnerSalesReportPayload {
  const requestedStart = options?.startDate?.trim() || CURRENT_BUSINESS_DATE;
  const requestedEnd = options?.endDate?.trim() || requestedStart;
  return sampleReport({
    current_business_date: CURRENT_BUSINESS_DATE,
    start_date: requestedStart,
    end_date: requestedEnd,
    ...overrides,
  });
}

function installReportMock(overrides: Partial<OwnerSalesReportPayload> = {}) {
  mockGetOwnerSalesReportAction.mockImplementation(async (options?: ReportRequest) => ({
    success: true,
    data: reportForRequest(options, overrides),
  }));
}

function netSalesOverride(netSalesPaise: number): Partial<OwnerSalesReportPayload> {
  return {
    finalized_sales: {
      order_count: 1,
      gross_sales_paise: netSalesPaise,
      discount_paise: 0,
      taxable_sales_paise: netSalesPaise,
      tax_paise: 0,
      cgst_paise: 0,
      sgst_paise: 0,
      net_sales_paise: netSalesPaise,
      average_order_value_paise: netSalesPaise,
    },
  };
}

describe('Phase 2 Owner Reports View', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders Daily Sales metrics, excludes pending offline notices, and shows accounting notes', async () => {
    installReportMock();

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);

    expect(screen.getByText('Sales & Business Reports')).toBeInTheDocument();
    expect((await screen.findAllByText('₹280.35')).length).toBeGreaterThan(0);
    expect(screen.getByText('₹93.45')).toBeInTheDocument();
    expect(screen.getByText('₹13.35')).toBeInTheDocument();
    expect(screen.getByText(/1 pending offline order worth ₹52.50/i)).toBeInTheDocument();
    expect(screen.getByText(/1 rejected offline order worth ₹31.50/i)).toBeInTheDocument();
    expect(screen.getByText(/Gross Sales is the sum of finalized order subtotals/i)).toBeInTheDocument();
    // The initial business date comes from the server RPC, not a browser-computed date.
    expect(mockGetOwnerSalesReportAction).toHaveBeenCalledWith({});
    expect(screen.getByLabelText('Business Date (IST):')).toHaveValue('2026-12-22');
  });

  it('uses the server-resolved current business date instead of the browser clock', async () => {
    mockGetOwnerSalesReportAction.mockImplementation(async (options?: ReportRequest) => {
      const requestedStart = options?.startDate?.trim() || '2025-07-04';
      const requestedEnd = options?.endDate?.trim() || requestedStart;
      return {
        success: true,
        data: sampleReport({
          current_business_date: '2025-07-04',
          start_date: requestedStart,
          end_date: requestedEnd,
        }),
      };
    });

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);

    await screen.findAllByText('₹280.35');
    expect(screen.getByLabelText('Business Date (IST):')).toHaveValue('2025-07-04');
    expect(mockGetOwnerSalesReportAction).toHaveBeenCalledWith({});
  });

  it('shows weekly reconciliation and product contribution on trend and product tabs', async () => {
    installReportMock();

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    await screen.findAllByText('₹280.35');

    fireEvent.click(screen.getByRole('tab', { name: 'Sales Trends' }));
    expect(await screen.findByText('Daily Finalized Net Sales Trend')).toBeInTheDocument();
    expect(
      screen.getByText(/Weekly totals reconcile exactly with the period totals/i)
    ).toBeInTheDocument();
    // 2026-12-01 and 2026-12-02 fall in the same Monday–Sunday week
    expect(screen.getAllByText(/30 Nov 2026 – 06 Dec 2026/i).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('tab', { name: 'Product Performance' }));
    expect(await screen.findByText('Historic Product Y')).toBeInTheDocument();
    expect(screen.getByText('Historic Product X')).toBeInTheDocument();
    expect(screen.getByText('40.07%')).toBeInTheDocument();
    expect(screen.getByText('59.93%')).toBeInTheDocument();
    expect(
      screen.getByText(/Product discounted sales reconcile with finalized taxable sales/i)
    ).toBeInTheDocument();
  });

  it('renders payment summary, GST summary, and the documented category limitation', async () => {
    installReportMock();

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    await screen.findAllByText('₹280.35');

    fireEvent.click(screen.getByRole('tab', { name: 'Payment Summary' }));
    expect(await screen.findByText('Split Payment Orders')).toBeInTheDocument();
    expect(screen.getByText('₹127.85')).toBeInTheDocument();
    expect(
      screen.getByText(/Persisted payments reconcile with finalized order totals/i)
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'GST Summary' }));
    expect(await screen.findByText('Taxable Value')).toBeInTheDocument();
    expect(screen.getByText('₹6.68')).toBeInTheDocument();
    expect(screen.getByText('₹6.67')).toBeInTheDocument();
    expect(screen.getByText(/not a statutory GST filing or compliance report/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Category Performance' }));
    expect(
      await screen.findByText('Category attribution is not available for historical sales')
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Historical order items do not store the product category/i)
    ).toBeInTheDocument();
  });

  it('shows honest error and empty states without fabricated totals', async () => {
    mockGetOwnerSalesReportAction.mockResolvedValueOnce({
      success: false,
      error: 'Database unavailable',
    });

    const { unmount } = render(
      <OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />
    );
    expect(await screen.findByText(/Unable to load report: Database unavailable/i)).toBeInTheDocument();
    unmount();

    installReportMock({
      finalized_sales: {
        order_count: 0,
        gross_sales_paise: 0,
        discount_paise: 0,
        taxable_sales_paise: 0,
        tax_paise: 0,
        cgst_paise: 0,
        sgst_paise: 0,
        net_sales_paise: 0,
        average_order_value_paise: 0,
      },
      pending_offline_review: {
        pending_count: 0,
        pending_total_paise: 0,
        rejected_count: 0,
        rejected_total_paise: 0,
        excluded_from_finalized_sales: true,
      },
      daily_breakdown: [],
      product_performance: [],
      product_performance_totals: {
        quantity_sold: 0,
        gross_sales_paise: 0,
        allocated_discount_paise: 0,
        discounted_sales_paise: 0,
      },
    });

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    expect(
      await screen.findByText(/No finalized sales recorded/i)
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Sales Trends' }));
    const panel = document.getElementById('owner-report-panel');
    expect(panel).not.toBeNull();
    await waitFor(() => {
      expect(
        within(panel as HTMLElement).getByText(
          /No finalized sales recorded in this date range/i
        )
      ).toBeInTheDocument();
    });
  });

  it('retries a failed report request with the same range', async () => {
    mockGetOwnerSalesReportAction.mockResolvedValueOnce({
      success: false,
      error: 'Temporary outage',
    });
    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    expect(await screen.findByText(/Unable to load report: Temporary outage/i)).toBeInTheDocument();

    installReportMock();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((await screen.findAllByText('₹280.35')).length).toBeGreaterThan(0);
  });

  it('never shows the previous report while a new range is loading', async () => {
    let resolveTrends: ((value: unknown) => void) | null = null;
    mockGetOwnerSalesReportAction.mockImplementation((options?: ReportRequest) => {
      const opts = options ?? {};
      if (!opts.startDate && !opts.endDate) {
        return Promise.resolve({ success: true, data: reportForRequest(opts) });
      }
      if (opts.startDate === '2026-12-21' && opts.endDate === '2026-12-27') {
        return new Promise((resolve) => {
          resolveTrends = resolve;
        });
      }
      return Promise.resolve({ success: true, data: reportForRequest(opts) });
    });

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    await screen.findAllByText('₹280.35');

    fireEvent.click(screen.getByRole('tab', { name: 'Sales Trends' }));
    // The old range's figures must not be presented as the new selection's data.
    expect(screen.queryByText('₹280.35')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Loading sales report')).toBeInTheDocument();

    await waitFor(() => expect(resolveTrends).not.toBeNull());
    resolveTrends!({
      success: true,
      data: reportForRequest(
        { startDate: '2026-12-21', endDate: '2026-12-27' },
        netSalesOverride(10000)
      ),
    });
    expect((await screen.findAllByText('₹100')).length).toBeGreaterThan(0);
  });

  it('ignores stale responses after rapid date-range changes', async () => {
    const pending = new Map<string, (value: unknown) => void>();
    mockGetOwnerSalesReportAction.mockImplementation((options?: ReportRequest) => {
      const opts = options ?? {};
      if (!opts.startDate && !opts.endDate) {
        return Promise.resolve({ success: true, data: reportForRequest(opts) });
      }
      const key = `${opts.startDate}|${opts.endDate}`;
      return new Promise((resolve) => {
        pending.set(key, resolve);
      });
    });

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    await screen.findAllByText('₹280.35');

    fireEvent.click(screen.getByRole('tab', { name: 'Sales Trends' }));
    await waitFor(() => expect(pending.has('2026-12-21|2026-12-27')).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'This Month' }));
    await waitFor(() => expect(pending.has('2026-12-01|2026-12-31')).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'Last 30 Days' }));
    await waitFor(() => expect(pending.has('2026-11-23|2026-12-22')).toBe(true));

    pending.get('2026-11-23|2026-12-22')!({
      success: true,
      data: reportForRequest(
        { startDate: '2026-11-23', endDate: '2026-12-22' },
        netSalesOverride(50000)
      ),
    });
    expect((await screen.findAllByText('₹500')).length).toBeGreaterThan(0);

    pending.get('2026-12-01|2026-12-31')!({
      success: true,
      data: reportForRequest(
        { startDate: '2026-12-01', endDate: '2026-12-31' },
        netSalesOverride(99999)
      ),
    });
    pending.get('2026-12-21|2026-12-27')!({
      success: true,
      data: reportForRequest(
        { startDate: '2026-12-21', endDate: '2026-12-27' },
        netSalesOverride(88888)
      ),
    });

    await waitFor(() => {
      expect(screen.getAllByText('₹500').length).toBeGreaterThan(0);
      expect(screen.queryByText('₹999.99')).not.toBeInTheDocument();
      expect(screen.queryByText('₹888.88')).not.toBeInTheDocument();
    });
  });

  it('clears loading state and ignores stale response when switching Daily Sales -> Sales Trends -> Daily Sales before Trends resolves', async () => {
    let resolveTrends: ((value: unknown) => void) | null = null;
    mockGetOwnerSalesReportAction.mockImplementation((options?: ReportRequest) => {
      const opts = options ?? {};
      if (!opts.startDate && !opts.endDate) {
        return Promise.resolve({
          success: true,
          data: reportForRequest(opts, netSalesOverride(28035)),
        });
      }
      if (opts.startDate === '2026-12-21' && opts.endDate === '2026-12-27') {
        return new Promise((resolve) => {
          resolveTrends = resolve;
        });
      }
      return Promise.resolve({ success: true, data: reportForRequest(opts) });
    });

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    expect((await screen.findAllByText('₹280.35')).length).toBeGreaterThan(0);

    // Switch to Sales Trends; request stays pending while loading skeleton shows.
    fireEvent.click(screen.getByRole('tab', { name: 'Sales Trends' }));
    await waitFor(() => expect(resolveTrends).not.toBeNull());
    expect(screen.getByLabelText('Loading sales report')).toBeInTheDocument();

    // Switch back to Daily Sales (already loaded) before Sales Trends resolves.
    fireEvent.click(screen.getByRole('tab', { name: 'Daily Sales' }));
    expect((await screen.findAllByText('₹280.35')).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Loading sales report')).not.toBeInTheDocument();

    // Resolve the stale Sales Trends request and verify it does not overwrite Daily Sales.
    resolveTrends!({
      success: true,
      data: reportForRequest(
        { startDate: '2026-12-21', endDate: '2026-12-27' },
        netSalesOverride(99999)
      ),
    });

    await waitFor(() => {
      expect(screen.getAllByText('₹280.35').length).toBeGreaterThan(0);
      expect(screen.queryByText('₹999.99')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Loading sales report')).not.toBeInTheDocument();
    });
  });

  it('shows validation instead of requesting an invalid date range', async () => {
    installReportMock();

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    await screen.findAllByText('₹280.35');

    fireEvent.click(screen.getByRole('tab', { name: 'Sales Trends' }));
    await screen.findByText('Daily Finalized Net Sales Trend');

    const callsBefore = mockGetOwnerSalesReportAction.mock.calls.length;
    fireEvent.change(screen.getByLabelText('From:'), {
      target: { value: '2026-12-31' },
    });

    expect(await screen.findByText(/End date cannot be earlier than start date/i)).toBeInTheDocument();
    expect(mockGetOwnerSalesReportAction.mock.calls.length).toBe(callsBefore);
  });

  it('keeps Daily Closure & Z-Report accessible as a tab inside Reports', async () => {
    installReportMock();

    render(<OwnerReportsView storeId="00000000-0000-0000-0000-000000000001" />);
    await screen.findAllByText('₹280.35');

    fireEvent.click(screen.getByRole('tab', { name: 'Daily Closure & Z-Report' }));
    expect(
      await screen.findByText(/Daily closure not loaded in this test/i)
    ).toBeInTheDocument();
  });
});
