import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockFetchOrdersFromDatabaseWithStatus = vi.fn();

vi.mock('@/lib/supabase/orders', () => ({
  fetchOrdersFromDatabaseWithStatus: (...args: unknown[]) =>
    mockFetchOrdersFromDatabaseWithStatus(...args),
}));

import { OrderHistoryModal } from '@/components/staff/pos/OrderHistoryModal';
import { clearOrderHistory, shiftIsoCalendarDate } from '@/lib/pos/orderHistory';
import { resolveBusinessDate } from '@/lib/business-day';
import type { PosOrder } from '@/lib/pos/order';

function makeSyncedOrder(id: string, token: string): PosOrder {
  return {
    id,
    token,
    status: 'COMPLETED',
    syncStatus: 'SYNCED',
    lifecycleState: 'COMPLETED',
    items: [
      {
        lineId: `${id}-line`,
        productId: 'p1',
        productName: 'Madagascar Vanilla',
        unitPricePaise: 10000,
        quantity: 1,
        lineTotalPaise: 10000,
      },
    ],
    subtotalPaise: 10000,
    discountPaise: 0,
    taxPreviewPaise: 500,
    totalPaise: 10500,
    totalPayablePaise: 10500,
    totalQuantity: 1,
    discount: { type: 'none', percent: 0 },
    taxConfig: { ratePercent: 5, isProvisional: false },
    paymentStatus: 'PAID',
    paymentMethod: 'CASH',
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    completedAt: '2026-12-20T10:00:00.000Z',
    businessDate: '2026-12-20',
  };
}

describe('Phase 3 — Staff Order History Filtering UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOrderHistory();
    mockFetchOrdersFromDatabaseWithStatus.mockResolvedValue({ orders: [] });
  });

  it('loads orders on open and sends validated date filters to the server query', async () => {
    render(<OrderHistoryModal isOpen onClose={vi.fn()} />);

    await waitFor(() => {
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenCalledWith(undefined);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Last 30 Days' }));

    const today = resolveBusinessDate();
    await waitFor(() => {
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenCalledWith({
        startDate: shiftIsoCalendarDate(today, -29),
        endDate: today,
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 Days' }));
    await waitFor(() => {
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenCalledWith({
        startDate: shiftIsoCalendarDate(today, -6),
        endDate: today,
      });
    });
  });

  it('shows custom date inputs and blocks invalid reversed ranges', async () => {
    render(<OrderHistoryModal isOpen onClose={vi.fn()} />);
    await waitFor(() =>
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenCalledTimes(1)
    );

    fireEvent.click(screen.getByRole('button', { name: 'Custom Range' }));
    const startInput = screen.getByLabelText('Custom range start date');
    const endInput = screen.getByLabelText('Custom range end date');

    fireEvent.change(startInput, { target: { value: '2026-12-10' } });
    await waitFor(() =>
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenLastCalledWith({
        startDate: '2026-12-10',
      })
    );

    fireEvent.change(endInput, { target: { value: '2026-12-01' } });

    expect(
      await screen.findByText(/End date cannot be earlier than start date/i)
    ).toBeInTheDocument();

    // No server request may be sent with the invalid reversed range
    for (const call of mockFetchOrdersFromDatabaseWithStatus.mock.calls) {
      const arg = call[0] as { endDate?: string; startDate?: string } | undefined;
      expect(arg?.endDate).not.toBe('2026-12-01');
    }

    fireEvent.change(endInput, { target: { value: '2026-12-20' } });
    await waitFor(() =>
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenLastCalledWith({
        startDate: '2026-12-10',
        endDate: '2026-12-20',
      })
    );
    expect(
      screen.queryByText(/End date cannot be earlier than start date/i)
    ).not.toBeInTheDocument();
  });

  it('debounces search input before sending a server-side search request', async () => {
    render(<OrderHistoryModal isOpen onClose={vi.fn()} />);
    await waitFor(() =>
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenCalledTimes(1)
    );

    const searchInput = screen.getByLabelText('Search orders');
    fireEvent.change(searchInput, { target: { value: 'T1-003' } });

    // Not sent immediately on every keystroke
    expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenCalledTimes(1);

    await waitFor(
      () => {
        expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenLastCalledWith({
          search: 'T1-003',
        });
      },
      { timeout: 1500 }
    );
  });

  it('loads older pages with offset and without duplicating orders', async () => {
    const pageOne = makeSyncedOrder('11111111-1111-4111-8111-111111111111', 'T1-010');
    const pageTwo = makeSyncedOrder('11111111-1111-4111-8111-111111111112', 'T1-009');
    mockFetchOrdersFromDatabaseWithStatus
      .mockResolvedValueOnce({
        orders: [pageOne],
        hasMore: true,
        nextOffset: 200,
        searchTruncated: false,
      })
      .mockResolvedValueOnce({
        orders: [pageOne, pageTwo],
        hasMore: false,
        nextOffset: null,
        searchTruncated: false,
      });

    render(<OrderHistoryModal isOpen onClose={vi.fn()} />);

    expect(await screen.findByText('T1-010')).toBeInTheDocument();
    const loadMore = await screen.findByRole('button', { name: 'Load More Orders' });
    fireEvent.click(loadMore);

    await waitFor(() => {
      expect(mockFetchOrdersFromDatabaseWithStatus).toHaveBeenLastCalledWith({
        offset: 200,
      });
    });
    expect(await screen.findByText('T1-009')).toBeInTheDocument();
    expect(screen.getAllByText('T1-010')).toHaveLength(1);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Load More Orders' })).not.toBeInTheDocument()
    );
  });

  it('shows a clear notice when the text-search match cap is reached', async () => {
    const order = makeSyncedOrder('11111111-1111-4111-8111-111111111113', 'T1-008');
    mockFetchOrdersFromDatabaseWithStatus
      .mockResolvedValueOnce({ orders: [], hasMore: false, nextOffset: null })
      .mockResolvedValueOnce({
        orders: [order],
        hasMore: false,
        nextOffset: null,
        searchTruncated: true,
      });

    render(<OrderHistoryModal isOpen onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Search orders'), {
      target: { value: 'Vanilla' },
    });

    expect(await screen.findByLabelText('Search result limit reached')).toBeInTheDocument();
  });
});
